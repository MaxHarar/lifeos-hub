import Foundation
import Testing
@testable import SentinelKit

/// Security review R2, finding 5: door titles, rows, labels, prompts and alert words reached `Text(verbatim:)` raw, so a
/// right-to-left override or an isolate in model or web text could make a title read as something it does not say.
/// The decoders now make every such character a visible `<U+XXXX>` token once, for every field the app draws as words.
/// Each test below decodes a door answer carrying hostile characters and fails on the decoders as they were.
@Suite("Contract: door words are drawn with hidden characters made visible (security review R2, finding 5)")
struct DoorProseTests {
    /// A right-to-left override, a left-to-right isolate, a bell and a tag character, around ordinary words.
    static let hostile = "pay\u{202E}evil\u{2066}x\u{0007}y\u{E0041}z"
    static let shown = "pay<U+202E>evil<U+2066>x<U+0007>y<U+E0041>z"

    static func clean(_ s: String) -> Bool {
        !s.unicodeScalars.contains { VisibleText.isHidden($0.value, in: VisibleText.proseRanges) }
    }

    static func json(_ object: Any) throws -> JSONValue {
        try JSON.parse(JSONSerialization.data(withJSONObject: object))
    }

    static func fixture(_ name: String) throws -> [String: Any] {
        try #require(JSONSerialization.jsonObject(with: Fixture.data(name)) as? [String: Any])
    }

    @Test("the hostile sample is what the prose rule turns into tokens")
    func sample() {
        #expect(VisibleText.prose(Self.hostile) == Self.shown)
        #expect(Self.clean(Self.shown))
    }

    @Test("an approval card: its title and risk labels become tokens; the exact action is left byte for byte")
    func approvalCard() throws {
        var root = try Self.fixture("feed-approval.json")
        var items = try #require(root["items"] as? [[String: Any]])
        var approval = try #require(items[0]["approval"] as? [String: Any])
        let detail = try #require(approval["detail"] as? String)
        approval["risk"] = [Self.hostile]
        items[0]["approval"] = approval
        items[0]["title"] = Self.hostile
        root["items"] = items
        let item = try FeedItem(json: Self.json(items[0]), questionsOn: true)
        #expect(item.title == Self.shown)
        #expect(item.approval?.risk == [Self.shown])
        // The exact action is the door's own visible() text and is hashed and signed: never rewritten here.
        #expect(item.approval?.detail == detail)
    }

    @Test("a question card: the prompt and each option's label become tokens; values are untouched")
    func questionCard() throws {
        let item = try FeedItem(json: Self.json([
            "id": 7, "ts": "2026-12-06T22:08:00.123Z", "kind": "question", "turn": 3, "row_id": 9,
            "title": Self.hostile, "origin": "sentinel", "outside": [Self.hostile],
            "question": [
                "prompt": Self.hostile, "words": false, "expires": "2026-12-06T23:08:00.000Z",
                "options": [["value": "plan_a", "label": Self.hostile], ["value": "plan_b", "label": "Plan B"]],
            ],
        ]), questionsOn: true)
        let q = try #require(item.question)
        #expect(item.title == Self.shown)
        #expect(item.outside == [Self.shown])
        #expect(q.prompt == Self.shown)
        #expect(q.options.map(\.label) == [Self.shown, "Plan B"])
        #expect(q.options.map(\.value) == ["plan_a", "plan_b"])
    }

    @Test("a card of a kind the app does not draw: its kind name, shown as one plain line, becomes tokens")
    func unknownKind() throws {
        let item = try FeedItem(json: Self.json([
            "id": 8, "ts": "2026-12-06T22:08:00.123Z", "kind": "brief\u{202E}x", "turn": 0, "row_id": 0, "title": "t",
        ]), questionsOn: true)
        #expect(item.kind == .unknown("brief<U+202E>x"))
    }

    @Test("Last finished, a thread row, the hub's status and three stream events: each becomes tokens")
    func rowsStatusAndStream() throws {
        let last = try LastFinished(json: Self.json(["row_id": 4, "ts": "2026-12-06T22:08:00.123Z", "title": Self.hostile]))
        #expect(last.title == Self.shown)

        let row = try Row(json: Self.json([
            "id": 5, "ts": "2026-12-06T22:08:00.123Z", "role": "system", "device": "vigil", "turn": 0,
            "text": "Alert from vigil (high): " + Self.hostile,
        ]))
        #expect(row.text == "Alert from vigil (high): " + Self.shown)

        var health = try Self.fixture("health.json")
        health["status"] = "ok\u{202E}"
        #expect(try Health(json: Self.json(health)).status == "ok<U+202E>")

        func event(_ object: [String: Any]) throws -> StreamEvent {
            StreamEvent.decode(line: try JSONSerialization.data(withJSONObject: object))
        }
        #expect(try event(["type": "delta", "text": Self.hostile]) == .delta(Self.shown))
        guard case .activity(let tool) = try event(["type": "activity", "tool": "Bash\u{202E}"]) else {
            Issue.record("activity did not decode")
            return
        }
        #expect(tool == "Bash<U+202E>")
        guard case .failed(_, let message, _, _, _, _) = try event(["type": "error", "code": "x", "message": Self.hostile]) else {
            Issue.record("error did not decode")
            return
        }
        #expect(message == Self.shown)
    }

    @Test("a row its tokens would grow past what the app holds is refused, as an oversize row is")
    func expansionIsBounded() throws {
        let text = String(repeating: "a", count: Row.maxText - 4) + "\u{202E}\u{202E}"
        #expect(throws: DecodeFailure.self) {
            try Row(json: Self.json([
                "id": 6, "ts": "2026-12-06T22:08:00.123Z", "role": "assistant", "device": "hub", "turn": 1, "text": text,
            ]))
        }
        // Ordinary rows at the limit still decode.
        let plain = String(repeating: "a", count: Row.maxText)
        let row = try Row(json: Self.json([
            "id": 6, "ts": "2026-12-06T22:08:00.123Z", "role": "assistant", "device": "hub", "turn": 1, "text": plain,
        ]))
        #expect(row.text.unicodeScalars.count == Row.maxText)
    }
}
