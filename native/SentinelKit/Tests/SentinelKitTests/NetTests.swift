import Foundation
import Synchronization
import Testing
@testable import SentinelKit

/// Reading the door's NDJSON stream (PLAN § 2.2, ISC-87 to ISC-95).
@Suite("Net: stream lines")
struct SplitterTests {
    static func corpus() throws -> (Data, [Data]) {
        let names = ["stream-slow.ndjson", "stream-approval-denied.ndjson", "stream-stopped.ndjson"]
        let data = try names.reduce(Data()) { $0 + (try Fixture.data($1)) }
        let lines = try names.flatMap { try Fixture.lines($0) }
        return (data, lines)
    }

    @Test("cut at every byte offset, the stream gives the same lines")
    func everyOffset() throws {
        let (data, whole) = try Self.corpus()
        for cut in 0...data.count {
            var splitter = NDJSONSplitter()
            var lines = try splitter.push(data.prefix(cut))
            lines += try splitter.push(data.dropFirst(cut))
            if let last = splitter.finish() { lines.append(last) }
            #expect(lines == whole, "cut at \(cut)")
        }
    }

    @Test("2,000 random chunkings give the same lines")
    func randomChunks() throws {
        let (data, whole) = try Self.corpus()
        var rng = SplitMix64(seed: 0xC4C4)
        for _ in 0..<2_000 {
            var splitter = NDJSONSplitter()
            var lines: [Data] = []
            var at = 0
            while at < data.count {
                let size = Int.random(in: 1...97, using: &rng)
                lines += try splitter.push(data[at..<min(data.count, at + size)])
                at += size
            }
            if let last = splitter.finish() { lines.append(last) }
            #expect(lines == whole)
        }
    }

    @Test("a 5 MiB line is refused; a line at the limit passes and one byte over does not")
    func lineLimits() throws {
        var big = NDJSONSplitter()
        #expect(throws: NDJSONSplitter.Failure.lineTooLong) { try big.push(Data(repeating: 0x61, count: 5 * 1024 * 1024)) }
        var edge = NDJSONSplitter(maxLine: 10)
        let atLimit = try edge.push(Data(repeating: 0x61, count: 10) + Data([0x0A]))
        #expect(atLimit.count == 1)
        var over = NDJSONSplitter(maxLine: 10)
        _ = try over.push(Data(repeating: 0x61, count: 6))
        #expect(throws: NDJSONSplitter.Failure.lineTooLong) { try over.push(Data(repeating: 0x61, count: 5)) }
    }

    @Test("blank lines are skipped; a last line with no newline is read at the end; CRLF lines still decode")
    func edges() throws {
        var splitter = NDJSONSplitter()
        let lines = try splitter.push(Data(utf8: "\n\n{\"type\":\"tick\"}\r\n\n{\"type\":\"queued\",\"ahead\":2}"))
        #expect(lines.count == 1)
        #expect(splitter.pending > 0)
        let finished = splitter.finish()
        let last = try #require(finished)
        #expect(StreamEvent.decode(line: last) == .queued(ahead: 2))
        #expect(StreamEvent.decode(line: Data(utf8: "{\"type\":\"tick\"}\r")) == .tick)
    }

