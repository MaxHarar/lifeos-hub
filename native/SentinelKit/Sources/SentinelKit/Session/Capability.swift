import Foundation

/// What the door offers, read from `/health` (PLAN § 2.1, ISC-163, ISC-164). A feature is on only when the door
/// names it; with no `api` the door is "the 2026-12-06 door" and every behaviour falls back to today's routes.
public struct Capability: Sendable, Equatable {
    /// The names of PLAN § 2.1 and `door/contract.ts`.
    public enum Feature: String, Sendable, CaseIterable {
        case approvalInput = "approval_input"
        case questions, focus
        case deviceKeys = "device_keys"
        case sessions
        case deviceApprove = "device_approve"
    }

    public let api: Int
    public let catalog: Int
    public let features: Set<String>
    public let voice: Bool

    public init(health: Health) {
        api = health.api ?? 0
        catalog = health.catalog ?? 1
        features = Set(health.features ?? [])
        voice = health.voice
    }

    public func has(_ feature: Feature) -> Bool { features.contains(feature.rawValue) }

    /// Your call cards decode as cards only while the door names `questions`.
    public var questionsOn: Bool { has(.questions) }

    /// Approve is a device signature only once the door names `device_approve`; until then it is the browser.
    public var approveInApp: Bool { has(.deviceApprove) }
}

/// The app lock (PLAN § 4.1): `locked`, `unlocking` with the system's sheet up, `open`.
public struct AppLock: Sendable, Equatable {
    public enum State: Sendable, Equatable {
        case locked(LockNote?)
        case unlocking
        case open
    }

    /// What the lock screen says under the mark, with or without a way on.
    public enum LockNote: Sendable, Equatable {
        /// A Debug build given no door: no Unlock (§ 13, ISC-209).
        case noDoor
        /// "Can't reach the hub ..." with Try Again.
        case unreachable
        /// The check was cancelled or failed: Unlock again.
        case notUnlocked
        /// The address guard or the certificate check stopped the session.
        case stopped(DoorFailure)
    }

    public static let noDoorWords = "Debug build: no door given."
    public static let unreachableWords = "Can't reach the hub. Check that Tailscale is connected on this iPhone."

    public private(set) var state: State
    public let hasDoor: Bool

    public init(hasDoor: Bool) {
        self.hasDoor = hasDoor
        state = .locked(hasDoor ? nil : .noDoor)
    }

    /// The app became active with no session: the sheet opens by itself, unless there is no door.
    public mutating func becameActive() -> Bool {
        guard hasDoor, case .locked(let note) = state else { return false }
        // After a refusal or a failed check the person asks again; the sheet does not reopen by itself.
        if note == .notUnlocked || note == .unreachable || isStopped(note) { return false }
        state = .unlocking
        return true
    }

    /// Unlock or Try Again tapped.
    public mutating func askAgain() -> Bool {
        guard hasDoor, case .locked = state else { return false }
        state = .unlocking
        return true
    }

    public mutating func checkPassed(doorReachable: Bool) {
        guard state == .unlocking else { return }
        state = doorReachable ? .open : .locked(.unreachable)
    }

    public mutating func checkFailed() {
        guard state == .unlocking else { return }
        state = .locked(.notUnlocked)
    }

    /// Any session end of § 7, or a stop by the guard. Every piece of door data in memory is released by the caller.
    public mutating func sessionEnded(_ why: DoorFailure? = nil) {
        guard hasDoor else { state = .locked(.noDoor); return }
        state = .locked(why.map { .stopped($0) })
    }

    private func isStopped(_ note: LockNote?) -> Bool {
        if case .stopped = note { return true }
        return false
    }

    public var isOpen: Bool { state == .open }
}
