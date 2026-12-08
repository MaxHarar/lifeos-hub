import Foundation
import Synchronization

/// Notices a stream that has gone silent (PLAN § 5, ISC-135).
///
/// Reset on every event, ticks included; the door ticks every 15 s, so 20 s with nothing (the web's
/// `STREAM_SILENCE_MS`) means the stream is dead. Measured on the continuous clock, which keeps counting while
/// the device sleeps.
public final class Watchdog: Sendable {
    public static let streamSilence: Duration = .seconds(20)

    public let silence: Duration
    private let last: Mutex<ContinuousClock.Instant>

    public init(silence: Duration = Watchdog.streamSilence) {
        self.silence = silence
        last = Mutex(ContinuousClock.now)
    }

    public func reset(at now: ContinuousClock.Instant = .now) {
        last.withLock { $0 = now }
    }

    public func expired(at now: ContinuousClock.Instant = .now) -> Bool {
        let since = last.withLock { $0 }
        return now - since > silence
    }

    /// Returns once `silence` has passed with no reset. Checks a few times a second; cancelling the caller's task
    /// ends the wait with `CancellationError`.
    public func untilSilent() async throws {
        let step = min(silence / 4, .milliseconds(250))
        while !expired() {
            try await Task.sleep(for: step)
        }
    }
}
