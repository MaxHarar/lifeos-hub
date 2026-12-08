import Foundation

/// When the session ends (PLAN § 7, ISC-161, ISC-162), as one machine fed abstract events and a clock. The app's
/// platform files only translate system notifications into these events.
///
/// iPhone and iPad: 60 s after leaving the screen for the background; at once when the device locks; on quit.
/// Mac: when the screens sleep; on a user switch; 60 s after the app resigns active; on quit.
/// Times are seconds on the continuous clock, which keeps counting while the device sleeps, so a suspended app
/// that comes back after a minute ends the session on its first event.
public struct SessionLifetime: Sendable, Equatable {
    public enum Platform: Sendable, Equatable { case touch, mac }

    public enum Event: Sendable, Equatable {
        /// iPhone and iPad: `scenePhase` left `.active` for `.background`.
        case background
        /// The app is on screen and active again (both platforms).
        case foreground
        /// iPhone and iPad: `protectedDataWillBecomeUnavailableNotification`.
        case deviceLocked
        /// Mac: `NSWorkspace.screensDidSleepNotification`.
        case screensSlept
        /// Mac: `NSWorkspace.sessionDidResignActiveNotification`.
        case userSessionResigned
        /// Mac: the app resigned active.
        case resignedActive
        case quit
        /// The clock moved; nothing happened.
        case tick
    }

    public static let grace: TimeInterval = 60

    /// An unlock between its first step and the door's answer: the system's check and `/session` both take time,
    /// and the events in that time count against it (security review R2, finding 1).
    enum Opening: Sendable, Equatable { case none, inFlight, abandoned }

    public let platform: Platform
    public private(set) var open = false
    /// When the app left the screen (touch) or resigned active (Mac), if it has not come back since. Also set while
    /// an unlock is in flight, so a session that opens after he left counts its 60 s from when he left.
    public private(set) var awaySince: TimeInterval?
    private(set) var opening: Opening = .none

    public init(platform: Platform) {
        self.platform = platform
    }

    /// An unlock began: from here until `opened`, an event that would end a session marks this unlock as no longer
    /// counting. Before this existed the machine ignored every event while it was not open, so a device locked while
    /// the door answered still opened the session.
    public mutating func unlockStarted() {
        opening = .inFlight
        awaySince = nil
    }

    /// The door answered an unlock. Returns false when the unlock no longer counts (the device locked, the screens
    /// slept, the user switched, the app quit, he was away past the grace, or the session was ended meanwhile); the
    /// caller then releases what it opened and asks again. An unlock that began with `unlockStarted` and saw him leave
    /// opens with `awaySince` kept, so the 60 s rule runs from when he left.
    @discardableResult
    public mutating func opened(at now: TimeInterval) -> Bool {
        switch opening {
        case .abandoned:
            opening = .none
            awaySince = nil
            return false
        case .inFlight:
            opening = .none
            if let since = awaySince, now - since >= Self.grace {
                awaySince = nil
                return false
            }
            open = true
            return true
        case .none:
            open = true
            awaySince = nil
            return true
        }
    }

    /// Every session end the app makes itself (Lock Now, a stop by the guard, a failed check, an unreachable hub): the
    /// session closes, and an unlock still in flight no longer counts.
    public mutating func ended() {
        open = false
        awaySince = nil
        if opening == .inFlight { opening = .abandoned }
    }

    /// Returns true when this event ended an open session.
    @discardableResult
    public mutating func handle(_ event: Event, at now: TimeInterval) -> Bool {
        if opening == .inFlight {
            noteWhileOpening(event, at: now)
            return false
        }
        guard open else { return false }
        if let since = awaySince, now - since >= Self.grace { return end() }
        switch (platform, event) {
        case (_, .quit):
            return end()
        case (.touch, .deviceLocked), (.mac, .screensSlept), (.mac, .userSessionResigned):
            return end()
        case (.touch, .background), (.mac, .resignedActive):
            if awaySince == nil { awaySince = now }
            return false
        case (_, .foreground):
            awaySince = nil
            return false
        default:
            return false
        }
    }

    /// The rules of `handle`, applied to an unlock that has not opened yet: what would end a session abandons it, and
    /// leaving the screen starts the away clock it will open with.
    private mutating func noteWhileOpening(_ event: Event, at now: TimeInterval) {
        if let since = awaySince, now - since >= Self.grace {
            opening = .abandoned
            return
        }
        switch (platform, event) {
        case (_, .quit), (.touch, .deviceLocked), (.mac, .screensSlept), (.mac, .userSessionResigned):
            opening = .abandoned
        case (.touch, .background), (.mac, .resignedActive):
            if awaySince == nil { awaySince = now }
        case (_, .foreground):
            awaySince = nil
        default:
            break
        }
    }

    private mutating func end() -> Bool {
        open = false
        awaySince = nil
        return true
    }
}
