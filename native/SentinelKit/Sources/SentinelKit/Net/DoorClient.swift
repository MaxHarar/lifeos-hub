import Foundation
import Synchronization

/// What one send produced, in order.
public enum TurnUpdate: Sendable, Equatable {
    /// One line of the stream, unknown types included; the model skips what it does not know (ISC-138).
    case event(StreamEvent)
    /// The stream died or went silent after the door accepted the message; the turn is followed through the thread.
    case detached
    /// The stored row that ended the turn, found by `GET /thread?since=`. It replaces any streamed text, once.
    case recovered(Row)
    /// The message did not go through, or the answer failed a check. The words stay in the box.
    case failed(DoorFailure)
}

/// One message as the app sends it.
public struct OutgoingMessage: Sendable, Equatable {
    /// An answer to one of Sentinel's questions (PLAN § 5, A11): an option's value with no text, or his own words
    /// with no value.
    public struct Answer: Sendable, Equatable {
        /// The question card's feed id.
        public let question: Int
        public let value: String?

        public init(question: Int, value: String?) {
            self.question = question
            self.value = value
        }
    }

    public let text: String
    /// Fresh per message, reused on a resend so the door can refuse a double (ISC-100).
    public let clientID: String
    public let answer: Answer?

    public init(text: String, clientID: String = ClientIDs.fresh()) {
        self.text = text
        self.clientID = clientID
        answer = nil
    }

    /// Choosing an option: `answer` with a value and no text. Reply in Words: his text with `answer` and no value.
    public init(answer: Answer, text: String = "", clientID: String = ClientIDs.fresh()) {
        self.text = text
        self.clientID = clientID
        self.answer = answer
    }

    /// The door takes text or an option, never both, and never neither (door.ts `answer()`).
    var isWellFormed: Bool {
        guard text.unicodeScalars.count <= DoorClient.maxText, ClientID.isValid(clientID) else { return false }
        guard let answer else { return !text.isEmpty }
        guard answer.question > 0 else { return false }
        return answer.value != nil ? text.isEmpty && !(answer.value ?? "").isEmpty : !text.isEmpty
    }

    var body: [String: OutgoingJSON] {
        var fields: [String: OutgoingJSON] = ["client_id": .string(clientID)]
        if !text.isEmpty { fields["text"] = .string(text) }
        if let answer {
            var a: [String: OutgoingJSON] = ["question": .int(answer.question)]
            if let v = answer.value { a["value"] = .string(v) }
            fields["answer"] = .object(a)
        }
        return fields
    }
}

public enum ClientIDs {
    /// A UUID string: 36 characters of hex digits and hyphens, inside the door's `^[A-Za-z0-9_-]{1,64}$`.
    public static func fresh() -> String { UUID().uuidString }
}

/// The device id: `iphone-`, `ipad-` or `mac-` and four base-36 characters, the web's shape (PLAN § 5, ISC-103).
public enum DeviceID {
    public enum Kind: String, Sendable { case iphone, ipad, mac }

    public static func make(_ kind: Kind) -> String {
        let alphabet = Array("abcdefghijklmnopqrstuvwxyz0123456789")
        var tail = ""
        for _ in 0..<4 { tail.append(alphabet.randomElement()!) }
        return "\(kind.rawValue)-\(tail)"
    }

    public static func isValid(_ s: String) -> Bool {
        let parts = s.split(separator: "-", omittingEmptySubsequences: false)
        guard parts.count == 2, Kind(rawValue: String(parts[0])) != nil, parts[1].count == 4 else { return false }
        return parts[1].allSatisfy { ($0.isASCII && $0.isLowercase) || $0.isASCII && $0.isNumber }
    }
}

/// The app's one client of the door (PLAN § 5). Reads, the stream, decisions and voice.
public final class DoorClient: Sendable {
    public struct Timing: Sendable {
        public var streamSilence: Duration
        public var recoveryInterval: Duration
        public init(streamSilence: Duration = Watchdog.streamSilence, recoveryInterval: Duration = .seconds(3)) {
            self.streamSilence = streamSilence
            self.recoveryInterval = recoveryInterval
        }
    }

    public let endpoint: URL
    public let device: String
    public let timing: Timing
    private let transport: any Transport
    private let guardMode: TransportGuard.Mode
    private let state = Mutex<State>(State())

