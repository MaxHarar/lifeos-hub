import Foundation
#if os(iOS)
import UIKit

/// Which app extensions the app lets the system use inside it (ISC-189, SECURITY.md S22). Third-party keyboards are
/// refused, so nothing typed into the composer passes through another developer's code; the system keyboard and
/// dictation stay. Every other extension point is the system's default.
enum KeyboardPolicy {
    static func allows(_ extensionPoint: UIApplication.ExtensionPointIdentifier) -> Bool {
        extensionPoint != .keyboard
    }
}

/// The iPhone and iPad app delegate, attached with `UIApplicationDelegateAdaptor`. It answers one question: the
/// system asks `application(_:shouldAllowExtensionPointIdentifier:)` before it offers a custom keyboard (Apple,
/// `UIApplicationDelegate`), and the answer for `.keyboard` is no.
final class AppDelegateIOS: NSObject, UIApplicationDelegate {
    func application(_ application: UIApplication,
                     shouldAllowExtensionPointIdentifier extensionPointIdentifier: UIApplication.ExtensionPointIdentifier) -> Bool {
        KeyboardPolicy.allows(extensionPointIdentifier)
    }
}
#endif
