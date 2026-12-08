import Foundation

/// The surface while the session is open (PLAN § 4.2): the feed, the glance board, and the task he opened.
///
/// Only his tap or his words move the surface (research THESIS.md R12). A card that arrives while he looks at the
/// feed is counted ("2 new") and drawn only when he asks, or when nothing is on screen it could push; a card that
/// leaves becomes a one-line closed state in its place until he leaves the feed. Pure value type: every rule here is
/// a unit test.
public struct AppModel: Sendable, Equatable {
    public enum Task: Sendable, Equatable, Hashable {
        /// The conversation, brought to a thread row when one is named.
        case conversation(anchor: Int?)
        /// The approval task, for a feed item id.
        case approval(card: Int)
        /// A question's task: its prompt, its options and a reply box.
        case question(card: Int)
    }

    public enum Surface: Sendable, Equatable {
        case feed
        case task(Task)
    }

    /// How a card left, as far as this device knows.
    public enum Closing: Sendable, Equatable {
        /// `on`: the device that settled it, when it was not this one (learned from the thread row, R11).
        case approved(Date, on: String? = nil)
        case denied(Date, on: String? = nil)
        case expired(Date)
        case chosen(String)
        /// A question answered in his own words (Reply in Words).
        case answered
        case dismissed
        case cleared

        /// The closed line's words (DESIGN § 9): "Denied 2:00 AM", or "Denied on your iPhone, 2:00 AM" when another
        /// device settled it. "No longer waiting" only for a card that left with no outcome (AUDIT-DESIGN D8).
        public func words(timeZone: TimeZone = .current, locale: Locale = .current) -> String {
            func settled(_ verb: String, _ t: Date, _ device: String?) -> String {
                let time = ClockText.time(t, timeZone: timeZone, locale: locale)
                return device.map { "\(verb) \(DeviceName.on($0)), \(time)" } ?? "\(verb) \(time)"
            }
            switch self {
            case .approved(let t, let device): return settled("Approved", t, device)
            case .denied(let t, let device): return settled("Denied", t, device)
            case .expired(let t): return "Expired \(ClockText.time(t, timeZone: timeZone, locale: locale)), not done"
            case .chosen(let label): return QuestionCardModel.chosen(label)
            case .answered: return "Answered in your words"
            case .dismissed: return "Dismissed"
            case .cleared: return "No longer waiting"
            }
        }
    }

    public struct Closed: Sendable, Equatable {
        public let item: FeedItem
        public var closing: Closing
    }

    /// One entry of the feed as drawn.
    public enum Entry: Sendable, Equatable, Identifiable {
        case card(FeedItem)
        case closed(Closed)

        public var id: Int {
            switch self {
            case .card(let i): return i.id
            case .closed(let c): return c.item.id
            }
        }
    }

    public private(set) var surface: Surface = .feed
    /// The iPhone's board, folded into one line while something needs him; opened only by his tap.
    public private(set) var boardOpen = false
    /// "Settled on your iPhone" while the approval task he has open was settled elsewhere (R11).
    public private(set) var settledNote: String?
    public private(set) var closed: [Int: Closed] = [:]
    private var shown: Set<Int> = []
    private var items: [Int: FeedItem] = [:]
    private var primed = false

    public init() {}

    // MARK: The feed

