import Foundation
import Testing
@testable import SentinelKit

@Suite("Surface: Your call cards (ISC-203)")
struct QuestionCardTests {
    @Test("the card: Your call, From Sentinel, the prompt and labels as sent, the outside line")
    func card() throws {
        let item = Cards.question(id: 6, outside: ["web", "email"])
        let q = try #require(QuestionCardModel(item: item))
        #expect(q.id == 6)
        #expect(q.prompt == "Which plan for tomorrow?")
        #expect(q.options.map(\.label) == ["Plan A", "Plan B", "Plan C"])
        #expect(q.outsideLine == "Sentinel read outside content for this: web, email")
        #expect(QuestionCardModel.label == "Your call")
        #expect(QuestionCardModel.fromLine == "From Sentinel")
        #expect(QuestionCardModel(item: Cards.question(id: 7)).map(\.outsideLine) == .some(nil))
        #expect(QuestionCardModel(item: Cards.card(.reply, id: 8)) == nil)
        #expect(QuestionCardModel.chosen("Plan B") == "Chosen: Plan B")
    }

    @Test("a chip answers with the option's value and no text; a value the card does not offer sends nothing")
    func choose() throws {
        let q = try #require(QuestionCardModel(item: Cards.question(id: 6)))
        let m = try #require(q.choose("plan_b", clientID: "c1"))
        #expect(m.text.isEmpty)
        #expect(m.answer == .init(question: 6, value: "plan_b"))
        #expect(m.isWellFormed)
        #expect(q.choose("plan_z") == nil)
        #expect(q.label(for: "plan_c") == "Plan C")
    }

    @Test("Reply in Words: his text with the question and no value; only where the card allows words")
    func words() throws {
        let open = try #require(QuestionCardModel(item: Cards.question(id: 6, words: true)))
        let m = try #require(open.reply("  Neither, rest day  ", clientID: "c2"))
        #expect(m.text == "Neither, rest day")
        #expect(m.answer == .init(question: 6, value: nil))
        #expect(open.reply("   ") == nil)
        let closed = try #require(QuestionCardModel(item: Cards.question(id: 6, words: false)))
        #expect(closed.reply("Neither") == nil)
    }

    @Test("the door never gets both text and a value, or neither")
    func wellFormed() {
        #expect(!OutgoingMessage(answer: .init(question: 1, value: "a"), text: "words").isWellFormed)
        #expect(!OutgoingMessage(answer: .init(question: 1, value: nil), text: "").isWellFormed)
        #expect(!OutgoingMessage(answer: .init(question: 0, value: "a")).isWellFormed)
        #expect(!OutgoingMessage(answer: .init(question: 1, value: "")).isWellFormed)
        #expect(OutgoingMessage(text: "hi").isWellFormed)
        #expect(!OutgoingMessage(text: "").isWellFormed)
    }

    @Test("the answer goes to POST /ask as {answer: {question, value}, device, client_id}, read as a stream")
    func request() async throws {
        let stream = try Fixture.data("stream-reply.ndjson")
        let transport = FakeTransport(reply: NetCalls.standardReply, stream: { _ in FakeTransport.StreamReply(chunks: [stream]) })
        let client = DoorClient(endpoint: NetCalls.endpoint, device: "iphone-fx01", transport: transport, timing: NetCalls.fast)
        _ = try await client.openSession()
        let q = try #require(QuestionCardModel(item: Cards.question(id: 6)))
        var updates: [TurnUpdate] = []
        for await u in client.send(try #require(q.choose("plan_a", clientID: "c3"))) { updates.append(u) }
        #expect(updates.contains { if case .event(.done) = $0 { return true } else { return false } })
        let ask = try #require(transport.requests.last { $0.url?.path == "/ask" })
        let body = try JSON.parse(ask.httpBody ?? Data())
        #expect(body["answer"]?["question"]?.intValue == 6)
        #expect(body["answer"]?["value"]?.stringValue == "plan_a")
        #expect(body["text"] == nil)
        #expect(body["device"]?.stringValue == "iphone-fx01")
        #expect(body["client_id"]?.stringValue == "c3")

        let words = try #require(QuestionCardModel(item: Cards.question(id: 6, words: true)).flatMap { $0.reply("Rest", clientID: "c4") })
        for await _ in client.send(words) {}
        let second = try #require(transport.requests.last { $0.url?.path == "/ask" })
        let wbody = try JSON.parse(second.httpBody ?? Data())
        #expect(wbody["text"]?.stringValue == "Rest")
        #expect(wbody["answer"]?["question"]?.intValue == 6)
        #expect(wbody["answer"]?["value"] == nil)
    }
}

/// The door answers the Surface suites use: the recorded fixtures by route, as the Core network suites do.
enum NetCalls {
    static let endpoint = URL(string: "http://127.0.0.1:4800")!
    static let fast = DoorClient.Timing(streamSilence: .milliseconds(200), recoveryInterval: .milliseconds(20))

    static func standardReply(_ request: URLRequest) -> FakeTransport.Reply {
        let name: String
        switch request.url?.path {
        case "/session": name = "session.json"
        case "/health": name = "health.json"
        case "/feed": name = "feed.json"
        case "/thread": name = "thread-tail.json"
        case "/stop": name = "stop.json"
        case "/approve": name = "approve-approval-denied.json"
        case "/feed/settle": name = "feed.json"
        case "/voice/transcribe": name = "transcribe.json"
        default: return FakeTransport.Reply(status: 404, body: (try? Fixture.data("refusal-no-route.json")) ?? Data())
        }
        return FakeTransport.Reply(body: (try? Fixture.data(name)) ?? Data())
    }
}