    @Test("lines that are not events decode as unknown or malformed, never as an event")
    func oddLines() {
        #expect(StreamEvent.decode(line: Data(utf8: #"{"type":"teleport"}"#)) == .unknown(type: "teleport"))
        if case .malformed = StreamEvent.decode(line: Data(utf8: #"{"type":"delta"}"#)) {} else { Issue.record("delta without text") }
        if case .malformed = StreamEvent.decode(line: Data(utf8: "not json")) {} else { Issue.record("not json") }
        if case .malformed = StreamEvent.decode(line: Data(utf8: #"{"type":"accepted","id":"1","turn":1,"thread_id":"x"}"#)) {} else {
            Issue.record("a string id")
        }
    }
}

@Suite("Net: the stream reader and its watchdog")
struct StreamReaderTests {
    static func chunks(_ parts: [Data], end: FakeTransport.StreamEnd) -> AsyncThrowingStream<Data, any Error> {
        AsyncThrowingStream { continuation in
            for part in parts { continuation.yield(part) }
            switch end {
            case .close: continuation.finish()
            case .silence: break
            case .drop: continuation.finish(throwing: TransportError.url(.networkConnectionLost))
            }
        }
    }

    @Test("a stream that goes quiet ends as silent once the watchdog's time is up")
    func silence() async throws {
        let events = Mutex<[StreamEvent]>([])
        let started = ContinuousClock.now
        let end = await StreamReader.read(Self.chunks([try Fixture.data("stream-reply.ndjson").prefix(40)], end: .silence),
                                          watchdog: Watchdog(silence: .milliseconds(300))) { e in
            events.withLock { $0.append(e) }
            return false
        }
        #expect(end == .silent)
        #expect(ContinuousClock.now - started >= .milliseconds(300))
        #expect(events.withLock { $0.isEmpty })
    }

    @Test("an over-long line ends the read as lineTooLong; a dropped connection as broken")
    func failures() async {
        let long = await StreamReader.read(Self.chunks([Data(repeating: 0x61, count: 64)], end: .close),
                                           watchdog: Watchdog(silence: .seconds(5)), maxLine: 32) { _ in false }
        #expect(long == .lineTooLong)
        let dropped = await StreamReader.read(Self.chunks([], end: .drop), watchdog: Watchdog(silence: .seconds(5))) { _ in false }
        #expect(dropped == .broken(.url(.networkConnectionLost)))
    }

    @Test("the consumer can stop the read at a terminal event")
    func stopsEarly() async throws {
        let seen = Mutex(0)
        let end = await StreamReader.read(Self.chunks([try Fixture.data("stream-reply.ndjson")], end: .silence),
                                          watchdog: Watchdog(silence: .seconds(5))) { e in
            seen.withLock { $0 += 1 }
            if case .done = e { return true }
            return false
        }
        #expect(end == .finished)
        #expect(seen.withLock { $0 } == 3)
    }
}

/// The door client against a scripted transport (PLAN § 2, ISC-87 to ISC-99, SECURITY.md S6, S7, S16).
@Suite("Net: the door client")
struct DoorClientTests {
    static let endpoint = URL(string: "http://127.0.0.1:4801")!
    static let fast = DoorClient.Timing(streamSilence: .milliseconds(300), recoveryInterval: .milliseconds(20))

    static func standardReply(_ request: URLRequest) -> FakeTransport.Reply {
        let name: String
        switch request.url?.path {
        case "/session": name = "session.json"
        case "/health": name = "health.json"
        case "/feed": name = "feed.json"
        case "/thread": name = "thread-tail.json"
        case "/stop": name = "stop.json"
        case "/passkey": name = "passkey.json"
        default: return FakeTransport.Reply(status: 404, body: (try? Fixture.data("refusal-no-route.json")) ?? Data())
        }
        return FakeTransport.Reply(body: (try? Fixture.data(name)) ?? Data())
    }

    static func chunked(_ data: Data, size: Int = 7) -> [Data] {
        stride(from: 0, to: data.count, by: size).map { data[$0..<min(data.count, $0 + size)] }
    }

    static func collect(_ updates: AsyncStream<TurnUpdate>) async -> [TurnUpdate] {
        var all: [TurnUpdate] = []
        for await u in updates { all.append(u) }
        return all
    }

    @Test("reads decode; a POST before a session is refused before anything leaves; after one it carries the token")
    func readsAndToken() async throws {
        let transport = FakeTransport(reply: Self.standardReply)
        let client = DoorClient(endpoint: Self.endpoint, device: "iphone-fx01", transport: transport, timing: Self.fast)
        #expect(try await client.health().voice)
        let feed = try await client.feed(questionsOn: false)
        #expect(feed.items.allSatisfy { !$0.kind.isUnknown })
        await #expect(throws: DoorFailure.noSession) { try await client.stop() }
        #expect(!transport.requests.contains { $0.url?.path == "/stop" })
        let session = try await client.openSession()
        #expect(client.hasSession)
        try await client.stop()
        let stop = try #require(transport.requests.last { $0.url?.path == "/stop" })
        #expect(stop.httpMethod == "POST")
        #expect(stop.value(forHTTPHeaderField: "x-hub-token") == session.token)
        #expect(try JSON.parse(stop.httpBody ?? Data())["device"] == .string("iphone-fx01"))
        client.endSession()
        #expect(!client.hasSession)
    }

    @Test("a send streams to done; the request carries the text, the device and the client id")
    func sendStreams() async throws {
        let body = try Fixture.data("stream-reply.ndjson")
        let transport = FakeTransport(reply: Self.standardReply, stream: { _ in FakeTransport.StreamReply(chunks: Self.chunked(body)) })
        let client = DoorClient(endpoint: Self.endpoint, device: "iphone-fx01", transport: transport, timing: Self.fast)
        try await client.openSession()
        let updates = await Self.collect(client.send(OutgoingMessage(text: "Hello from the fixture recorder", clientID: "fx-reply")))
        var live = LiveTurn()
        updates.forEach { live.apply($0) }
        #expect(live.phase == .done)
        #expect(live.streamedText.hasPrefix("**Heard.**"))
        #expect(!updates.contains(.detached))
        let ask = try #require(transport.requests.last { $0.url?.path == "/ask" })
        let sent = try JSON.parse(ask.httpBody ?? Data())
        #expect(sent["text"] == .string("Hello from the fixture recorder"))
        #expect(sent["device"] == .string("iphone-fx01"))
        #expect(sent["client_id"] == .string("fx-reply"))
    }

    @Test("a silent stream detaches, then the reply is read from the thread once, never doubled")
    func recovery() async throws {
        let accepted = Data(utf8: "{\"type\":\"accepted\",\"id\":1,\"turn\":1,\"thread_id\":\"f25ee28e-78e5-4105-928c-f833cd37bebc\",\"client_id\":\"fx-reply\"}\n{\"type\":\"delta\",\"text\":\"**Heard.** You said\"}\n")
        let reads = Mutex(0)
        let tail = try Fixture.data("thread-tail.json")
        let early = Data(utf8: "{\"thread_id\":\"f25ee28e-78e5-4105-928c-f833cd37bebc\",\"rows\":[]}")
        let transport = FakeTransport(reply: { request in
            guard request.url?.path == "/thread" else { return Self.standardReply(request) }
            #expect(request.url?.query == "since=1")
            let n = reads.withLock { $0 += 1; return $0 }
            return FakeTransport.Reply(body: n < 3 ? early : tail)
        }, stream: { _ in FakeTransport.StreamReply(chunks: [accepted], end: .silence) })
        let client = DoorClient(endpoint: Self.endpoint, device: "iphone-fx01", transport: transport, timing: Self.fast)
        try await client.openSession()
        let updates = await Self.collect(client.send(OutgoingMessage(text: "Hello", clientID: "fx-reply")))
        #expect(updates.contains(.detached))
        let recovered = updates.compactMap { if case .recovered(let row) = $0 { return row } else { return nil } }
        #expect(recovered.count == 1)
        #expect(recovered.first?.id == 2)
        var live = LiveTurn()
        updates.forEach { live.apply($0) }
        live.apply(.recovered(try #require(recovered.first)))
        #expect(live.phase == .done)
        #expect(live.text == recovered.first?.text)
        #expect(reads.withLock { $0 } >= 3)
    }

    @Test("a resend with the same client id reattaches to the first turn and reads its reply")
    func duplicate() async throws {
        let transport = FakeTransport(reply: Self.standardReply, stream: { _ in
            FakeTransport.StreamReply(chunks: [(try? Fixture.data("stream-duplicate.ndjson")) ?? Data()])
        })
        let client = DoorClient(endpoint: Self.endpoint, device: "iphone-fx01", transport: transport, timing: Self.fast)
        try await client.openSession()
        let updates = await Self.collect(client.send(OutgoingMessage(text: "Hello", clientID: "fx-reply")))
        #expect(updates.first == .event(.duplicate(id: 1, turn: 1)))
        var live = LiveTurn()
        updates.forEach { live.apply($0) }
        #expect(live.phase == .done)
        #expect(live.replyID == 2)
    }

    @Test("a connection that drops before the door accepts is unconfirmed, never 'not sent'")
    func dropBeforeAccept() async throws {
        let transport = FakeTransport(reply: Self.standardReply, stream: { _ in FakeTransport.StreamReply(end: .drop) })
        let client = DoorClient(endpoint: Self.endpoint, device: "iphone-fx01", transport: transport, timing: Self.fast)
        try await client.openSession()
        let updates = await Self.collect(client.send(OutgoingMessage(text: "Hello", clientID: "fx-x")))
        #expect(updates == [.failed(.unconfirmed)])
        #expect(Notices.sendFailed(.unconfirmed).isEmpty == false)
    }

    @Test("a refusal is read from the body; text over 20,000 characters never leaves")
    func refusals() async throws {
        let refusal = try Fixture.json("refusal-too-long.json")
        let body = Data(try #require(refusal["body"]?.stringValue).utf8)
        let transport = FakeTransport(reply: Self.standardReply, stream: { _ in FakeTransport.StreamReply(status: 413, chunks: [body]) })
        let client = DoorClient(endpoint: Self.endpoint, device: "iphone-fx01", transport: transport, timing: Self.fast)
        try await client.openSession()
        let refused = await Self.collect(client.send(OutgoingMessage(text: "x", clientID: "fx-y")))
        #expect(refused == [.failed(.server("The message is over 20,000 characters."))])
        let before = transport.requests.count
        let long = await Self.collect(client.send(OutgoingMessage(text: String(repeating: "a", count: DoorClient.maxText + 1), clientID: "fx-z")))
        #expect(long == [.failed(.server(nil))])
        let empty = await Self.collect(client.send(OutgoingMessage(text: "", clientID: "fx-z")))
        #expect(empty == [.failed(.server(nil))])
        let badID = await Self.collect(client.send(OutgoingMessage(text: "x", clientID: "has space")))
        #expect(badID == [.failed(.server(nil))])
        #expect(transport.requests.count == before)
    }

    @Test("an answer from outside the guard's range trips the guard and drops the session (S6)")
    func addressGuard() async throws {
        let transport = FakeTransport(reply: Self.standardReply)
        let client = DoorClient(endpoint: Self.endpoint, device: "iphone-fx01", transport: transport, timing: Self.fast)
        try await client.openSession()
        transport.answer(from: "100.100.1.1")
        await #expect(throws: DoorFailure.addressRefused) { try await client.health() }
        #expect(client.guardTripped)
        #expect(!client.hasSession)
        transport.answer(from: nil)
        await #expect(throws: DoorFailure.addressRefused) { try await client.health() }
    }

    @Test("a body that is not the door's JSON is unreadable, not a crash")
    func unreadableBodies() async {
        for body in ["<html>hi</html>", "{\"status\":\"ok\"}", String(repeating: "[", count: 40) + String(repeating: "]", count: 40), "{\"a\":1,\"a\":2}"] {
            let transport = FakeTransport(reply: { _ in FakeTransport.Reply(body: Data(utf8: body)) })
            let client = DoorClient(endpoint: Self.endpoint, device: "iphone-fx01", transport: transport, timing: Self.fast)
            await #expect(throws: DoorFailure.unreadable) { try await client.health() }
        }
    }
}

@Suite("Net: the address guard, the debug door and the clock")
struct GuardTests {
    @Test("loopback mode takes 127.0.0.1 only", arguments: [
        ("127.0.0.1", true), ("::ffff:127.0.0.1", true), ("127.0.0.2", false), ("::1", false), ("localhost", false),
        ("127.0.0.01", false), ("100.64.0.7", false),
    ])
    func loopback(address: String, allowed: Bool) {
        #expect(TransportGuard.allows(address, mode: .loopback) == allowed)
    }

    @Test("tailnet mode takes 100.64.0.0/10 only", arguments: [
        ("100.64.0.1", true), ("100.127.255.255", true), ("100.64.0.7", true), ("::FFFF:100.64.0.7", true),
        ("100.63.255.255", false), ("100.128.0.0", false), ("010.64.0.1", false), ("100.64.0", false), ("100.64.0.1.5", false),
        ("100.64.0.256", false), ("\u{FF11}00.64.0.1", false), ("1.1.1.1", false), ("", false),
    ])
    func tailnet(address: String, allowed: Bool) {
        #expect(TransportGuard.allows(address, mode: .tailnet) == allowed)
    }

    @Test("no address is no answer")
    func noAddress() {
        #expect(!TransportGuard.allows(nil, mode: .tailnet))
        #expect(TransportGuard.mode(for: URL(string: "http://127.0.0.1:4801")!) == .loopback)
        #expect(TransportGuard.mode(for: URL(string: "https://hub.example.ts.net:8443")!) == .tailnet)
    }

    #if DEBUG
    @Test("the debug door is a loopback address on a port from 4800 to 4899, and nothing else", arguments: [
        (["-SentinelDoor", "http://127.0.0.1:4801"], true), (["-SentinelDoor", "http://127.0.0.1:4899/"], true),
        (["-SentinelDoor", "http://127.0.0.1:4900"], false), (["-SentinelDoor", "http://127.0.0.1:8787"], false),
        (["-SentinelDoor", "https://127.0.0.1:4801"], false), (["-SentinelDoor", "http://localhost:4801"], false),
        (["-SentinelDoor", "http://127.0.0.1:4801/x"], false), (["-SentinelDoor", "http://127.0.0.1:4801?a=1"], false),
        (["-SentinelDoor", "http://u:p@127.0.0.1:4801"], false), (["-SentinelDoor", "http://100.64.0.7:8787"], false),
        (["-SentinelDoor"], false), ([], false),
    ])
    func debugDoor(arguments: [String], accepted: Bool) {
        #expect((DoorEndpoint.resolve(launchArguments: ["Sentinel"] + arguments) != nil) == accepted)
    }
    #endif

    @Test("the clock offset is the median of the last five samples, each taken at the middle of its round trip")
    func clock() {
        var clock = ClockOffset()
        let t0 = Date(timeIntervalSince1970: 1_800_000_000)
        #expect(clock.offset == 0)
        clock.record(door: t0.addingTimeInterval(101), sent: t0, received: t0.addingTimeInterval(2))
        #expect(clock.offset == 100)
        for skew in [100.0, 100, 9_000, 100, 100] { clock.record(door: t0.addingTimeInterval(skew), sent: t0, received: t0) }
        #expect(clock.sampleCount == ClockOffset.window)
        #expect(clock.offset == 100)
        clock.record(door: t0, sent: t0.addingTimeInterval(5), received: t0)
        #expect(clock.sampleCount == ClockOffset.window)
        #expect(clock.remaining(until: t0.addingTimeInterval(160), deviceNow: t0) == 60)
        #expect(clock.remaining(until: t0, deviceNow: t0) == 0)
    }

    @Test("transport errors that prove nothing arrived say offline; the rest of a send say unconfirmed")
    func transportFailures() {
        #expect(Refusals.failure(for: .url(.cannotConnectToHost), mayHaveArrived: true) == .offline)
        #expect(Refusals.failure(for: .url(.serverCertificateUntrusted), mayHaveArrived: true) == .untrusted)
        #expect(Refusals.failure(for: .url(.networkConnectionLost), mayHaveArrived: true) == .unconfirmed)
        #expect(Refusals.failure(for: .url(.networkConnectionLost), mayHaveArrived: false) == .offline)
        #expect(Refusals.failure(for: .tooLarge, mayHaveArrived: true) == .unreadable)
    }
}