    struct State {
        var token: String?
        var clock = ClockOffset()
        var guardTripped = false
    }

    /// The largest JSON answer read: 16 MiB.
    public static let maxJSON = 16 * 1024 * 1024
    /// The largest audio answer read: 16 MiB.
    public static let maxAudio = 16 * 1024 * 1024
    /// The door's own cap on a recording (door.ts `MAX_AUDIO_BYTES`).
    public static let maxRecording = 12 * 1024 * 1024
    /// The longest message the door takes (door.ts `/ask`).
    public static let maxText = 20_000

    public init(endpoint: URL, device: String, transport: any Transport, timing: Timing = Timing()) {
        self.endpoint = endpoint
        self.device = device
        self.transport = transport
        self.timing = timing
        guardMode = TransportGuard.mode(for: endpoint)
    }

    // MARK: Session

    /// True once any answer came from an address the guard refused. The app ends the session.
    public var guardTripped: Bool { state.withLock { $0.guardTripped } }
    public var hasSession: Bool { state.withLock { $0.token != nil } }
    public var clock: ClockOffset { state.withLock { $0.clock } }

    /// Today's door: reads the static token into memory (PLAN § 6).
    @discardableResult
    public func openSession() async throws(DoorFailure) -> SessionToken {
        let json = try await getJSON("/session")
        let session = try decoded { () throws(DecodeFailure) in try SessionToken(json: json) }
        state.withLock { $0.token = session.token }
        return session
    }

    /// Releases the token. Nothing the door sent outlives the session.
    public func endSession() {
        state.withLock { $0.token = nil }
    }

    // MARK: Reads

    public func health() async throws(DoorFailure) -> Health {
        let json = try await getJSON("/health")
        return try decoded { () throws(DecodeFailure) in try Health(json: json) }
    }

    public func passkey() async throws(DoorFailure) -> PasskeyState {
        let json = try await getJSON("/passkey")
        return try decoded { () throws(DecodeFailure) in try PasskeyState(json: json) }
    }

    public func feed(questionsOn: Bool) async throws(DoorFailure) -> Feed {
        let json = try await getJSON("/feed")
        do { return try CatalogDecoder.feed(json: json, questionsOn: questionsOn) } catch { throw .unreadable }
    }

    /// The bounded thread reads: never the unbounded form (DOOR.md gap 10).
    public enum ThreadRead: Sendable, Equatable {
        case tail(Int)
        case since(Int)
        case before(Int, limit: Int)

        var query: [URLQueryItem] {
            switch self {
            case .tail(let n): return [URLQueryItem(name: "tail", value: String(min(max(n, 1), 500)))]
            case .since(let id): return [URLQueryItem(name: "since", value: String(max(id, 0)))]
            case .before(let id, let limit):
                return [URLQueryItem(name: "before", value: String(id)), URLQueryItem(name: "limit", value: String(min(max(limit, 1), 500)))]
            }
        }
    }

    public func thread(_ read: ThreadRead) async throws(DoorFailure) -> ThreadPage {
        let json = try await getJSON("/thread", query: read.query)
        return try decoded { () throws(DecodeFailure) in try ThreadPage(json: json) }
    }

    // MARK: The stream

    /// Sends one message and follows its turn to the end (PLAN § 5). Cancelling the consumer closes the stream.
    public func send(_ message: OutgoingMessage) -> AsyncStream<TurnUpdate> {
        let (updates, continuation) = AsyncStream<TurnUpdate>.makeStream()
        let task = Task {
            await self.runTurn(message, continuation)
            continuation.finish()
        }
        continuation.onTermination = { _ in task.cancel() }
        return updates
    }

    private struct Progress: Sendable {
        var accepted: (id: Int, turn: Int)?
        var terminal = false
    }

