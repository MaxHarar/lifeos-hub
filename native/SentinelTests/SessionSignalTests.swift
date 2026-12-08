import Foundation
import SentinelKit
import Testing
#if os(iOS)
import UIKit
#else
import AppKit
#endif
@testable import Sentinel

/// The iPhone and iPad session signals (PLAN § 7, § 17): the system's own notifications reach the session's state
/// machine as events, and the state machine ends an open session on each. The relay is fed the real notification
/// names through a private notification centre, so the app's own session is not touched.
@MainActor
struct SessionSignalTests {
    final class Received {
        var events: [SessionLifetime.Event] = []
    }

    /// Waits up to a second for the relay's main-queue delivery.
    private func settle(_ received: Received, count: Int) async {
        for _ in 0..<100 where received.events.count < count {
            try? await Task.sleep(for: .milliseconds(10))
        }
    }

    #if os(iOS)
    @Test func theLockAndTerminationAreTheSignals() {
        #expect(SessionSignals.event(for: UIApplication.protectedDataWillBecomeUnavailableNotification) == .deviceLocked)
        #expect(SessionSignals.event(for: UIApplication.willTerminateNotification) == .quit)
        // Going to the background and back is scenePhase's job, so it is not listened for twice.
        #expect(SessionSignals.event(for: UIApplication.didEnterBackgroundNotification) == nil)
        #expect(SessionSignals.event(for: UIApplication.willResignActiveNotification) == nil)
        #expect(SessionSignals.events.count == 2)
    }

    @Test func theRelayDeliversEachPostedSignal() async {
        let center = NotificationCenter()
        let received = Received()
        let relay = SessionSignalRelay(center: center) { received.events.append($0) }
        center.post(name: UIApplication.protectedDataWillBecomeUnavailableNotification, object: nil)
        center.post(name: UIApplication.willTerminateNotification, object: nil)
        center.post(name: UIApplication.didEnterBackgroundNotification, object: nil)
        await settle(received, count: 2)
        #expect(received.events == [.deviceLocked, .quit])
        withExtendedLifetime(relay) {}
    }

    @Test func aReleasedRelayHearsNothing() async {
        let center = NotificationCenter()
        let received = Received()
        var relay: SessionSignalRelay? = SessionSignalRelay(center: center) { received.events.append($0) }
        relay = nil
        center.post(name: UIApplication.protectedDataWillBecomeUnavailableNotification, object: nil)
        try? await Task.sleep(for: .milliseconds(200))
        #expect(received.events.isEmpty)
        #expect(relay == nil)
    }

    @Test func aDeviceLockEndsAnOpenSession() {
        var lifetime = SessionLifetime(platform: .touch)
        lifetime.opened(at: 0)
        let ended = lifetime.handle(.deviceLocked, at: 1)
        #expect(ended)
    }

    @Test func quittingEndsAnOpenSession() {
        var lifetime = SessionLifetime(platform: .touch)
        lifetime.opened(at: 0)
        let ended = lifetime.handle(.quit, at: 1)
        #expect(ended)
    }
    #else
    @Test func theMacSignalsAreTheWorkspaceAndAppNotifications() {
        #expect(SessionSignals.event(for: NSWorkspace.screensDidSleepNotification) == .screensSlept)
        #expect(SessionSignals.event(for: NSWorkspace.sessionDidResignActiveNotification) == .userSessionResigned)
        #expect(SessionSignals.event(for: NSApplication.didResignActiveNotification) == .resignedActive)
        #expect(SessionSignals.event(for: NSApplication.didBecomeActiveNotification) == .foreground)
        #expect(SessionSignals.event(for: NSApplication.willTerminateNotification) == .quit)
        // NSWorkspace's names are listened for on the workspace's centre, the app's on the default one.
        #expect(Set(SessionSignals.workspaceEvents.keys) == [NSWorkspace.screensDidSleepNotification,
                                                             NSWorkspace.sessionDidResignActiveNotification])
        #expect(SessionSignals.events.count == 3)
    }

    @Test func theRelayHearsEachNameOnItsOwnCentre() async {
        let app = NotificationCenter()
        let workspace = NotificationCenter()
        let received = Received()
        let relay = SessionSignalRelay(center: app, workspaceCenter: workspace) { received.events.append($0) }
        workspace.post(name: NSWorkspace.screensDidSleepNotification, object: nil)
        workspace.post(name: NSWorkspace.sessionDidResignActiveNotification, object: nil)
        app.post(name: NSApplication.didResignActiveNotification, object: nil)
        app.post(name: NSApplication.didBecomeActiveNotification, object: nil)
        app.post(name: NSApplication.willTerminateNotification, object: nil)
        await settle(received, count: 5)
        #expect(received.events == [.screensSlept, .userSessionResigned, .resignedActive, .foreground, .quit])
        withExtendedLifetime(relay) {}
    }

    @Test func aNameOnTheWrongCentreIsNotHeard() async {
        // The system posts NSWorkspace's names only on the workspace's centre: a relay that listened on the default
        // centre would never hear the screens sleep. Each centre is listened to for its own names only.
        let app = NotificationCenter()
        let workspace = NotificationCenter()
        let received = Received()
        let relay = SessionSignalRelay(center: app, workspaceCenter: workspace) { received.events.append($0) }
        app.post(name: NSWorkspace.screensDidSleepNotification, object: nil)
        workspace.post(name: NSApplication.didResignActiveNotification, object: nil)
        try? await Task.sleep(for: .milliseconds(200))
        #expect(received.events.isEmpty)
        withExtendedLifetime(relay) {}
    }

    @Test func eachMacEndEndsAnOpenSession() {
        for event: SessionLifetime.Event in [.screensSlept, .userSessionResigned, .quit] {
            var lifetime = SessionLifetime(platform: .mac)
            lifetime.opened(at: 0)
            let ended = lifetime.handle(event, at: 1)
            #expect(ended, "\(event)")
        }
    }

    @Test func resigningActiveEndsTheSessionOnlyAfterSixtySeconds() {
        var lifetime = SessionLifetime(platform: .mac)
        lifetime.opened(at: 0)
        let atResign = lifetime.handle(.resignedActive, at: 10)
        let at59 = lifetime.handle(.tick, at: 69)
        let at61 = lifetime.handle(.tick, at: 71)
        #expect(!atResign)
        #expect(!at59)
        #expect(at61)
    }
    #endif
}
