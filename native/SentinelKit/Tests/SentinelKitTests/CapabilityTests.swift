import Foundation
import Testing
@testable import SentinelKit

@Suite("Surface: against today's door (ISC-164)")
struct CapabilityTests {
    /// Every route today's door answers, by method (door/door.ts `handle`).
    static let doorRoutes: Set<String> = [
        "GET /health", "GET /session", "GET /thread", "GET /feed", "GET /training", "GET /passkey",
        "POST /voice/transcribe", "POST /voice/speak", "POST /feed/settle", "POST /alert", "POST /approve/challenge",
        "POST /approve", "POST /stop", "POST /ask", "POST /passkey/register/options", "POST /passkey/register",
    ]

    @Test("today's door: no questions, no focus, no device approvals; voice from its health")
    func today() throws {
        let health = try Health(json: Fixture.json("health.json"))
        let c = Capability(health: health)
        #expect(!c.questionsOn)
        #expect(!c.approveInApp)
        #expect(c.voice == health.voice)
        #expect(ApproveRoute.decide(capability: c, endpoint: NetCalls.endpoint) == .browser(URL(string: "http://127.0.0.1:4800/")!))
    }

    @Test("every behaviour the surface uses calls only routes the door has, and never the cut ones")
    func routes() async throws {
        let stream = try Fixture.data("stream-reply.ndjson")
        let transport = FakeTransport(reply: NetCalls.standardReply, stream: { _ in FakeTransport.StreamReply(chunks: [stream]) })
        let client = DoorClient(endpoint: NetCalls.endpoint, device: "iphone-fx01", transport: transport, timing: NetCalls.fast)
        let health = try await client.health()
        _ = try await client.openSession()
        let feed = try await client.feed(questionsOn: Capability(health: health).questionsOn)
        _ = try await client.thread(.tail(200))
        _ = try await client.thread(.since(1))
        for await _ in client.send(OutgoingMessage(text: "hello")) {}
        try await client.stop()
        let approvalFeed = try CatalogDecoder.feed(Fixture.data("feed-approval.json"), questionsOn: false)
        if let card = approvalFeed.items.first(where: { $0.kind == .approval })?.approval {
            try await client.deny(card)
        }
        if let item = feed.items.first {
            try await client.settle(item: item.id, action: .dismiss)
        }
        let called = Set(transport.requests.map { "\($0.httpMethod ?? "GET") \($0.url?.path ?? "")" })
        #expect(called.isSubset(of: Self.doorRoutes), "called a route the door does not have: \(called.subtracting(Self.doorRoutes))")
        #expect(!called.contains("POST /approve/challenge"))
        #expect(!called.contains { $0.contains("/session/") })
        // Deny is the only decision the app sends on today's door.
        let decisions = transport.requests.filter { $0.url?.path == "/approve" }.compactMap { try? JSON.parse($0.httpBody ?? Data()) }
        #expect(decisions.allSatisfy { $0["decision"]?.stringValue == "denied" })
    }

    @Test("a thread read is never unbounded")
    func bounded() async throws {
        let transport = FakeTransport(reply: NetCalls.standardReply)
        let client = DoorClient(endpoint: NetCalls.endpoint, device: "iphone-fx01", transport: transport, timing: NetCalls.fast)
        _ = try await client.thread(.tail(200))
        _ = try await client.thread(.since(5))
        for r in transport.requests where r.url?.path == "/thread" {
            let q = URLComponents(url: r.url!, resolvingAgainstBaseURL: false)?.queryItems ?? []
            #expect(q.contains { ["tail", "since", "before"].contains($0.name) })
        }
    }
}
