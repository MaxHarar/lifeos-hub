import Foundation
import Testing
@testable import SentinelKit

/// Cards built the way the door sends them, for the Surface suites.
enum Cards {
    static let t0 = Date(timeIntervalSince1970: 1_765_060_260) // 2025-12-06 22:31:00 UTC
    static let eastern = TimeZone(identifier: "America/New_York")!
    static let us = Locale(identifier: "en_US")
    static let hash = ActionHash(hex: String(repeating: "ab", count: 32))!

    static func approval(id: Int, approvalID: Int? = nil, tool: String = "Bash", detail: String = "Run this command:\nls -la",
                         lines: Int? = nil, chars: Int? = nil, expires: Date? = nil, input: String? = nil) -> FeedItem {
        let a = ApprovalCard(id: approvalID ?? id * 100, tool: tool, detail: detail, hash: hash, expires: expires ?? t0.addingTimeInterval(600),
                             lines: lines ?? detail.split(separator: "\n", omittingEmptySubsequences: false).count,
                             chars: chars ?? detail.count, input: input)
        return FeedItem(id: id, ts: t0, kind: .approval, turn: id, rowID: id * 10, title: "Approval needed", approval: a)
    }

    static func card(_ kind: CardKind, id: Int, rowID: Int? = nil, title: String = "A card") -> FeedItem {
        FeedItem(id: id, ts: t0, kind: kind, turn: id, rowID: rowID ?? id * 10, title: title)
    }

    /// A question card as the door's JSON reads, through the catalog decoder.
    static func question(id: Int, options: [(String, String)] = [("plan_a", "Plan A"), ("plan_b", "Plan B"), ("plan_c", "Plan C")],
                         words: Bool = false, outside: [String]? = nil) -> FeedItem {
        let opts = options.map { "{\"value\":\"\($0.0)\",\"label\":\"\($0.1)\"}" }.joined(separator: ",")
        let out = outside.map { ",\"outside\":[" + $0.map { "\"\($0)\"" }.joined(separator: ",") + "]" } ?? ""
        let text = """
        {"id":\(id),"ts":"2025-12-06T22:31:00.000Z","kind":"question","turn":\(id),"row_id":\(id * 10),"title":"Which plan for tomorrow?",\
        "origin":"sentinel"\(out),"question":{"prompt":"Which plan for tomorrow?","options":[\(opts)],"words":\(words),\
        "expires":"2025-12-07T22:31:00.000Z"}}
        """
        return CatalogDecoder.item(try! JSON.parse(Data(text.utf8)), index: 0, questionsOn: true)
    }

    static func feed(_ items: [FeedItem], held: Int? = nil, last: LastFinished? = nil) -> Feed {
        Feed(items: items, lastFinished: last, held: held)
    }
}

@Suite("Surface: the feed's order and state")
struct FeedOrderTests {
    @Test("approvals first, oldest first; then the rest, Your call cards included, newest first (ISC-144)")
    func order() {
        let items = [
            Cards.card(.reply, id: 3), Cards.approval(id: 7), Cards.question(id: 9), Cards.approval(id: 2),
            Cards.card(.error, id: 5), Cards.card(.unknown("report"), id: 8),
        ]
        #expect(FeedOrder.order(items).map(\.id) == [2, 7, 9, 8, 5, 3])
    }

    @Test("an approval item without its approval fields is not drawn, as on the web")
    func bareApproval() {
        let bare = FeedItem(id: 4, ts: Cards.t0, kind: .approval, turn: 4, rowID: 40, title: "x")
        #expect(FeedOrder.order([bare, Cards.card(.reply, id: 1)]).map(\.id) == [1])
    }

