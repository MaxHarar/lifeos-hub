import Foundation
import SentinelKit
#if os(macOS)
import AppKit

/// Copy Reply and Copy Action on the Mac (ISC-187): the text stays on this Mac and is gone after two minutes.
///
/// `prepareForNewContents(with: .currentHostOnly)` keeps the contents on this device and off Universal Clipboard
/// (Apple, `NSPasteboard.ContentsOptions.currentHostOnly`: "available only on the current device, and not on any
/// other devices"). The Mac's pasteboard has no expiry, so the app clears it after two minutes unless something
/// newer is there, judged by the pasteboard's change count.
enum Pasteboard {
    static func copy(_ item: ClipboardPolicy.Item) {
        let board = NSPasteboard.general
        board.prepareForNewContents(with: item.localOnly ? .currentHostOnly : [])
        board.setString(item.text, forType: .string)
        let count = board.changeCount
        let delay = max(0, item.expires.timeIntervalSinceNow)
        Task { @MainActor in
            try? await Task.sleep(for: .seconds(delay))
            if NSPasteboard.general.changeCount == count { NSPasteboard.general.clearContents() }
        }
    }
}
#endif