    private func runTurn(_ message: OutgoingMessage, _ out: AsyncStream<TurnUpdate>.Continuation) async {
        guard message.isWellFormed else {
            out.yield(.failed(.server(nil)))
            return
        }
        let request: URLRequest
        do {
            var fields = message.body
            fields["device"] = .string(device)
            request = try postRequest("/ask", json: .object(fields))
        } catch {
            out.yield(.failed(error))
            return
        }
        let stream: TransportStream
        do {
            stream = try await transport.stream(request)
        } catch {
            out.yield(.failed(Refusals.failure(for: error, mayHaveArrived: true)))
            return
        }
        recordClock(headers: stream.headers, body: nil, sent: stream.sent, received: stream.received)

        guard stream.status == 200 else {
            var body = Data()
            do {
                for try await chunk in stream.chunks {
                    body.append(chunk)
                    if body.count > 64 * 1024 { break }
                }
            } catch { /* the refusal is read from what arrived */ }
            guard await checkAddress(stream.remoteAddress()) else { out.yield(.failed(.addressRefused)); return }
            out.yield(.failed(Refusals.failure(for: DoorRefusal.decode(status: stream.status, body: body))))
            return
        }

        let progress = Mutex(Progress())
        let watchdog = Watchdog(silence: timing.streamSilence)
        _ = await StreamReader.read(stream.chunks, watchdog: watchdog) { event in
            switch event {
            case .accepted(let id, let turn, _, _), .duplicate(let id, let turn):
                progress.withLock { $0.accepted = (id, turn) }
            case .done, .failed:
                progress.withLock { $0.terminal = true }
            default:
                break
            }
            out.yield(.event(event))
            switch event {
            case .done, .failed, .duplicate: return true
            default: return false
            }
        }
        guard await checkAddress(stream.remoteAddress()) else { out.yield(.failed(.addressRefused)); return }

        let p = progress.withLock { $0 }
        if p.terminal { return }
        guard let accepted = p.accepted else {
            // The door may or may not have it; the words stay and a resend with the same client_id cannot double.
            out.yield(.failed(.unconfirmed))
            return
        }
        out.yield(.detached)
        // Followed until the row that ends the turn arrives, or the consumer cancels (the app does on lock).
        // The door's own run time limit bounds how long that can take.
        var since = accepted.id
        while !Task.isCancelled {
            if let page = try? await thread(.since(since)) {
                if let row = page.rows.first(where: { endsTurn($0, turn: accepted.turn) }) {
                    out.yield(.recovered(row))
                    return
                }
                if let last = page.lastID, page.rows.count + page.skippedIDs.count >= 500 { since = last }
            }
            if guardTripped { out.yield(.failed(.addressRefused)); return }
            try? await Task.sleep(for: timing.recoveryInterval)
        }
    }

    // MARK: Decisions

    /// Deny needs no proof (door.ts:477-491). `id` is the card's `approval.id`.
    public func deny(_ card: ApprovalCard) async throws(DoorFailure) {
        _ = try await postJSON("/approve", ["id": .int(card.id), "decision": .string("denied"), "hash": .string(card.hash.hex), "device": .string(device)])
    }

    public func stop() async throws(DoorFailure) {
        _ = try await postJSON("/stop", ["device": .string(device)])
    }

    public enum SettleAction: String, Sendable { case open, dismiss }

    public func settle(item id: Int, action: SettleAction) async throws(DoorFailure) {
        _ = try await postJSON("/feed/settle", ["id": .int(id), "action": .string(action.rawValue), "device": .string(device)])
    }

    // MARK: Voice

    /// `POST /voice/transcribe` with a WAV body; returns the door's text.
    public func transcribe(wav: Data) async throws(DoorFailure) -> String {
        guard !wav.isEmpty, wav.count <= Self.maxRecording else { throw .server(nil) }
        var request = try baseRequest("/voice/transcribe", method: "POST")
        request.setValue("audio/wav", forHTTPHeaderField: "content-type")
        request.httpBody = wav
        let response = try await perform(request, maxBody: Self.maxJSON)
        let f: Fields
        do { f = try Fields(try JSON.parse(response.body), "transcription") } catch { throw .unreadable }
        do { return try f.string("text", maxScalars: Self.maxText) } catch { throw .unreadable }
    }

    /// `POST /voice/speak {id}`: the reply's audio, MP3 from the hub or WAV from the local door, kept in memory.
    public func speak(rowID: Int) async throws(DoorFailure) -> Data {
        let request = try postRequest("/voice/speak", json: .object(["id": .int(rowID)]))
        return try await perform(request, maxBody: Self.maxAudio).body
    }

