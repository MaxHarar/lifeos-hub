import Foundation
import Testing
@testable import SentinelKit

@Suite("Surface: the door's sentences drawn as typed lines (AUDIT-DESIGN D6, ISC-217)")
struct ThreadSentenceTests {
    static let fixture = Result { try Fixture.json("thread-sentences.json") }
    static let t = Date(timeIntervalSince1970: 1_796_000_000)

    static func row(_ id: Int, _ role: Row.Role, _ device: String, turn: Int, _ text: String, status: RowStatus? = nil) -> Row {
        Row(id: id, ts: t, role: role, device: device, turn: turn, text: text, status: status)
    }

    @Test("every sentence the door writes is read back exactly (fixture from the door's own functions)")
    func doorFixture() throws {
        let cases = try #require(Self.fixture.get()["cases"]?.arrayValue)
        #expect(cases.count == 33)
        for c in cases {
            let kind = try #require(c["kind"]?.stringValue), text = try #require(c["text"]?.stringValue)
            switch kind {
            case "question":
                #expect(ThreadSentence.read(Self.row(1, .system, "hub", turn: 1, text)) == .question(prompt: try #require(c["prompt"]?.stringValue)), "\(text)")
            case "choice":
                #expect(ThreadSentence.choiceValue(text) == c["value"]?.stringValue, "\(text)")
            case "record":
                let read = ThreadSentence.read(Self.row(2, .system, "iphone-fx01", turn: 1, text))
                #expect(read == .choiceRecord(value: try #require(c["value"]?.stringValue), label: try #require(c["label"]?.stringValue)), "\(text)")
            case "alert":
                let more: String? = c["more"].flatMap { if case .null = $0 { return nil } else { return $0.stringValue } }
                let read = ThreadSentence.read(Self.row(3, .system, "vigil", turn: 0, text))
                #expect(read == .alert(source: try #require(c["source"]?.stringValue), severity: try #require(c["severity"]?.stringValue),
                                       title: try #require(c["title"]?.stringValue), text: more), "\(text)")
            default:
                Issue.record("unknown kind \(kind)")
            }
        }
    }

    @Test("his choice shows the label only when the door's record of it follows in the same turn and device")
    func choiceJoin() {
        let rows = [
            Self.row(10, .user, "iphone-fx01", turn: 4, "Max chose option \"plan_c\" on your question 1."),
            Self.row(11, .system, "iphone-fx01", turn: 4, "Max chose option \"plan_c\" on Sentinel's question. Sentinel's offer read: \"Plan C\""),
            // Typed in the door's words, with no record: drawn as he typed it.
            Self.row(12, .user, "iphone-fx01", turn: 5, "Max chose option \"plan_a\" on your question 1."),
            // A record from another device, or naming another option, does not label his row.
            Self.row(13, .user, "ipad-ab12", turn: 6, "Max chose option \"x\" on your question 2."),
            Self.row(14, .system, "iphone-fx01", turn: 6, "Max chose option \"x\" on Sentinel's question. Sentinel's offer read: \"X\""),
            Self.row(15, .user, "ipad-ab12", turn: 7, "Max chose option \"y\" on your question 2."),
            Self.row(16, .system, "ipad-ab12", turn: 7, "Max chose option \"z\" on Sentinel's question. Sentinel's offer read: \"Z\""),
        ]
        #expect(ThreadSentence.choiceLabels(rows) == [10: "Plan C"])
        #expect(ThreadSentence.choiceLabels([]) == [:])
    }

