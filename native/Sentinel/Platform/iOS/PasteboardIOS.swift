import Foundation
import SentinelKit
#if os(iOS)
import UIKit
import UniformTypeIdentifiers

/// Copy Reply and Copy Action on iPhone and iPad (ISC-187): the text stays on this device and is gone after two
/// minutes. The Mac's counterpart is `PasteboardMac.swift`.
enum Pasteboard {
    static func copy(_ item: ClipboardPolicy.Item) {
        // localOnly keeps it off Universal Clipboard; expirationDate has the system clear it.
        UIPasteboard.general.setItems([[UTType.utf8PlainText.identifier: item.text]],
                                      options: [.localOnly: item.localOnly, .expirationDate: item.expires])
    }
}
#endif