    // MARK: Plumbing

    /// A decoder refusal, as the person hears it: the door sent something this build cannot read.
    private func decoded<T>(_ make: () throws(DecodeFailure) -> T) throws(DoorFailure) -> T {
        do { return try make() } catch { throw .unreadable }
    }

    private func baseRequest(_ path: String, method: String, query: [URLQueryItem] = []) throws(DoorFailure) -> URLRequest {
        guard var parts = URLComponents(url: endpoint, resolvingAgainstBaseURL: false) else { throw .unreadable }
        parts.path = path
        parts.queryItems = query.isEmpty ? nil : query
        guard let url = parts.url else { throw .unreadable }
        var request = URLRequest(url: url)
        request.httpMethod = method
        request.cachePolicy = .reloadIgnoringLocalCacheData
        request.httpShouldHandleCookies = false
        if method == "POST" {
            guard let token = state.withLock({ $0.token }) else { throw .noSession }
            request.setValue(token, forHTTPHeaderField: "x-hub-token")
        }
        return request
    }

    private func postRequest(_ path: String, json: OutgoingJSON) throws(DoorFailure) -> URLRequest {
        var request = try baseRequest(path, method: "POST")
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.httpBody = Data(json.text.utf8)
        return request
    }

    private func getJSON(_ path: String, query: [URLQueryItem] = []) async throws(DoorFailure) -> JSONValue {
        let response = try await perform(try baseRequest(path, method: "GET", query: query), maxBody: Self.maxJSON)
        return try decode(response)
    }

    private func postJSON(_ path: String, _ fields: [String: OutgoingJSON]) async throws(DoorFailure) -> JSONValue {
        let response = try await perform(try postRequest(path, json: .object(fields)), maxBody: Self.maxJSON)
        return try decode(response)
    }

    private func decode(_ response: TransportResponse) throws(DoorFailure) -> JSONValue {
        do {
            try DepthGuard.check(response.body)
            let json = try JSON.parse(response.body, limits: .door)
            if case .object(let o) = json, case .string(let s)? = o["now"], let now = DoorDate.parse(s) {
                state.withLock { $0.clock.record(door: now, sent: response.sent, received: response.received) }
            }
            return json
        } catch {
            throw .unreadable
        }
    }

    /// One request read whole: transport errors mapped, the address judged, the clock sampled, refusals decoded.
    private func perform(_ request: URLRequest, maxBody: Int) async throws(DoorFailure) -> TransportResponse {
        let response: TransportResponse
        do {
            response = try await transport.send(request, maxBody: maxBody)
        } catch {
            throw Refusals.failure(for: error, mayHaveArrived: request.httpMethod == "POST")
        }
        guard checkAddressNow(response.remoteAddress) else { throw .addressRefused }
        recordClock(headers: response.headers, body: nil, sent: response.sent, received: response.received)
        guard response.status == 200 else {
            throw Refusals.failure(for: DoorRefusal.decode(status: response.status, body: response.body))
        }
        return response
    }

    private func recordClock(headers: [String: String], body: Data?, sent: Date, received: Date) {
        guard let date = headers["date"].flatMap(DoorDate.parseHTTP) else { return }
        state.withLock { $0.clock.record(door: date, sent: sent, received: received) }
    }

    private func checkAddress(_ address: String?) async -> Bool {
        checkAddressNow(address)
    }

    private func checkAddressNow(_ address: String?) -> Bool {
        if TransportGuard.allows(address, mode: guardMode) { return true }
        state.withLock { $0.guardTripped = true; $0.token = nil }
        return false
    }
}

/// The few JSON bodies the app sends, written by hand so nothing but these shapes can leave.
enum OutgoingJSON: Sendable {
    case string(String)
    case int(Int)
    case object([String: OutgoingJSON])

    var text: String {
        switch self {
        case .string(let s):
            var out = ""
            Canonical.quote(s, into: &out)
            return out
        case .int(let i):
            return String(i)
        case .object(let fields):
            return "{" + fields.keys.sorted().map { k in
                var key = ""
                Canonical.quote(k, into: &key)
                return key + ":" + fields[k]!.text
            }.joined(separator: ",") + "}"
        }
    }
}
