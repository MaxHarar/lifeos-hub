import Foundation

/// The door's clock as seen from this device (PLAN § 5, ISC-140, Q25).
///
/// Each answer gives one sample: the door's time (`now` from A1, or the HTTP `Date` header until then) minus the
/// device's time at the middle of the round trip. The offset is the median of the last five samples, so one slow
/// answer cannot move a countdown. Countdowns use `expires - (deviceNow + offset)`.
public struct ClockOffset: Sendable, Equatable {
    public static let window = 5
    private var samples: [TimeInterval] = []

    public init() {}

    /// Records one answer. `sent` and `received` are this device's times around the request.
    public mutating func record(door: Date, sent: Date, received: Date) {
        guard received >= sent else { return }
        let middle = sent.addingTimeInterval(received.timeIntervalSince(sent) / 2)
        let sample = door.timeIntervalSince(middle)
        guard sample.isFinite, abs(sample) < 366 * 86_400 else { return }
        samples.append(sample)
        if samples.count > Self.window { samples.removeFirst(samples.count - Self.window) }
    }

    /// Seconds to add to this device's clock to read the door's. 0 before any answer.
    public var offset: TimeInterval {
        guard !samples.isEmpty else { return 0 }
        let sorted = samples.sorted()
        let mid = sorted.count / 2
        return sorted.count % 2 == 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
    }

    public var sampleCount: Int { samples.count }

    public func doorNow(deviceNow: Date) -> Date {
        deviceNow.addingTimeInterval(offset)
    }

    /// Seconds left before `expires`, on the door's clock; never below zero.
    public func remaining(until expires: Date, deviceNow: Date) -> TimeInterval {
        max(0, expires.timeIntervalSince(doorNow(deviceNow: deviceNow)))
    }
}