    /// A live feed answered. `feedOnScreen` is false while a task covers the feed (iPhone), so nothing there can
    /// move under his finger and every card is drawn at once. Returns the approvals that arrived with this read.
    @discardableResult
    public mutating func received(_ fresh: [FeedItem], feedOnScreen: Bool) -> [FeedItem] {
        let ids = Set(fresh.map(\.id))
        let arrived = primed ? fresh.filter { items[$0.id] == nil && $0.kind == .approval && $0.approval != nil } : []
        // What was drawn and has left the feed stays as a closed line.
        for (id, item) in items where !ids.contains(id) && shown.contains(id) && closed[id] == nil {
            closed[id] = Closed(item: item, closing: .cleared)
        }
        // A dismissed card the door has now settled is gone for good; its Undo has passed.
        for (id, c) in closed where c.closing == .dismissed && !ids.contains(id) { closed[id] = nil }
        items = Dictionary(fresh.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
        shown.formIntersection(ids.union(closed.keys))
        let liveOnScreen = shown.contains { ids.contains($0) && closed[$0] == nil }
        if !primed || !feedOnScreen || !liveOnScreen { shown.formUnion(ids) }
        primed = true
        if case .task(.approval(let card)) = surface, !ids.contains(card), settledNote == nil, closedHere(card) == false {
            settledNote = Self.settledElsewhere
        }
        return arrived
    }

    /// Cards in the feed he has not been shown yet: "2 new".
    public var newCount: Int { items.keys.filter { !shown.contains($0) }.count }

    /// His tap on "2 new": everything in the feed is drawn.
    public mutating func reveal() {
        shown.formUnion(items.keys)
    }

    /// The feed as drawn: the cards he has been shown and the closed lines, in the feed's order, so a closed line
    /// keeps its place. A dismissed card is not drawn: it left by his hand, and its Undo is offered apart.
    public var entries: [Entry] {
        let live = items.values.filter { shown.contains($0.id) && closed[$0.id] == nil }
        let lines = closed.values.filter { $0.closing != .dismissed }.map(\.item)
        return FeedOrder.order(live + lines).map { item in
            closed[item.id].map(Entry.closed) ?? .card(item)
        }
    }

    /// Live cards in the feed, drawn or not: what "Feed 1" counts.
    public var openCount: Int { items.keys.filter { closed[$0] == nil }.count }

    public func item(_ id: Int) -> FeedItem? { items[id] }

    /// The feed item that carries this approval id (the stream names approvals by `approval.id`).
    public func item(approvalID: Int) -> FeedItem? {
        items.values.first { $0.approval?.id == approvalID } ?? closed.values.first { $0.item.approval?.id == approvalID }?.item
    }

    /// A card closed on this device, or its outcome learned: it becomes (or stays) a closed line.
    public mutating func close(_ id: Int, _ closing: Closing) {
        if var c = closed[id] {
            c.closing = closing
            closed[id] = c
        } else if let item = items[id] {
            closed[id] = Closed(item: item, closing: closing)
        }
        if case .task(.approval(let card)) = surface, card == id {
            settledNote = nil
        }
    }

    /// What an approval that left the feed came to, learned from its thread row (R11). Only a card that left without
    /// this device closing it is changed; its closed line and, while its task is open, the note say what happened.
    public mutating func learned(_ id: Int, _ closing: Closing, note: String) {
        guard closed[id]?.closing == .cleared else { return }
        closed[id]?.closing = closing
        if case .task(.approval(let card)) = surface, card == id { settledNote = note }
    }

    /// Undo of a dismiss within its 4 seconds: the card is drawn again in its place.
    public mutating func undoDismiss(_ id: Int) {
        guard closed[id]?.closing == .dismissed else { return }
        closed[id] = nil
    }

    private func closedHere(_ id: Int) -> Bool {
        guard let c = closed[id]?.closing else { return false }
        switch c {
        case .cleared: return false
        default: return true
        }
    }

    // MARK: Moving the surface (his tap only)

    /// Tapping a card: the task its kind opens (PLAN § 2.2). An unknown kind opens nothing.
    public mutating func open(_ item: FeedItem) {
        guard let task = Self.task(for: item) else { return }
        go(to: task)
    }

    public static func task(for item: FeedItem) -> Task? {
        switch item.kind {
        case .approval: return item.approval == nil ? nil : .approval(card: item.id)
        case .question: return item.question == nil ? nil : .question(card: item.id)
        case .reply, .interrupted, .error, .brief, .alert: return .conversation(anchor: item.rowID)
        case .unknown: return nil
        }
    }

    /// Tapping Conversation, sending, or holding Talk.
    public mutating func openConversation(anchor: Int? = nil) {
        go(to: .conversation(anchor: anchor))
    }

    /// The one way back.
    public mutating func back() {
        surface = .feed
        settledNote = nil
        shown.formUnion(items.keys)
    }

    public mutating func toggleBoard() {
        boardOpen.toggle()
    }

    /// A reply's `focus` that met the rule (FocusRule): its card or row opens. Returns false when what it names is
    /// gone, and then nothing moves.
    @discardableResult
    public mutating func follow(_ focus: Focus) -> Bool {
        switch focus.target {
        case .row:
            go(to: .conversation(anchor: focus.id))
            return true
        case .card:
            guard let item = items[focus.id], closed[focus.id] == nil, let task = Self.task(for: item) else { return false }
            go(to: task)
            return true
        }
    }

    private mutating func go(to task: Task) {
        // Closed lines last until he leaves the feed; a dismiss still inside its Undo window is kept.
        if surface == .feed { closed = closed.filter { $0.value.closing == .dismissed } }
        surface = .task(task)
        settledNote = nil
    }

    // MARK: Session end

    /// Everything the session showed is released.
    public mutating func reset() {
        self = AppModel()
    }

    public static let settledElsewhere = "This was settled on another device."
}
