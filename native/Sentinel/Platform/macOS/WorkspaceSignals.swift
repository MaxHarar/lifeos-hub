import Foundation
import SentinelKit
#if os(macOS)
import AppKit

/// The Mac's session signals (PLAN § 7, ISC-161), translated into `SessionLifetime` events. Every rule lives in the
/// package's state machine; this file only names the notifications and the centre each one is posted on.
///
/// `NSWorkspace` posts its notifications on its own centre, `NSWorkspace.shared.notificationCenter`, not on the
/// default one (Apple, `NSWorkspace.notificationCenter`), so the two maps are kept apart and the relay listens to
/// each on its own centre. `scenePhase` cannot carry the app's activity on the Mac: a window's scene stays
/// `.active` while another app is in front (Apple, `ScenePhase.active`: "a macOS window might be active even if it
/// doesn't currently have focus"), so resigning and regaining active come from `NSApplication` instead.
enum WorkspaceSignals {
    /// Posted on `NSWorkspace.shared.notificationCenter`.
    static let workspaceEvents: [Notification.Name: SessionLifetime.Event] = [
        NSWorkspace.screensDidSleepNotification: .screensSlept,
        NSWorkspace.sessionDidResignActiveNotification: .userSessionResigned,
    ]

    /// Posted on `NotificationCenter.default`.
    static let appEvents: [Notification.Name: SessionLifetime.Event] = [
        NSApplication.didResignActiveNotification: .resignedActive,
        NSApplication.didBecomeActiveNotification: .foreground,
        NSApplication.willTerminateNotification: .quit,
    ]
}
#endif
