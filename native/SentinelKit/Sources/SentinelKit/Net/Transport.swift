import Foundation
import Synchronization

/// What went wrong below HTTP. Carries codes only, never content.
public enum TransportError: Error, Sendable, Equatable {
    case url(URLError.Code)
    /// The answer was larger than the caller allows.
    case tooLarge
    /// The answer was not an HTTP response.
    case notHTTP
    case cancelled
}

/// One answer read whole, with the address it came from and the device's times around it.
public struct TransportResponse: Sendable {
    public let status: Int
    /// Header names in lowercase.
    public let headers: [String: String]
    public let body: Data
    /// `URLSessionTaskTransactionMetrics.remoteAddress` for the transaction that answered; nil if unknown.
    public let remoteAddress: String?
    public let sent: Date
    public let received: Date

    public init(status: Int, headers: [String: String], body: Data, remoteAddress: String?, sent: Date, received: Date) {
        self.status = status
        self.headers = headers
        self.body = body
        self.remoteAddress = remoteAddress
        self.sent = sent
        self.received = received
    }
}

/// A streamed answer. `chunks` arrive cut anywhere; the address is known only once the stream has ended.
public struct TransportStream: Sendable {
    public let status: Int
    public let headers: [String: String]
    public let chunks: AsyncThrowingStream<Data, any Error>
    public let remoteAddress: @Sendable () async -> String?
    public let sent: Date
    public let received: Date

    public init(status: Int, headers: [String: String], chunks: AsyncThrowingStream<Data, any Error>,
                remoteAddress: @escaping @Sendable () async -> String?, sent: Date, received: Date) {
        self.status = status
        self.headers = headers
        self.chunks = chunks
        self.remoteAddress = remoteAddress
        self.sent = sent
        self.received = received
    }
}

/// The app's one way to the network. `URLSessionTransport` in the app; scripted transports in tests.
public protocol Transport: Sendable {
    func send(_ request: URLRequest, maxBody: Int) async throws(TransportError) -> TransportResponse
    func stream(_ request: URLRequest) async throws(TransportError) -> TransportStream
}

/// The only `URLSession` in the app (PLAN § 5, ISC-185).
///
/// Ephemeral: no cookies, no URL cache, no credential storage. `waitsForConnectivity` is off so the screen can say
/// Offline at once. The session has no delegate, so the system's certificate check always applies and nothing
/// can override it (ISC-186); the per-task delegate below collects metrics and refuses every redirect.
public final class URLSessionTransport: Transport {
    private let session: URLSession

    public init() {
        let c = URLSessionConfiguration.ephemeral
        c.httpCookieStorage = nil
        c.httpShouldSetCookies = false
        c.httpCookieAcceptPolicy = .never
        c.urlCache = nil
        c.urlCredentialStorage = nil
        c.requestCachePolicy = .reloadIgnoringLocalCacheData
        c.waitsForConnectivity = false
        c.timeoutIntervalForRequest = 30
        session = URLSession(configuration: c)
    }

    deinit {
        session.invalidateAndCancel()
    }

    public func send(_ request: URLRequest, maxBody: Int) async throws(TransportError) -> TransportResponse {
        let catcher = MetricsCatcher()
        let sent = Date()
        do {
            let (bytes, response) = try await session.bytes(for: request, delegate: catcher)
            guard let http = response as? HTTPURLResponse else { bytes.task.cancel(); throw TransportError.notHTTP }
            if http.expectedContentLength > Int64(maxBody) { bytes.task.cancel(); throw TransportError.tooLarge }
            var body: [UInt8] = []
            if http.expectedContentLength > 0 { body.reserveCapacity(Int(http.expectedContentLength)) }
            for try await b in bytes {
                body.append(b)
                if body.count > maxBody { bytes.task.cancel(); throw TransportError.tooLarge }
            }
            let received = Date()
            // The metrics callback comes as the task completes; wait for it briefly. A missing address fails the guard.
            let address = await catcher.address(within: .seconds(2))
            return TransportResponse(status: http.statusCode, headers: Self.headers(http), body: Data(body),
                                     remoteAddress: address, sent: sent, received: received)
        } catch {
            throw Self.map(error)
        }
    }

    public func stream(_ request: URLRequest) async throws(TransportError) -> TransportStream {
        let catcher = MetricsCatcher()
        let sent = Date()
        let bytes: URLSession.AsyncBytes
        let response: URLResponse
        do {
            (bytes, response) = try await session.bytes(for: request, delegate: catcher)
        } catch {
            throw Self.map(error)
        }
        guard let http = response as? HTTPURLResponse else { bytes.task.cancel(); throw .notHTTP }
        let received = Date()
        let (chunks, continuation) = AsyncThrowingStream<Data, any Error>.makeStream()
        let task = bytes.task
        let reader = Task {
            do {
                // Each line is handed on as soon as its newline arrives; a long line in pieces of 64 KiB.
                var buffer: [UInt8] = []
                buffer.reserveCapacity(64 * 1024)
                for try await b in bytes {
                    buffer.append(b)
                    if b == 0x0A || buffer.count >= 64 * 1024 {
                        continuation.yield(Data(buffer))
                        buffer.removeAll(keepingCapacity: true)
                    }
                }
                if !buffer.isEmpty { continuation.yield(Data(buffer)) }
                continuation.finish()
            } catch {
                continuation.finish(throwing: Self.map(error))
            }
        }
        // Whoever stops reading closes the connection: cancelling the reader cancels the data task.
        continuation.onTermination = { _ in
            reader.cancel()
            task.cancel()
        }
        return TransportStream(status: http.statusCode, headers: Self.headers(http), chunks: chunks,
                               remoteAddress: { await catcher.address(within: .seconds(2)) }, sent: sent, received: received)
    }

    static func headers(_ http: HTTPURLResponse) -> [String: String] {
        var out: [String: String] = [:]
        for (k, v) in http.allHeaderFields {
            if let k = k as? String, let v = v as? String { out[k.lowercased()] = v }
        }
        return out
    }

    static func map(_ error: any Error) -> TransportError {
        if let e = error as? TransportError { return e }
        if let e = error as? URLError { return e.code == .cancelled ? .cancelled : .url(e.code) }
        if error is CancellationError { return .cancelled }
        return .url(.unknown)
    }
}

/// Collects the address of the transaction that answered, and refuses redirects. No authentication callbacks, so
/// the system's trust evaluation is never replaced (ISC-186).
final class MetricsCatcher: NSObject, URLSessionTaskDelegate, Sendable {
    private let state = Mutex<(done: Bool, address: String?)>((false, nil))

    /// Every redirect is refused, so a request, its token and its body never go to an address the app did not
    /// choose (security review R3, SECURITY.md S1). Left to itself URLSession follows a 307 and sends the same
    /// headers and body to the new address: a loopback probe caught `x-hub-token` arriving at a second port. Apple:
    /// nil refuses "the redirect and return[s] the body of the redirect response", so the caller sees the 3xx as a
    /// refusal. The door never redirects.
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest) async -> URLRequest? {
        nil
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didFinishCollecting metrics: URLSessionTaskMetrics) {
        let address = metrics.transactionMetrics.last(where: { $0.remoteAddress != nil })?.remoteAddress
        state.withLock { $0 = (true, address) }
    }

    /// The address once the metrics have come, or nil if they have not within `limit`.
    func address(within limit: Duration) async -> String? {
        let deadline = ContinuousClock.now + limit
        while ContinuousClock.now < deadline {
            let s = state.withLock { $0 }
            if s.done { return s.address }
            try? await Task.sleep(for: .milliseconds(5))
        }
        return state.withLock { $0.address }
    }
}