    @Test("a failed read keeps the last live feed, stale, with every approval removed and its time said")
    func stale() {
        var state = FeedState.placeholder
        state.readFailed()
        #expect(state == .placeholder)
        let feed = Cards.feed([Cards.approval(id: 2), Cards.card(.reply, id: 3)])
        state.received(feed, at: Cards.t0)
        #expect(state.items.map(\.id) == [2, 3])
        #expect(state.approvalsWaiting == 1)
        state.readFailed()
        state.readFailed()
        #expect(state == .stale(feed, since: Cards.t0))
        #expect(state.items.map(\.id) == [3])
        #expect(state.approvalsWaiting == 0)
        #expect(state.staleLine(timeZone: Cards.eastern, locale: Cards.us) == "Showing what was here at 5:31\u{00A0}PM.")
        // Nothing cached: no "Showing what was here" over an empty feed (AUDIT-DESIGN D7).
        #expect(FeedState.stale(Cards.feed([Cards.approval(id: 2)]), since: Cards.t0).staleLine() == nil)
        state.received(feed, at: Cards.t0.addingTimeInterval(60))
        #expect(state.isLive)
        #expect(state.staleLine() == nil)
    }

    @Test("a new card does not move what is on screen: it is counted, and drawn when he asks (R1)")
    func newCards() {
        var m = AppModel()
        m.received([Cards.card(.reply, id: 1)], feedOnScreen: true)
        #expect(m.entries.map(\.id) == [1])
        let arrived = m.received([Cards.card(.reply, id: 1), Cards.card(.error, id: 2), Cards.approval(id: 3)], feedOnScreen: true)
        #expect(arrived.map(\.id) == [3])
        #expect(m.entries.map(\.id) == [1])
        #expect(m.newCount == 2)
        m.reveal()
        #expect(m.entries.map(\.id) == [3, 2, 1])
        #expect(m.newCount == 0)
    }

    @Test("with nothing drawn, or the feed covered by a task, new cards are drawn at once")
    func drawnAtOnce() {
        var m = AppModel()
        m.received([], feedOnScreen: true)
        m.received([Cards.card(.reply, id: 1)], feedOnScreen: true)
        #expect(m.entries.map(\.id) == [1])
        m.open(Cards.card(.reply, id: 1))
        m.received([Cards.card(.reply, id: 1), Cards.card(.alert, id: 4)], feedOnScreen: false)
        m.back()
        #expect(m.entries.map(\.id) == [4, 1])
    }

    @Test("a card that leaves becomes a closed line in its place, until he leaves the feed")
    func closedLines() {
        var m = AppModel()
        m.received([Cards.approval(id: 2), Cards.approval(id: 5), Cards.card(.reply, id: 9)], feedOnScreen: true)
        m.close(2, .denied(Cards.t0))
        m.received([Cards.approval(id: 5), Cards.card(.reply, id: 9)], feedOnScreen: true)
        m.received([Cards.card(.reply, id: 9)], feedOnScreen: true)
        #expect(m.entries.map(\.id) == [2, 5, 9])
        guard case .closed(let c2) = m.entries[0], case .closed(let c5) = m.entries[1] else {
            Issue.record("expected closed lines")
            return
        }
        #expect(c2.closing.words(timeZone: Cards.eastern, locale: Cards.us) == "Denied 5:31\u{00A0}PM")
        #expect(c5.closing == .cleared)
        #expect(AppModel.Closing.approved(Cards.t0).words(timeZone: Cards.eastern, locale: Cards.us) == "Approved 5:31\u{00A0}PM")
        #expect(AppModel.Closing.expired(Cards.t0).words(timeZone: Cards.eastern, locale: Cards.us) == "Expired 5:31\u{00A0}PM, not done")
        // Settled on another device: the device is named, by the name a person would use (AUDIT-DESIGN D8).
        #expect(AppModel.Closing.denied(Cards.t0, on: "iphone-fx01").words(timeZone: Cards.eastern, locale: Cards.us) == "Denied on your iPhone, 5:31\u{00A0}PM")
        #expect(AppModel.Closing.approved(Cards.t0, on: "browser-sh07").words(timeZone: Cards.eastern, locale: Cards.us) == "Approved in your browser, 5:31\u{00A0}PM")
        #expect(AppModel.Closing.denied(Cards.t0, on: "x-unknown").words(timeZone: Cards.eastern, locale: Cards.us) == "Denied on another device, 5:31\u{00A0}PM")
        #expect(AppModel.Closing.cleared.words() == "No longer waiting")
        #expect(AppModel.Closing.chosen("Plan B").words() == "Chosen: Plan B")
        #expect(AppModel.Closing.answered.words() == "Answered in your words")
        m.open(Cards.card(.reply, id: 9))
        m.back()
        #expect(m.entries.map(\.id) == [9])
    }

