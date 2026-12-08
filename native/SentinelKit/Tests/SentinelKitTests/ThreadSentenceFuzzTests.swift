import Foundation
import Testing
@testable import SentinelKit

/// The sentence reader reads door text, so hostile text must never crash it or make it claim a form the door could
/// not have written (security review R3; SECURITY.md S16, threats T5 and T16). 10,000 rows built from pieces of the
/// door's own sentences and hostile characters, seeded so a failure replays.
@Suite("Surface: the sentence reader survives hostile rows (security review R3)")
struct ThreadSentenceFuzzTests {
    static let pieces = [
        "Max chose option \"", "\" on your question ", "\" on Sentinel's question. Sentinel's offer read: \"",
        "Sentinel asked: ", "\nOptions offered: ", "Alert from ", "vigil", "backup-check", " (", "): ", "(high): ",
        "(critical): ", "(nope): ", "high", "\n\n", "\n", "\r\n", ".", "\"", "plan_c", "PLAN", "12", "0", " ",
        "If that was not you, tell Sentinel from the terminal.", "\u{0301}", "\u{202E}", "\u{0000}", "\u{FEFF}",
        "\u{200B}", "👩‍👩‍👧", "é", "<U+202E>", String(repeating: "a", count: 41), String(repeating: "x", count: 25),
    ]
    static let devices = ["hub", "vigil", "VIGIL", "iphone-ab12", "mac-zz99", ""]
    static let roles: [Row.Role] = [.system, .user, .assistant]
    static let statuses: [RowStatus?] = [nil, nil, nil, .approval, .error, .other("weird"), .approved]

    static func soup<G: RandomNumberGenerator>(_ g: inout G, upTo n: Int = 12) -> String {
        (0..<Int.random(in: 0...n, using: &g)).map { _ in pieces.randomElement(using: &g)! }.joined()
    }

    static let sources = ["vigil", "backup-check", "a", String(repeating: "a", count: 41), "Vigil", "vi gil", "", "x\u{0301}"]
    static let severityWords = ThreadSentence.severities + ["nope", "HIGH", ""]
    static let values = ["plan_c", "a", String(repeating: "x", count: 25), "", "Plan", "plan c", "p\u{0301}"]
    static let ids = ["12", "0", "", "1a", "\u{0663}"]

    enum Form: CaseIterable { case alert, record, choice, question, notice, soup }

    /// One of the door's forms with hostile fields, sometimes cut or with a piece pushed in at a random place.
    static func text<G: RandomNumberGenerator>(_ form: Form, _ g: inout G) -> String {
        var text: String
        switch form {
        case .alert:
            text = "Alert from \(sources.randomElement(using: &g)!) (\(severityWords.randomElement(using: &g)!)): \(soup(&g, upTo: 4))"
            if Bool.random(using: &g) { text += "\n\n" + soup(&g, upTo: 4) }
        case .record:
            text = "Max chose option \"\(values.randomElement(using: &g)!)\" on Sentinel's question. Sentinel's offer read: \"\(soup(&g, upTo: 4))\""
        case .choice:
            text = "Max chose option \"\(values.randomElement(using: &g)!)\" on your question \(ids.randomElement(using: &g)!)."
        case .question:
            text = "Sentinel asked: \(soup(&g, upTo: 5))\nOptions offered: \(soup(&g, upTo: 3))"
        case .notice:
            text = soup(&g, upTo: 3) + ThreadSentence.noticeEnding
        case .soup:
            text = soup(&g)
        }
        guard !text.isEmpty, Int.random(in: 0..<3, using: &g) == 0 else { return text }
        var chars = Array(text)
        let at = Int.random(in: 0...chars.count, using: &g)
        if Bool.random(using: &g) {
            chars.insert(contentsOf: Array(pieces.randomElement(using: &g)!), at: at)
        } else {
            chars.removeSubrange(at..<min(chars.count, at + Int.random(in: 1...6, using: &g)))
        }
        return String(chars)
    }

    @Test("10,000 hostile rows: no crash, and every form read back is one the door could have written")
    func hostileRows() {
        var g = SplitMix64(seed: 0x5E47_1E1)
        var batch: [Row] = []
        var kinds: [String: Int] = [:]
        for id in 1...10_000 {
            let form = Form.allCases.randomElement(using: &g)!
            // Most rows carry the role and device the door writes that form with; the rest are anyone's.
            let fitting = Int.random(in: 0..<10, using: &g) < 7
            let device: String
            switch form {
            case .alert: device = fitting ? "vigil" : Self.devices.randomElement(using: &g)!
            case .question, .notice: device = fitting ? "hub" : Self.devices.randomElement(using: &g)!
            case .record, .choice, .soup: device = Self.devices.randomElement(using: &g)!
            }
            let role: Row.Role = form == .choice ? (fitting ? .user : .system) : (fitting ? .system : Self.roles.randomElement(using: &g)!)
            let row = Row(id: id, ts: ThreadSentenceTests.t, role: role, device: device,
                          turn: Int.random(in: 1...4, using: &g), text: Self.text(form, &g),
                          status: fitting ? nil : Self.statuses.randomElement(using: &g)!)
            let read = ThreadSentence.read(row)
            if row.role != .system { #expect(read == nil) }
            switch read {
            case .alert(let source, let severity, let title, _)?:
                kinds["alert", default: 0] += 1
                #expect(row.device.lowercased() == RowStyle.alertDevice)
                #expect(ThreadSentence.isSource(Substring(source)) && ThreadSentence.severities.contains(severity))
                #expect(!title.isEmpty && !title.contains(where: \.isNewline))
            case .choiceRecord(let value, let label)?:
                kinds["record", default: 0] += 1
                #expect(ThreadSentence.isOptionValue(Substring(value)))
                #expect((1...40).contains(label.unicodeScalars.count) && !label.contains(where: \.isNewline))
            case .question(let prompt)?:
                kinds["question", default: 0] += 1
                #expect(row.device == "hub" && !prompt.isEmpty)
            case .notice?:
                kinds["notice", default: 0] += 1
                #expect(row.device == "hub")
            case .unknown?:
                kinds["unknown", default: 0] += 1
            case nil:
                kinds["none", default: 0] += 1
            }
            _ = EventWords.of(row)
            batch.append(row)
            if batch.count == 25 {
                let users = Set(batch.filter { $0.role == .user }.map(\.id))
                for (rowID, label) in ThreadSentence.choiceLabels(batch) {
                    #expect(users.contains(rowID))
                    #expect((1...40).contains(label.unicodeScalars.count))
                }
                batch.removeAll(keepingCapacity: true)
            }
        }
        // The pieces reach every form, so the invariants above were really exercised.
        for kind in ["alert", "record", "question", "notice", "unknown", "none"] {
            #expect(kinds[kind, default: 0] > 0, "no \(kind) rows in the run: \(kinds)")
        }
    }
}
