import Foundation

/// Times as the app writes them: the approval countdown, the elapsed clock, and clock times.
/// Countdowns are read on the door's clock (PLAN § 5, ISC-140): pass `ClockOffset.doorNow(deviceNow:)` as `doorNow`.
public enum Countdown {
    /// Whole seconds left until `expires`, never below zero. Rounded as the web's `countdown()` rounds.
    public static func seconds(until expires: Date, doorNow: Date) -> Int {
        let s = expires.timeIntervalSince(doorNow)
        guard s.isFinite, s > 0 else { return 0 }
        return Int(min(s, 366 * 86_400).rounded())
    }

    /// "9:56 left", then "Closing" at zero until the door closes the card (the web's `countdown()`, DESIGN § 9).
    public static func text(until expires: Date, doorNow: Date) -> String {
        let s = seconds(until: expires, doorNow: doorNow)
        return s > 0 ? "\(clock(seconds: s)) left" : "Closing"
    }

    /// The same, as VoiceOver reads it: "9 minutes 56 seconds left" (DESIGN § 19).
    public static func spoken(until expires: Date, doorNow: Date) -> String {
        let s = seconds(until: expires, doorNow: doorNow)
        guard s > 0 else { return "Closing" }
        let m = s / 60, r = s % 60
        var parts: [String] = []
        if m > 0 { parts.append("\(m) minute\(m == 1 ? "" : "s")") }
        if r > 0 { parts.append("\(r) second\(r == 1 ? "" : "s")") }
        return parts.joined(separator: " ") + " left"
    }

    /// The one VoiceOver announcement at one minute left: true for the reading that first reaches 60 s or less.
    public static func crossedOneMinute(previous: Int, now: Int) -> Bool {
        previous > 60 && now <= 60 && now > 0
    }

    /// "m:ss" (the web's `clockOf`), for countdowns and elapsed times. Negative values read as 0:00.
    public static func clock(seconds: Int) -> String {
        let s = max(0, seconds)
        let r = s % 60
        return "\(s / 60):\(r < 10 ? "0" : "")\(r)"
    }

    /// The widest countdown the ten-minute window can show, so its slot never changes width (ATTACK X16).
    public static let widestText = "10:00 left"
}

/// Clock times: "5:31 PM". A no-break space joins the time and its period, so the two never land on different lines.
public enum ClockText {
    public static func time(_ date: Date, timeZone: TimeZone = .current, locale: Locale = .current) -> String {
        var style = Date.FormatStyle(date: .omitted, time: .shortened, locale: locale, timeZone: timeZone)
        style.calendar = Calendar(identifier: .gregorian)
        return date.formatted(style)
            .replacingOccurrences(of: "\u{202F}", with: "\u{00A0}")
            .replacingOccurrences(of: " ", with: "\u{00A0}")
    }
}
