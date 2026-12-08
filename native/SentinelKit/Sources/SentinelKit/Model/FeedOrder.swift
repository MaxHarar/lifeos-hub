import Foundation

/// The feed's order (PLAN § 4.4, ISC-144; the web's `orderFeed()`): waiting approvals first, oldest first, so they
/// are answered in the order they were asked; then everything else, Your call cards included, newest first.
/// An approval item without its approval fields is not drawn, as on the web.
public enum FeedOrder {
    public static func order(_ items: [FeedItem]) -> [FeedItem] {
        let approvals = items.filter { $0.kind == .approval && $0.approval != nil }.sorted { $0.id < $1.id }
        let rest = items.filter { $0.kind != .approval }.sorted { $0.id > $1.id }
        return approvals + rest
    }

    /// What may be painted from a copy (the web's `cacheable()`): never an approval, which could be answered.
    public static func cacheable(_ items: [FeedItem]) -> [FeedItem] {
        items.filter { $0.kind != .approval }
    }
}

/// How a card of each kind looks (PLAN § 2.2, DESIGN § 9): the label, the SF Symbol, the tone, and whether it can be
/// dismissed. The kinds are compiled in; nothing a card's text says can add a kind or a control.
public struct CardLook: Sendable, Equatable {
    public enum Tone: Sendable, Equatable {
        /// Surface fill.
        case plain
        /// waitBg and waitLine: it needs him.
        case wait
        /// failBg and failLine.
        case fail
    }

    public let label: String?
    public let glyph: String?
    public let tone: Tone
    /// The label in the wait colour (a question: "Your call").
    public let labelInWait: Bool
    public let dismissable: Bool

    public static func of(_ kind: CardKind) -> CardLook {
        switch kind {
        case .reply: return CardLook(label: nil, glyph: nil, tone: .plain, labelInWait: false, dismissable: true)
        case .error: return CardLook(label: "Failed", glyph: "exclamationmark.triangle", tone: .fail, labelInWait: false, dismissable: true)
        case .interrupted: return CardLook(label: "Interrupted", glyph: "pause.circle", tone: .plain, labelInWait: false, dismissable: true)
        case .alert: return CardLook(label: "Alert", glyph: "bell", tone: .plain, labelInWait: false, dismissable: true)
        case .brief: return CardLook(label: "Today", glyph: "sunrise", tone: .plain, labelInWait: false, dismissable: true)
        // Approvals are answered or left to expire, never waved away.
        case .approval: return CardLook(label: "Approval needed", glyph: "hand.raised", tone: .wait, labelInWait: true, dismissable: false)
        case .question: return CardLook(label: QuestionCardModel.label, glyph: "questionmark.circle", tone: .plain, labelInWait: true, dismissable: true)
        // A kind this build does not know: the sentence and the kind's name, nothing that acts.
        case .unknown: return CardLook(label: nil, glyph: nil, tone: .plain, labelInWait: false, dismissable: false)
        }
    }

    public static let unknownWords = "This version of the app can't show this item."
}

/// What the feed shows (PLAN § 4.4): placeholders until the first answer, the live feed, or the last live feed
/// after a failed read, with every approval removed and its time said.
public enum FeedState: Sendable, Equatable {
    case placeholder
    case live(Feed, at: Date)
    case stale(Feed, since: Date)

    /// A read answered.
    public mutating func received(_ feed: Feed, at t: Date) {
        self = .live(feed, at: t)
    }

    /// A read failed. A live feed goes stale, keeping the time it was last live; nothing else changes.
    public mutating func readFailed() {
        if case .live(let feed, let at) = self { self = .stale(feed, since: at) }
    }

    /// The cards to draw, in order. A stale feed has no approvals (ISC-104).
    public var items: [FeedItem] {
        switch self {
        case .placeholder: return []
        case .live(let f, _): return FeedOrder.order(f.items)
        case .stale(let f, _): return FeedOrder.order(FeedOrder.cacheable(f.items))
        }
    }

    public var feed: Feed? {
        switch self {
        case .placeholder: return nil
        case .live(let f, _), .stale(let f, _): return f
        }
    }

    public var isLive: Bool { if case .live = self { return true } else { return false } }
    public var isStale: Bool { if case .stale = self { return true } else { return false } }
    public var isPlaceholder: Bool { self == .placeholder }

    /// Approvals waiting, from the live feed only.
    public var approvalsWaiting: Int {
        guard case .live(let f, _) = self else { return 0 }
        return f.items.filter { $0.kind == .approval && $0.approval != nil }.count
    }

    /// "Showing what was here at 5:31 PM." while stale with cards still drawn; with none, the glance's quiet line says
    /// what is known instead (AUDIT-DESIGN D7).
    public func staleLine(timeZone: TimeZone = .current, locale: Locale = .current) -> String? {
        guard case .stale(_, let since) = self, !items.isEmpty else { return nil }
        return "Showing what was here at \(ClockText.time(since, timeZone: timeZone, locale: locale))."
    }
}
