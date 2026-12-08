import Foundation
#if os(macOS)
import AppKit

/// The Mac app delegate, attached with `NSApplicationDelegateAdaptor` (DESIGN § 16: one window).
///
/// Closing the window quits the app, so a session never outlives its window: with no window there is nothing to
/// cover, and quitting is one of the Mac's session ends (PLAN § 7). Automatic window tabbing is off, so the system's
/// tab bar cannot open a second window either.
final class AppDelegateMac: NSObject, NSApplicationDelegate {
    func applicationWillFinishLaunching(_ notification: Notification) {
        NSWindow.allowsAutomaticWindowTabbing = false
    }

    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool {
        true
    }
}
#endif
