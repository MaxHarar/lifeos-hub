import Foundation

/// What the app puts on the clipboard, and for how long (PLAN § 9, SECURITY.md D12, ISC-187).
///
/// Only two things are ever copied, each by his own choice in a context menu: a reply (Copy Reply) and an approval's
/// action (Copy Action). Both stay on this device (never Universal Clipboard) and are cleared after 2 minutes.
/// The platform file applies the item; this type decides what it holds.
public enum ClipboardPolicy {
    public static let lifetime: TimeInterval = 120

    public struct Item: Sendable, Equatable {
        public let text: String
        /// This device only: the pasteboard's local-only option.
        public let localOnly: Bool
        public let expires: Date
    }

    /// Copy Reply: the reply as stored, the words he read.
    public static func reply(_ text: String, now: Date) -> Item {
        Item(text: text, localOnly: true, expires: now.addingTimeInterval(lifetime))
    }

    /// Copy Action: the whole action exactly as the card shows it, tokens included, so no hidden character the
    /// door made visible goes back onto the clipboard in its raw form.
    public static func action(_ card: ApprovalCard, now: Date) -> Item {
        Item(text: ApprovalTextLayout(card: card).text, localOnly: true, expires: now.addingTimeInterval(lifetime))
    }
}
