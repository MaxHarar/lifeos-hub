import Foundation
import Testing
@testable import SentinelKit

@Suite("Surface: kinds this build does not know (ISC-137)")
struct UnknownKindTests {
    @Test("an unknown kind decodes to its own line: its name kept, nothing that acts, nothing it opens")
    func unknownKind() throws {
        let text = """
        {"items":[{"id":4,"ts":"2025-12-06T22:31:00.000Z","kind":"report","turn":4,"row_id":40,"title":"A report",\
        "actions":[{"label":"Approve","url":"https://example.com"}]},
        {"id":5,"ts":"2025-12-06T22:31:00.000Z","kind":"reply","turn":5,"row_id":50,"title":"Hello"}],"last_finished":null}
        """
        let feed = try CatalogDecoder.feed(Data(text.utf8), questionsOn: false)
        #expect(feed.items.count == 2)
        let unknown = try #require(feed.items.first { $0.kind.isUnknown })
        #expect(unknown.kind == .unknown("report"))
        #expect(unknown.approval == nil && unknown.question == nil)
        #expect(AppModel.task(for: unknown) == nil)
        let look = CardLook.of(unknown.kind)
        #expect(look.label == nil && look.glyph == nil && !look.dismissable)
        #expect(CardLook.unknownWords == "This version of the app can't show this item.")
    }

    @Test("a question from a door whose questions are off is an unknown kind, never a card that acts")
    func questionWhileOff() {
        let item = Cards.question(id: 3)
        #expect(item.kind == .question)
        let off = CatalogDecoder.item(try! JSON.parse(Data("""
        {"id":3,"ts":"2025-12-06T22:31:00.000Z","kind":"question","turn":3,"row_id":30,"title":"Which?","question":\
        {"prompt":"Which?","options":[{"value":"a","label":"A"},{"value":"b","label":"B"}],"words":false,"expires":"2025-12-07T22:31:00.000Z"}}
        """.utf8)), index: 0, questionsOn: false)
        #expect(off.kind.isUnknown)
        #expect(QuestionCardModel(item: off) == nil)
    }

    @Test("every kind the door sends today has its compiled look; approvals cannot be dismissed")
    func looks() {
        #expect(CardLook.of(.error).label == "Failed")
        #expect(CardLook.of(.error).tone == .fail)
        #expect(CardLook.of(.interrupted).glyph == "pause.circle")
        #expect(CardLook.of(.alert).label == "Alert")
        #expect(CardLook.of(.brief).label == "Today")
        #expect(CardLook.of(.reply).label == nil)
        #expect(CardLook.of(.approval).label == "Approval needed")
        #expect(!CardLook.of(.approval).dismissable)
        #expect(CardLook.of(.question).label == "Your call" && CardLook.of(.question).labelInWait)
    }
}