    @Test("dismiss closes at once; Undo puts the card back in its place")
    func dismissUndo() {
        var m = AppModel()
        m.received([Cards.card(.reply, id: 1), Cards.card(.alert, id: 2)], feedOnScreen: true)
        m.close(1, .dismissed)
        #expect(m.entries.map(\.id) == [2])
        #expect(m.openCount == 1)
        m.undoDismiss(1)
        #expect(m.entries == [.card(Cards.card(.alert, id: 2)), .card(Cards.card(.reply, id: 1))])
        // A dismiss in its Undo window survives a trip into a task; once the door settles it, it is gone.
        m.close(1, .dismissed)
        m.open(Cards.card(.alert, id: 2))
        m.back()
        #expect(m.entries.map(\.id) == [2])
        m.received([Cards.card(.alert, id: 2)], feedOnScreen: true)
        #expect(m.closed[1] == nil)
        m.undoDismiss(1)
        #expect(m.entries.map(\.id) == [2])
    }

    @Test("each kind opens its own task; an unknown kind opens nothing")
    func tasks() {
        #expect(AppModel.task(for: Cards.approval(id: 1)) == .approval(card: 1))
        #expect(AppModel.task(for: Cards.question(id: 2)) == .question(card: 2))
        for kind in [CardKind.reply, .interrupted, .error, .brief, .alert] {
            #expect(AppModel.task(for: Cards.card(kind, id: 3, rowID: 33)) == .conversation(anchor: 33))
        }
        var m = AppModel()
        m.open(Cards.card(.unknown("report"), id: 4))
        #expect(m.surface == .feed)
    }

    @Test("an approval task settled on another device says so until he moves on (R11)")
    func settledElsewhere() {
        var m = AppModel()
        m.received([Cards.approval(id: 2)], feedOnScreen: true)
        m.open(Cards.approval(id: 2))
        m.received([], feedOnScreen: false)
        #expect(m.surface == .task(.approval(card: 2)))
        #expect(m.settledNote == AppModel.settledElsewhere)
        m.back()
        #expect(m.settledNote == nil)


        // Its outcome, learned from the thread while the task is still open, replaces the general words once.
        var learned = AppModel()
        learned.received([Cards.approval(id: 4)], feedOnScreen: true)
        learned.open(Cards.approval(id: 4))
        learned.received([], feedOnScreen: false)
        learned.learned(4, .approved(Cards.t0), note: "You approved this in your browser.")
        #expect(learned.settledNote == "You approved this in your browser.")
        #expect(learned.closed[4]?.closing == .approved(Cards.t0))
        learned.learned(4, .denied(Cards.t0), note: "x")
        #expect(learned.closed[4]?.closing == .approved(Cards.t0))

        var mine = AppModel()
        mine.received([Cards.approval(id: 2)], feedOnScreen: true)
        mine.open(Cards.approval(id: 2))
        mine.close(2, .denied(Cards.t0))
        mine.received([], feedOnScreen: false)
        #expect(mine.settledNote == nil)
    }

    @Test("a focus that met the rule opens its card or row; a card that is gone moves nothing")
    func follow() {
        var m = AppModel()
        m.received([Cards.question(id: 6), Cards.card(.reply, id: 7, rowID: 70)], feedOnScreen: true)
        let openedCard = m.follow(Focus(target: .card, id: 6))
        #expect(openedCard)
        #expect(m.surface == .task(.question(card: 6)))
        m.back()
        let openedRow = m.follow(Focus(target: .row, id: 123))
        #expect(openedRow)
        #expect(m.surface == .task(.conversation(anchor: 123)))
        m.back()
        let openedGone = m.follow(Focus(target: .card, id: 99))
        #expect(!openedGone)
        #expect(m.surface == .feed)
    }

    @Test("the board opens and folds only by his tap, and a session end forgets everything")
    func boardAndReset() {
        var m = AppModel()
        #expect(!m.boardOpen)
        m.toggleBoard()
        #expect(m.boardOpen)
        m.received([Cards.card(.reply, id: 1)], feedOnScreen: true)
        #expect(m.boardOpen)
        m.reset()
        #expect(m == AppModel())
        #expect(m.entries.isEmpty)
    }
}
