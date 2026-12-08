import Foundation

/// The approval card's gate (PLAN § 9, DESIGN § 9, ISC-147), the web's `canApprove` as a value type.
///
/// 1. End seen: the end marker has been fully on screen, or VoiceOver focus has landed on it. Scrolling never
///    unsees it: he may scroll back up to read the action again.
/// 2. Held still: after the card appears or moves, both buttons ignore touches for 1.5 s (`INERT_MS`).
/// 3. A move resets both (ISC-147: "both conditions reset whenever the card moves"). A move is the card changing
///    place among the cards (one arrives above it) or changing size; the view reports it from the card's frame in
///    the feed's own coordinate space, or from the task's size, so scrolling is never a move (AUDIT-DESIGN D9) and
///    the countdown's text ticking from 10:00 to 9:59 is not one either. After a move the view checks the end
///    again at once, so an end still on screen is seen again without a scroll.
/// 4. Person present: the check that follows a tap, outside this type.
///
/// Times are seconds on a monotonic clock.
public struct ApprovalGate: Sendable, Equatable {
    public static let inert: TimeInterval = 1.5

    public enum GateLine: Sendable, Equatable {
        /// "Scroll to the end of the action to approve." in the wait colour.
        case readToEnd
        /// "Approving asks for Face ID." in ink2 (or the browser's words on today's door).
        case ready
    }

    public private(set) var endSeen = false
    public private(set) var stillSince: TimeInterval

    public init(appearedAt t: TimeInterval) {
        stillSince = t
    }

    /// The end marker's visibility changed. Only full visibility counts.
    public mutating func endVisibility(fullyVisible: Bool) {
        if fullyVisible { endSeen = true }
    }

    /// VoiceOver focus landed on the end marker.
    public mutating func voiceOverReachedEnd() {
        endSeen = true
    }

    /// The card moved among the cards or changed size: the still period starts again and the end must be seen
    /// again. A move reported late, with an older time, never shortens the wait.
    public mutating func moved(at t: TimeInterval) {
        stillSince = max(stillSince, t)
        endSeen = false
    }

    /// Both buttons take touches only once the card has held still.
    public func buttonsLive(at t: TimeInterval) -> Bool {
        t - stillSince >= Self.inert
    }

    public func canApprove(at t: TimeInterval) -> Bool {
        endSeen && buttonsLive(at: t)
    }

    /// When `buttonsLive` next turns true, for scheduling one redraw; nil when it already is.
    public func liveAt(after t: TimeInterval) -> TimeInterval? {
        buttonsLive(at: t) ? nil : stillSince + Self.inert
    }

    public var gateLine: GateLine { endSeen ? .ready : .readToEnd }

    public static let readToEndWords = "Scroll to the end of the action to approve."
    public static let disabledHint = "Read to the end of the action first."
}

/// Where Approve leads (PLAN § 5, § 9, ISC-148). Today's door names no `device_approve`, so Approve sends nothing
/// from the app: it opens the hub in the browser, where the passkey approves. The in-app route needs A5 and the
/// device keys, which are cut from this run.
public enum ApproveRoute: Sendable, Equatable {
    case browser(URL)
    case inApp

    public static func decide(capability: Capability, endpoint: URL) -> ApproveRoute {
        capability.approveInApp ? .inApp : .browser(hubPage(endpoint))
    }

    /// The hub's own page: the endpoint with no path, query or fragment.
    public static func hubPage(_ endpoint: URL) -> URL {
        var parts = URLComponents(url: endpoint, resolvingAgainstBaseURL: false) ?? URLComponents()
        parts.path = "/"
        parts.query = nil
        parts.fragment = nil
        parts.user = nil
        parts.password = nil
        return parts.url ?? endpoint
    }

    public static let browserLabel = "Approve in Browser"
    /// Shown once, at the first tap (PLAN § 9). Face ID and the browser are the words; the app never says passkey
    /// (DESIGN.md line 968), and nothing here promises what a later build will do.
    public static let browserNote = "Your hub opens in your browser. Approve the action there; nothing runs until you do."
    /// The line under the buttons once the end has been seen, on today's door (AUDIT-DESIGN D2).
    public static let browserReady = "Opens your hub in your browser."
    /// What VoiceOver adds after "Approve" on today's door.
    public static let browserHint = "Opens your hub in your browser, where you approve it."
    /// The status sheet's one line about approvals on today's door.
    public static let browserStatus = "Approve in Browser opens your hub in your browser, and the action runs once you approve it there."
}
