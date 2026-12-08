import CryptoKit
import Foundation
import LocalAuthentication
import Synchronization
@testable import SentinelKit

/// The recorded door answers and the parity fixtures (tools/record-fixtures.ts, test/native-*-parity.test.ts).
enum Fixture {
    static var folder: URL { Bundle.module.url(forResource: "Fixtures", withExtension: nil)! }

    static func data(_ name: String) throws -> Data {
        try Data(contentsOf: folder.appendingPathComponent(name))
    }

    static func json(_ name: String) throws -> JSONValue {
        try JSON.parse(data(name))
    }

    /// The non-blank lines of an NDJSON fixture.
    static func lines(_ name: String) throws -> [Data] {
        try data(name).split(separator: 0x0A).filter { !$0.isEmpty }.map { Data($0) }
    }

    static func names(withSuffix suffix: String) throws -> [String] {
        try FileManager.default.contentsOfDirectory(atPath: folder.path).filter { $0.hasSuffix(suffix) }.sorted()
    }
}

/// A small seeded generator, so every random test is the same on every run and a failure can be replayed.
struct SplitMix64: RandomNumberGenerator {
    var state: UInt64

    init(seed: UInt64) {
        state = seed
    }

    mutating func next() -> UInt64 {
        state &+= 0x9E37_79B9_7F4A_7C15
        var z = state
        z = (z ^ (z >> 30)) &* 0xBF58_476D_1CE4_E5B9
        z = (z ^ (z >> 27)) &* 0x94D0_49BB_1331_11EB
        return z ^ (z >> 31)
    }
}

extension JSONValue {
    /// Reads a string member, for tests.
    subscript(_ key: String) -> JSONValue? {
        if case .object(let o) = self { return o[key] }
        return nil
    }

    var stringValue: String? {
        if case .string(let s) = self { return s }
        return nil
    }

    var arrayValue: [JSONValue]? {
        if case .array(let a) = self { return a }
        return nil
    }

    var intValue: Int? {
        if case .number(let n) = self { return n.integer }
        return nil
    }
}

/// Software keys for tests. Compiled into the test target only, so no build of the app can hold one
/// (PLAN § 3, ATTACK X12, ISC-214); the release scan checks that the name never reaches a Release binary.
final class MemoryKeyStore: KeyStore, Sendable {
    private let keys = Mutex<[KeyPurpose: P256.Signing.PrivateKey]>([:])

    func create(_ purpose: KeyPurpose) throws(KeyStoreError) -> PublicKeyInfo {
        let key = P256.Signing.PrivateKey()
        keys.withLock { $0[purpose] = key }
        return PublicKeyInfo(purpose: purpose, x963: key.publicKey.x963Representation)
    }

    func publicKey(_ purpose: KeyPurpose) throws(KeyStoreError) -> PublicKeyInfo? {
        keys.withLock { $0[purpose] }.map { PublicKeyInfo(purpose: purpose, x963: $0.publicKey.x963Representation) }
    }

    func sign(_ message: Data, purpose: KeyPurpose, context: LAContext?) throws(KeyStoreError) -> Data {
        guard let key = keys.withLock({ $0[purpose] }) else { throw .notFound }
        do { return try key.signature(for: message).derRepresentation } catch { throw .signing }
    }

    func delete(_ purpose: KeyPurpose) throws(KeyStoreError) {
        _ = keys.withLock { $0.removeValue(forKey: purpose) }
    }
}

/// A transport that answers from a script, records every request, and can go silent or drop mid-stream.
final class FakeTransport: Transport, Sendable {
    struct Reply: Sendable {
        var status = 200
        var headers: [String: String] = ["content-type": "application/json"]
        var body = Data()
    }

    enum StreamEnd: Sendable {
        /// The door closes the stream.
        case close
        /// Nothing more arrives, and the connection stays open.
        case silence
        /// The connection drops.
        case drop
    }

    struct StreamReply: Sendable {
        var status = 200
        var headers: [String: String] = ["content-type": "application/x-ndjson"]
        var chunks: [Data] = []
        var end: StreamEnd = .close
    }

    private let state = Mutex<(requests: [URLRequest], address: String?)>(([], "127.0.0.1"))
    private let reply: @Sendable (URLRequest) -> Reply
    private let streamReply: @Sendable (URLRequest) -> StreamReply

    init(reply: @escaping @Sendable (URLRequest) -> Reply = { _ in Reply() },
         stream: @escaping @Sendable (URLRequest) -> StreamReply = { _ in StreamReply() }) {
        self.reply = reply
        self.streamReply = stream
    }

    var requests: [URLRequest] { state.withLock { $0.requests } }

    /// The address every answer claims to come from.
    func answer(from address: String?) {
        state.withLock { $0.address = address }
    }

    func send(_ request: URLRequest, maxBody: Int) async throws(TransportError) -> TransportResponse {
        let address = state.withLock { s in
            s.requests.append(request)
            return s.address
        }
        let r = reply(request)
        guard r.body.count <= maxBody else { throw .tooLarge }
        return TransportResponse(status: r.status, headers: r.headers, body: r.body, remoteAddress: address, sent: Date(), received: Date())
    }

    func stream(_ request: URLRequest) async throws(TransportError) -> TransportStream {
        let address = state.withLock { s in
            s.requests.append(request)
            return s.address
        }
        let r = streamReply(request)
        let chunks = AsyncThrowingStream<Data, any Error> { continuation in
            for chunk in r.chunks { continuation.yield(chunk) }
            switch r.end {
            case .close: continuation.finish()
            case .silence: break
            case .drop: continuation.finish(throwing: URLError(.networkConnectionLost))
            }
        }
        return TransportStream(status: r.status, headers: r.headers, chunks: chunks, remoteAddress: { address }, sent: Date(), received: Date())
    }
}

extension Data {
    init(utf8 text: String) {
        self = Data(text.utf8)
    }
}
