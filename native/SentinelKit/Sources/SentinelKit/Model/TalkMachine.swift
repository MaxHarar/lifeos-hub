import Foundation

/// Hold to talk, as a pure machine fed press, move and release events with their times (PLAN § 10, ISC-151).
///
/// Under 350 ms (the web's `TAP_MS`) is a tap: it shows "Hold to talk, release to send" and records nothing.
/// Past 350 ms recording starts. Sliding more than 44 pt away shows "Release to cancel", and releasing then sends
/// nothing. Tap to Talk (for VoiceOver, Switch Control, Voice Control and the setting): one activation starts,
/// a second sends.
public struct TalkMachine: Sendable, Equatable {
    public static let tapMS: Double = 350
    public static let cancelDistance: Double = 44

    public enum Mode: Sendable, Equatable { case hold, tapToTalk }

    public enum Phase: Sendable, Equatable {
        case idle
        /// Pressed, not yet long enough to record.
        case pressing(since: Double)
        case recording(since: Double, cancelling: Bool)
    }

    /// What the app should do after an event.
    public enum Effect: Sendable, Equatable {
        case none
        case showHint
        case startRecording
        /// Stop recording and send what was heard, unless it is shorter than `WAVEncoder.minSpeechBytes`.
        case stopAndSend
        /// Stop recording and throw it away.
        case stopAndDiscard
        case showCancelHint
        case clearCancelHint
    }

    public static let hint = "Hold to talk, release to send"
    public static let cancelHint = "Release to cancel"
    public static let tooShort = "I didn't catch any words. Hold the button while you speak."

    public let mode: Mode
    public private(set) var phase: Phase = .idle

    public init(mode: Mode = .hold) {
        self.mode = mode
    }

    /// Times in milliseconds on a monotonic clock.
    public mutating func press(at t: Double) -> Effect {
        switch (mode, phase) {
        case (.hold, .idle):
            phase = .pressing(since: t)
            return .none
        case (.tapToTalk, .idle):
            phase = .recording(since: t, cancelling: false)
            return .startRecording
        case (.tapToTalk, .recording):
            phase = .idle
            return .stopAndSend
        default:
            return .none
        }
    }

    /// Called on a timer while pressed: recording starts once the press is longer than a tap.
    public mutating func tick(at t: Double) -> Effect {
        if case .pressing(let since) = phase, t - since >= Self.tapMS {
            phase = .recording(since: since, cancelling: false)
            return .startRecording
        }
        return .none
    }

    /// `distance` is how far, in points, the finger is from where it pressed.
    public mutating func move(distance: Double, at t: Double) -> Effect {
        let tickEffect = tick(at: t)
        guard case .recording(let since, let cancelling) = phase, mode == .hold else { return tickEffect }
        let now = distance > Self.cancelDistance
        if now != cancelling {
            phase = .recording(since: since, cancelling: now)
            return now ? .showCancelHint : .clearCancelHint
        }
        return tickEffect
    }

    public mutating func release(at t: Double) -> Effect {
        guard mode == .hold else { return .none }
        switch phase {
        case .idle:
            return .none
        case .pressing(let since):
            phase = .idle
            return t - since < Self.tapMS ? .showHint : .none
        case .recording(_, let cancelling):
            phase = .idle
            return cancelling ? .stopAndDiscard : .stopAndSend
        }
    }

    /// The app lost the touch (a call, a lock, the app leaving the screen): nothing is sent.
    public mutating func interrupt() -> Effect {
        defer { phase = .idle }
        if case .recording = phase { return .stopAndDiscard }
        return .none
    }

    /// The web's `onRelease`: what a finished recording becomes.
    public static func outcome(pcmBytes: Int) -> Effect {
        pcmBytes < WAVEncoder.minSpeechBytes ? .showHint : .stopAndSend
    }
}
