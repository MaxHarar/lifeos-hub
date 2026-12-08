import Foundation

/// When a reply's `focus` may move the surface (PLAN § 2.2, research THESIS.md § 4.2 item 3, ISC-202).
///
/// All three must hold: this device sent the message that started the turn (its `client_id`), the app is active,
/// and `done` arrived within 30 seconds of the send, timed on the app's own monotonic clock. Otherwise the offer is
/// an Open chip under the reply and nothing moves.
public enum FocusRule {
    public static let window: TimeInterval = 30

    public enum Decision: Sendable, Equatable {
        case open(Focus)
        case chip(Focus)
        case nothing
    }

    /// - Parameters:
    ///   - sentClientID: the `client_id` this device sent, if this device sent the message.
    ///   - acceptedClientID: the `client_id` the door's `accepted` event echoed for the turn.
    ///   - sentAt, doneAt: monotonic seconds (the continuous clock, which keeps counting through sleep).
    public static func decide(focus: Focus?, sentClientID: String?, acceptedClientID: String?, appActive: Bool,
                              sentAt: TimeInterval?, doneAt: TimeInterval) -> Decision {
        guard let focus else { return .nothing }
        guard let sent = sentClientID, let echoed = acceptedClientID, sent == echoed,
              appActive, let sentAt, doneAt >= sentAt, doneAt - sentAt <= window else { return .chip(focus) }
        return .open(focus)
    }
}