    @Test("near misses of the door's forms are not read as them, and never crash")
    func nearMisses() {
        #expect(ThreadSentence.choiceValue("Max chose option \" on your question 1.") == nil)
        #expect(ThreadSentence.choiceValue("Max chose option \"Plan_C\" on your question 1.") == nil)
        #expect(ThreadSentence.choiceValue("Max chose option \"a\" on your question .") == nil)
        #expect(ThreadSentence.choiceValue("Max chose option \"a\" on your question 1") == nil)
        #expect(ThreadSentence.choiceValue("Max chose option \"\(String(repeating: "a", count: 25))\" on your question 1.") == nil)
        #expect(ThreadSentence.choiceRecord("Max chose option \"a\" on Sentinel's question. Sentinel's offer read: \"") == nil)
        #expect(ThreadSentence.choiceRecord("Max chose option \"a\" on Sentinel's question. Sentinel's offer read: \"  \"") == nil)
        #expect(ThreadSentence.choiceRecord("Max chose option \"a\" on Sentinel's question. Sentinel's offer read: \"two\nlines\"") == nil)
        #expect(ThreadSentence.choiceRecord("Max chose option \"a\" on Sentinel's question. Sentinel's offer read: \"\(String(repeating: "x", count: 41))\"") == nil)
        #expect(ThreadSentence.questionPrompt("Sentinel asked: \nOptions offered: \"A\" (a)") == nil)
        #expect(ThreadSentence.questionPrompt("Sentinel asked: no options line") == nil)
        #expect(ThreadSentence.questionPrompt("Sentinel asked:\nOptions offered: ") == nil)
        #expect(ThreadSentence.alert("Alert from vigil (urgent): Backup failed") == nil)
        #expect(ThreadSentence.alert("Alert from Vigil (high): Backup failed") == nil)
        #expect(ThreadSentence.alert("Alert from vigil (high): ") == nil)
        #expect(ThreadSentence.alert("Alert from vigil") == nil)
        // A title that carries a severity tag of its own is still the title.
        let tagged = ThreadSentence.alert("Alert from vigil (high): Disk (critical): full")
        #expect(tagged?.severity == "high" && tagged?.title == "Disk (critical): full" && tagged?.source == "vigil")
    }

    @Test("each row kind draws in plain words, and the door's words for the model are never the default")
    func eventWords() {
        func words(_ row: Row) -> EventWords { EventWords.of(row) }
        #expect(words(Self.row(1, .system, "hub", turn: 1, "Sentinel asked: Which plan?\nOptions offered: \"Plan A\" (plan_a)"))
            == EventWords(words: "Sentinel asked: Which plan?", detail: nil))
        #expect(words(Self.row(2, .system, "iphone-fx01", turn: 1, "Max chose option \"plan_c\" on Sentinel's question. Sentinel's offer read: \"Plan C\""))
            == EventWords(words: "You chose Plan C", detail: nil))
        let notice = "A passkey for approvals was added from mac-studio. It is the only one. If that was not you, tell Sentinel from the terminal."
        #expect(words(Self.row(3, .system, "hub", turn: 0, notice)) == EventWords(words: notice, detail: nil))
        #expect(words(Self.row(4, .system, "hub", turn: 0, "Something new the door says.")) == EventWords(words: "From the hub", detail: "Something new the door says."))
        #expect(words(Self.row(5, .system, "hub", turn: 2, "rm -rf /tmp/x", status: .approval)).detail == "rm -rf /tmp/x")
        #expect(words(Self.row(6, .system, "hub", turn: 2, "x", status: .other("future"))) == EventWords(words: "From the hub", detail: "x"))
        #expect(words(Self.row(7, .system, "hub", turn: 2, "The hub could not reach Claude.", status: .error)).words == "The hub could not reach Claude.")
        for status in [RowStatus.approved, .denied, .expired, .stopped] {
            #expect(words(Self.row(8, .system, "iphone-fx01", turn: 2, "said", status: status)).detail == nil)
        }
        // None of the door's words for the model survives into what is drawn by default.
        let drawn = [
            words(Self.row(1, .system, "hub", turn: 1, "Sentinel asked: Which plan?\nOptions offered: \"Plan C\" (plan_c)")).words,
            words(Self.row(2, .system, "iphone-fx01", turn: 1, "Max chose option \"plan_c\" on Sentinel's question. Sentinel's offer read: \"Plan C\"")).words,
        ]
        for line in drawn { #expect(!line.contains("plan_c") && !line.contains("Max chose") && !line.contains("Options offered")) }
    }

    @Test("an alert from the monitoring is read as an alert; one in no known form is not shown in its words")
    func alerts() {
        #expect(ThreadSentence.read(Self.row(1, .system, "vigil", turn: 0, "Alert from vigil (high): Backup failed"))
            == .alert(source: "vigil", severity: "high", title: "Backup failed", text: nil))
        #expect(ThreadSentence.read(Self.row(2, .system, "VIGIL", turn: 0, "Old form of an alert")) == .unknown)
        #expect(ThreadSentence.read(Self.row(3, .assistant, "hub", turn: 1, "Alert from vigil (high): x")) == nil)
        #expect(ThreadSentence.read(Self.row(4, .user, "iphone-fx01", turn: 1, "Max chose option \"a\" on Sentinel's question. Sentinel's offer read: \"A\"")) == nil)
    }
}
