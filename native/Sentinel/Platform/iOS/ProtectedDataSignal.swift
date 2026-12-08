import Foundation
import SentinelKit
#if os(iOS)
import UIKit
#else
import AppKit
#endif

/// The system's own notifications that end a session, translated into `SessionLifetime` events (PLAN § 7).
/// The platform files only translate; every rule lives in the package's state machine.
enum SessionSignals {
    #if os(iOS)
    /// iPhone and iPad: the device locked (protected data is going away), or the app is being terminated.
    /// `scenePhase` carries the trips to the background and back, so they are not listened for twice here.
    static let events: [Notification.Name: SessionLifetime.Event] = [
        UIApplication.protectedDataWillBecomeUnavailableNotification: .deviceLocked,
        UIApplication.willTerminateNotification: .quit,
    ]
    /// The iPhone and iPad have no second centre.
    static let workspaceEvents: [Notification.Name: SessionLifetime.Event] = [:]
    #else
    /// The Mac: `NSApplication`'s names on the default centre (`WorkspaceSignals`).
    static let events = WorkspaceSignals.appEvents
    /// The Mac: `NSWorkspace`'s names on the workspace's own centre (`WorkspaceSignals`).
    static let workspaceEvents = WorkspaceSignals.workspaceEvents
    #endif

    static func event(for name: Notification.Name) -> SessionLifetime.Event? { events[name] ?? workspaceEvents[name] }
}

/// Listens for `SessionSignals` and hands each event to `handle` on the main actor: `events` on `center`, and on the
/// Mac `workspaceEvents` on `workspaceCenter`, which defaults to `NSWorkspace.shared.notificationCenter`. Kept by the
/// session for as long as the app runs; `SessionSignalTests` posts the real names through private centres.
final class SessionSignalRelay {
    private var tokens: [(NotificationCenter, NSObjectProtocol)] = []

    init(center: NotificationCenter = .default, workspaceCenter: NotificationCenter? = nil,
         handle: @escaping @MainActor (SessionLifetime.Event) -> Void) {
        listen(on: center, to: SessionSignals.events, handle: handle)
        #if os(macOS)
        listen(on: workspaceCenter ?? NSWorkspace.shared.notificationCenter, to: SessionSignals.workspaceEvents, handle: handle)
        #endif
    }

    private func listen(on center: NotificationCenter, to events: [Notification.Name: SessionLifetime.Event],
                        handle: @escaping @MainActor (SessionLifetime.Event) -> Void) {
        for (name, event) in events {
            let token = center.addObserver(forName: name, object: nil, queue: .main) { _ in
                MainActor.assumeIsolated { handle(event) }
            }
            tokens.append((center, token))
        }
    }

    isolated deinit {
        for (center, token) in tokens { center.removeObserver(token) }
    }
}
