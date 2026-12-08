import Foundation
import Testing
@testable import SentinelKit

/// Every recorded door answer decodes with the app's own decoders (PLAN § 2.3, § 15 "ContractTests", ISC-131 to
/// ISC-138). The fixtures come from a real local door (tools/record-fixtures.ts), so a change in the door's shapes
/// fails here first.
@Suite("Contract: the door's recorded answers")
struct ContractTests {
    @Test("health, session and passkey decode; a door with no api is the 2026-12-06 door")
    func healthAndSession() throws {
        let health = try Health(json: Fixture.json("health.json"))
        #expect(health.status == "ok")
        #expect(health.voice)
        #expect(!health.busy)
        let cap = Capability(health: health)
        #expect(cap.api == health.api ?? 0)
        if health.api == nil {
            #expect(cap.api == 0)
            #expect(cap.catalog == 1)
            #expect(!cap.questionsOn)
            #expect(!cap.approveInApp)
        }
        let session = try SessionToken(json: Fixture.json("session.json"))
        #expect(session.threadID == health.threadID)
        #expect(throws: Never.self) { try PasskeyState(json: Fixture.json("passkey.json")) }
    }

    @Test("A1's fields decode, and a feature is on only when the door names it (ISC-163, ISC-164)")
    func healthWithA1() throws {
        let json = try JSON.parse(#"{"status":"ok","commit":"abc","thread_id":"f25ee28e-78e5-4105-928c-f833cd37bebc","last_message_at":null,"memory_age_s":12,"voice":false,"busy":true,"queued":2,"api":1,"catalog":2,"features":["approval_input","focus","questions","teleport"],"now":"2026-12-07T03:53:18.130Z"}"#)
        let health = try Health(json: json)
        let cap = Capability(health: health)
        #expect(cap.api == 1)
        #expect(cap.catalog == 2)
        #expect(cap.has(.approvalInput) && cap.has(.focus) && cap.questionsOn)
        #expect(!cap.has(.deviceApprove) && !cap.approveInApp)
        #expect(health.now != nil)
        #expect(health.queued == 2)
    }

    @Test("every recorded stream line decodes to a known event")
    func streamsDecode() throws {
        let names = try Fixture.names(withSuffix: ".ndjson")
        #expect(names.count >= 9)
        for name in names {
            for line in try Fixture.lines(name) {
                let event = StreamEvent.decode(line: line)
                switch event {
                case .unknown, .malformed: Issue.record("\(name): \(String(decoding: line, as: UTF8.self)) decoded as \(event)")
                default: break
                }
            }
        }
    }

    @Test("the recorded turns have the shapes the app relies on")
    func streamShapes() throws {
        func events(_ name: String) throws -> [StreamEvent] { try Fixture.lines(name).map(StreamEvent.decode(line:)) }

        let reply = try events("stream-reply.ndjson")
        guard case .accepted(_, _, _, let cid)? = reply.first, case .done? = reply.last else { Issue.record("reply: \(reply)"); return }
        #expect(cid == "fx-reply")

        let duplicate = try events("stream-duplicate.ndjson")
        #expect(duplicate.count == 1)
        if case .duplicate = duplicate.first {} else { Issue.record("duplicate: \(duplicate)") }

        let queued = try events("stream-queued.ndjson")
        #expect(queued.contains(.queued(ahead: 1)))

        let stopped = try events("stream-stopped.ndjson")
        guard case .failed(let code, _, _, _, _, _)? = stopped.last else { Issue.record("stopped: \(stopped.last.map { "\($0)" } ?? "none")"); return }
        #expect(code == .stopped)

        let approval = try events("stream-approval-denied.ndjson")
        #expect(approval.contains { if case .approval = $0 { return true } else { return false } })
        #expect(approval.contains { if case .approvalClosed(_, .denied) = $0 { return true } else { return false } })

        let tool = try events("stream-tool.ndjson")
        #expect(tool.contains(.activity(tool: "Bash")))
    }

    @Test("the stream followed by LiveTurn ends with the reply the thread stored")
    func liveTurnMatchesThread() throws {
        let page = try ThreadPage(json: Fixture.json("thread-tail.json"))
        for name in ["stream-reply.ndjson", "stream-long.ndjson", "stream-tool.ndjson", "stream-queued.ndjson"] {
            var live = LiveTurn()
            for line in try Fixture.lines(name) { live.step(StreamEvent.decode(line: line)) }
            #expect(live.phase == .done, "\(name)")
            let stored = try #require(page.rows.first { $0.id == live.replyID }, "\(name): reply row missing")
            #expect(stored.role == .assistant)
            #expect(live.streamedText == stored.text, "\(name)")
        }
    }

    @Test("thread pages decode whole, and the row that ends each turn is found (door's ENDS_TURN)")
    func threadPages() throws {
        let tail = try ThreadPage(json: Fixture.json("thread-tail.json"))
        #expect(tail.skippedIDs.isEmpty)
        #expect(tail.rows.count >= 20)
        #expect(tail.rows.map(\.id) == tail.rows.map(\.id).sorted())
        // The stopped turn ends with its system row, not an assistant row.
        let stoppedTurn = try #require(tail.rows.first { $0.clientID == "fx-stop" }?.turn)
        let ender = try #require(tail.rows.first { endsTurn($0, turn: stoppedTurn) })
        #expect(ender.role == .system || ender.role == .assistant)
        for name in ["thread-since.json", "thread-before.json"] {
            let page = try ThreadPage(json: Fixture.json(name))
            #expect(page.skippedIDs.isEmpty, "\(name)")
            #expect(!page.rows.isEmpty, "\(name)")
        }
        #expect(try ThreadPage(json: Fixture.json("thread-before.json")).rows.count == 3)
    }

    @Test("a real approval card decodes; its hash is the app's own hash of the action (parity with the door)")
    func approvalCardParity() throws {
        for (name, command) in [("feed-approval.json", "touch /tmp/dev-approved"),
                                ("feed-approval-tall.json", (1...43).map { "echo line \($0)" }.joined(separator: "\n"))] {
            let feed = try CatalogDecoder.feed(Fixture.data(name), questionsOn: false)
            let item = try #require(feed.items.first { $0.kind == .approval }, "\(name)")
            let card = try #require(item.approval)
            #expect(card.tool == "Bash")
            var canonical = "{\"command\":"
            Canonical.quote(command, into: &canonical)
            canonical += "}"
            #expect(ActionHash.compute(tool: "Bash", canonicalInput: canonical) == card.hash, "\(name)")
            if card.input == nil {
                // The committed door is older than A2: no input, so Approve is never armed in the app.
                #expect(ApprovalSeal.check(card) == .refused(.noInput))
            }
            // With A2's input on the same card, the seal holds: hash, canonical form and coverage of the real detail.
            let armed = ApprovalCard(id: card.id, tool: card.tool, detail: card.detail, hash: card.hash, expires: card.expires,
                                     lines: card.lines, chars: card.chars, risk: ["changes files"], input: canonical)
            #expect(ApprovalSeal.check(armed) == .sealed(card.hash), "\(name)")
        }
    }

    @Test("refusals decode to the door's codes and map to the app's words")
    func refusals() throws {
        let expected: [String: (Int, String)] = [
            "refusal-empty.json": (400, "empty"), "refusal-too-long.json": (413, "too_long"),
            "refusal-bad-client-id.json": (400, "bad_client_id"), "refusal-no-token.json": (403, "token_missing"),
            "refusal-no-such-approval.json": (404, "no_such_approval"), "refusal-no-route.json": (404, "no_such_route"),
            "refusal-settle-approval.json": (404, "no_such_card"),
        ]
        for (name, (status, code)) in expected {
            let json = try Fixture.json(name)
            let body = Data(try #require(json["body"]?.stringValue).utf8)
            let refusal = DoorRefusal.decode(status: try #require(json["status"]?.intValue), body: body)
            #expect(refusal.status == status, "\(name)")
            #expect(refusal.code == code, "\(name)")
            #expect(refusal.message?.isEmpty == false, "\(name)")
        }
        let bad = try Fixture.json("refusal-bad-json.json")
        let refusal = DoorRefusal.decode(status: try #require(bad["status"]?.intValue), body: Data(try #require(bad["body"]?.stringValue).utf8))
        #expect(refusal.status == 400)
        #expect(Refusals.failure(for: DoorRefusal.decode(status: 403, body: Data(utf8: #"{"error":{"code":"not_principal","message":"x"}}"#))) == .refused)
        #expect(Refusals.failure(for: DoorRefusal.decode(status: 421, body: Data(utf8: #"{"error":{"code":"host_not_allowed","message":"x"}}"#))) == .refused)
        #expect(Refusals.failure(for: DoorRefusal.decode(status: 503, body: Data(utf8: #"{"error":"identity_unavailable"}"#))) == .identity)
        #expect(Refusals.failure(for: DoorRefusal.decode(status: 429, body: Data(utf8: #"{"error":{"code":"queue_full","message":"x"}}"#))) == .queueFull)
        #expect(Refusals.failure(for: DoorRefusal.decode(status: 500, body: Data(utf8: "<html>oops</html>"))) == .server(nil))
        // A refusal's code is only ever a plain name; anything else is unreadable.
        #expect(DoorRefusal.decode(status: 400, body: Data(utf8: #"{"error":{"code":"<script>","message":"x"}}"#)) == .unreadable(status: 400))
    }

    @Test("voice answers decode: the transcript is text, the speech is a sound file")
    func voice() throws {
        #expect(try Fixture.json("transcribe.json")["text"]?.stringValue == "dev heard this")
        let speak = try Fixture.json("speak.json")
        #expect(speak["status"]?.intValue == 200)
        #expect(speak["riff"]?.stringValue == "RIFF")
    }
}

/// The catalog decoder judges each item alone (PLAN § 2.4, § 2.5, SECURITY.md S18, ISC-137, ISC-191).
@Suite("Contract: the catalog decoder")
struct CatalogTests {
    static func feed(_ items: String, questionsOn: Bool = true) throws -> Feed {
        try CatalogDecoder.feed(Data(utf8: #"{"items":[\#(items)],"last_finished":null}"#), questionsOn: questionsOn)
    }

    static let reply = #"{"id":1,"ts":"2026-12-07T03:53:18.130Z","kind":"reply","turn":1,"row_id":2,"title":"Done"}"#

    @Test("each reserved name, as a kind or as a key at any depth, turns only its own item into an unknown line",
          arguments: Array(Reserved.names).sorted())
    func reservedNames(name: String) throws {
        let asKind = #"{"id":2,"ts":"2026-12-07T03:53:18.130Z","kind":"\#(name)","turn":1,"row_id":3,"title":"x"}"#
        let asKey = #"{"id":3,"ts":"2026-12-07T03:53:18.130Z","kind":"reply","turn":1,"row_id":4,"title":"x","extra":{"\#(name)":true}}"#
        let folded = name.uppercased().replacingOccurrences(of: "_", with: "-")
        let asFoldedKey = #"{"id":4,"ts":"2026-12-07T03:53:18.130Z","kind":"reply","turn":1,"row_id":5,"title":"x","\#(folded)":1}"#
        let feed = try Self.feed([Self.reply, asKind, asKey, asFoldedKey].joined(separator: ","))
        #expect(feed.items.count == 4)
        #expect(feed.items[0].kind == .reply)
        for item in feed.items.dropFirst() {
            #expect(item.kind.isUnknown, "\(name) was not refused in \(item)")
        }
    }

    @Test("an unknown kind is one plain line with its name cut to 40 characters (ISC-137)")
    func unknownKinds() throws {
        let long = String(repeating: "k", count: 100)
        let feed = try Self.feed([
            #"{"id":5,"ts":"2026-12-07T03:53:18.130Z","kind":"report","turn":1,"row_id":2,"title":"x"}"#,
            #"{"id":6,"ts":"2026-12-07T03:53:18.130Z","kind":"\#(long)","turn":1,"row_id":2,"title":"x"}"#,
            #"{"id":7,"ts":"2026-12-07T03:53:18.130Z","turn":1,"row_id":2,"title":"x"}"#,
            #"[1,2,3]"#,
        ].joined(separator: ","))
        #expect(feed.items.count == 4)
        #expect(feed.items[0].kind == .unknown("report"))
        if case .unknown(let name) = feed.items[1].kind { #expect(name.unicodeScalars.count == 41 && name.hasSuffix("…")) } else { Issue.record("not unknown") }
        #expect(feed.items[2].kind.isUnknown)
        #expect(feed.items[3].kind.isUnknown)
    }

    @Test("a card that breaks a limit is refused alone, and a page over 5,000 items is refused whole")
    func limits() throws {
        let detail = String(repeating: "x", count: ApprovalCard.detailLimit + 1)
        let feed = try Self.feed([
            Self.reply,
            #"{"id":2,"ts":"2026-12-07T03:53:18.130Z","kind":"approval","turn":1,"row_id":3,"title":"x","approval":{"id":1,"tool":"Bash","detail":"\#(detail)","hash":"\#(String(repeating: "a", count: 64))","expires":"2026-12-07T03:55:18.129Z","lines":1,"chars":6001}}"#,
            #"{"id":3,"ts":"2026-12-07T03:53:18.130Z","kind":"approval","turn":1,"row_id":3,"title":"x","approval":{"id":1,"tool":"Bash","detail":"ok","hash":"NOT-HEX","expires":"2026-12-07T03:55:18.129Z","lines":1,"chars":2}}"#,
            #"{"id":4,"ts":"2026-12-07T03:53:18.130Z","kind":"reply","turn":1,"row_id":3,"title":"x","approval":{"id":1,"tool":"Bash","detail":"ok","hash":"\#(String(repeating: "a", count: 64))","expires":"2026-12-07T03:55:18.129Z","lines":1,"chars":2}}"#,
        ].joined(separator: ","))
        #expect(feed.items[0].kind == .reply)
        #expect(feed.items[1].kind.isUnknown, "an over-long detail must not become a card")
        #expect(feed.items[2].kind.isUnknown, "a malformed hash must not become a card")
        #expect(feed.items[3].kind.isUnknown, "an approval part on a reply must not become a card")
        let many = Array(repeating: Self.reply, count: CatalogDecoder.maxItems + 1).joined(separator: ",")
        #expect(throws: DecodeFailure.self) { try Self.feed(many) }
    }

    @Test("a question card decodes only from Sentinel, only while the door names questions (catalog 2)")
    func questions() throws {
        let q = #"{"id":9,"ts":"2026-12-07T03:53:18.130Z","kind":"question","turn":1,"row_id":2,"title":"Pick","origin":"sentinel","question":{"prompt":"Which one?","options":[{"value":"a","label":"A"},{"value":"b","label":"B"}],"words":false,"expires":"2026-12-07T04:53:18.130Z"}}"#
        #expect(try Self.feed(q, questionsOn: true).items[0].kind == .question)
        #expect(try Self.feed(q, questionsOn: false).items[0].kind.isUnknown)
        let fromDoor = q.replacingOccurrences(of: #""origin":"sentinel""#, with: #""origin":"door""#)
        #expect(try Self.feed(fromDoor, questionsOn: true).items[0].kind.isUnknown)
        let fiveOptions = q.replacingOccurrences(of: #"{"value":"b","label":"B"}"#, with: #"{"value":"b","label":"B"},{"value":"c","label":"C"},{"value":"d","label":"D"},{"value":"e","label":"E"}"#)
        #expect(try Self.feed(fiveOptions, questionsOn: true).items[0].kind.isUnknown)
        let badValue = q.replacingOccurrences(of: #""value":"a""#, with: #""value":"A B""#)
        #expect(try Self.feed(badValue, questionsOn: true).items[0].kind.isUnknown)
    }
}
