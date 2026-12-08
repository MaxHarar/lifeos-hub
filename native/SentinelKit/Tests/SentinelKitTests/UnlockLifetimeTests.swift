import Foundation
import Testing
@testable import SentinelKit

/// Security review R2, finding 1 (high): an unlock is two awaits, the system's check and the door's `/session`, and
/// before this fix the lifetime machine ignored every event until the session was open. A device locked while the
/// door answered still opened the session, with no away clock running. Each test below fails on the old machine.
@Suite("Session: an unlock in flight answers to the same rules as an open session (security review R2, finding 1)")
struct UnlockLifetimeTests {
    @Test("the device locks while the door answers: the unlock does not open")
    func deviceLockAbandons() {
        var life = SessionLifetime(platform: .touch)
        life.unlockStarted()
        do { let r = life.handle(.deviceLocked, at: 1); #expect(r == false) }
        do { let r = life.opened(at: 2); #expect(r == false) }
        #expect(!life.open)
        // The next unlock starts clean.
        life.unlockStarted()
        do { let r = life.opened(at: 3); #expect(r) }
        #expect(life.open)
    }

    @Test("every hard end abandons an unlock in flight, on each platform", arguments: [
        (SessionLifetime.Platform.touch, SessionLifetime.Event.deviceLocked),
        (.touch, .quit),
        (.mac, .screensSlept),
        (.mac, .userSessionResigned),
        (.mac, .quit),
    ])
    func hardEnds(platform: SessionLifetime.Platform, event: SessionLifetime.Event) {
        var life = SessionLifetime(platform: platform)
        life.unlockStarted()
        life.handle(event, at: 10)
        do { let r = life.opened(at: 11); #expect(r == false) }
        #expect(!life.open && life.awaySince == nil)
    }

    @Test("he leaves while it opens: the session opens with the away clock already running from when he left")
    func awayDuringUnlock() {
        var life = SessionLifetime(platform: .touch)
        life.unlockStarted()
        life.handle(.background, at: 100)
        do { let r = life.opened(at: 110); #expect(r) }
        #expect(life.awaySince == 100)
        // 60 s after he left, not after it opened, the session ends.
        do { let r = life.handle(.tick, at: 159); #expect(r == false) }
        do { let r = life.handle(.tick, at: 160); #expect(r) }
        #expect(!life.open)
    }

    @Test("away past the grace before the door answers: the unlock does not open")
    func awayPastGrace() {
        var life = SessionLifetime(platform: .mac)
        life.unlockStarted()
        life.handle(.resignedActive, at: 0)
        do { let r = life.opened(at: 60); #expect(r == false) }
        #expect(!life.open)
        // And the same when a tick sees it first.
        life.unlockStarted()
        life.handle(.resignedActive, at: 100)
        life.handle(.tick, at: 161)
        do { let r = life.opened(at: 162); #expect(r == false) }
    }

    @Test("back on screen before the door answers: the session opens with no away clock")
    func backBeforeAnswer() {
        var life = SessionLifetime(platform: .mac)
        life.unlockStarted()
        life.handle(.resignedActive, at: 0)
        life.handle(.foreground, at: 5)
        do { let r = life.opened(at: 6); #expect(r) }
        #expect(life.awaySince == nil)
        do { let r = life.handle(.tick, at: 500); #expect(r == false) }
        #expect(life.open)
    }

    @Test("the app ends the session while an unlock is in flight (Lock Now, a stop): it does not open")
    func endedWhileOpening() {
        var life = SessionLifetime(platform: .mac)
        life.unlockStarted()
        life.ended()
        do { let r = life.opened(at: 1); #expect(r == false) }
        #expect(!life.open)
    }

    @Test("ended closes an open session, and no event after it reopens or ends anything")
    func endedClosesOpen() {
        var life = SessionLifetime(platform: .touch)
        life.unlockStarted()
        do { let r = life.opened(at: 0); #expect(r) }
        life.ended()
        #expect(!life.open)
        do { let r = life.handle(.deviceLocked, at: 1); #expect(r == false) }
        #expect(!life.open)
    }

    @Test("a tick or an unrelated event while opening changes nothing")
    func harmlessEvents() {
        var life = SessionLifetime(platform: .touch)
        life.unlockStarted()
        life.handle(.tick, at: 5)
        life.handle(.screensSlept, at: 6)   // a Mac event on the touch machine
        life.handle(.resignedActive, at: 7) // likewise
        do { let r = life.opened(at: 8); #expect(r) }
        #expect(life.awaySince == nil)
    }
}
