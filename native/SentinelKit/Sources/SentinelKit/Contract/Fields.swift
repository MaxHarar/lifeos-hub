import Foundation

/// Typed, bounded reads from one JSON object. Every read names its field, so a refusal says which field
/// failed and never what it held (SECURITY.md S19). Unknown fields are ignored (ISC-132).
struct Fields {
    let object: JSONObject

    init(_ value: JSONValue, _ what: String) throws(DecodeFailure) {
        guard case .object(let o) = value else { throw .field(what) }
        object = o
    }

    func has(_ key: String) -> Bool {
        if case .some(.null) = object[key] { return false }
        return object[key] != nil
    }

    func int(_ key: String, min: Int = 0, max: Int = Int.max) throws(DecodeFailure) -> Int {
        guard case .number(let n)? = object[key], let i = n.integer, i >= min, i <= max else { throw .field(key) }
        return i
    }

    /// Absent or null reads as nil; anything else must be a whole number in range.
    func optionalInt(_ key: String, min: Int = 0, max: Int = Int.max) throws(DecodeFailure) -> Int? {
        guard has(key) else { return nil }
        return try int(key, min: min, max: max)
    }

    /// A string of at most `maxScalars` Unicode scalars (the door's own counts are JavaScript code points).
    func string(_ key: String, maxScalars: Int, allowEmpty: Bool = true) throws(DecodeFailure) -> String {
        guard case .string(let s)? = object[key] else { throw .field(key) }
        guard allowEmpty || !s.isEmpty else { throw .field(key) }
        guard s.unicodeScalars.count <= maxScalars else { throw .field(key) }
        return s
    }

    func optionalString(_ key: String, maxScalars: Int) throws(DecodeFailure) -> String? {
        guard has(key) else { return nil }
        return try string(key, maxScalars: maxScalars)
    }

    func bool(_ key: String) throws(DecodeFailure) -> Bool {
        guard case .bool(let b)? = object[key] else { throw .field(key) }
        return b
    }

    func optionalBool(_ key: String) throws(DecodeFailure) -> Bool? {
        guard has(key) else { return nil }
        return try bool(key)
    }

    func date(_ key: String) throws(DecodeFailure) -> Date {
        guard case .string(let s)? = object[key], let d = DoorDate.parse(s) else { throw .field(key) }
        return d
    }

    func optionalDate(_ key: String) throws(DecodeFailure) -> Date? {
        guard has(key) else { return nil }
        return try date(key)
    }

    func array(_ key: String, maxCount: Int) throws(DecodeFailure) -> [JSONValue] {
        guard case .array(let a)? = object[key], a.count <= maxCount else { throw .field(key) }
        return a
    }

    func optionalArray(_ key: String, maxCount: Int) throws(DecodeFailure) -> [JSONValue]? {
        guard has(key) else { return nil }
        return try array(key, maxCount: maxCount)
    }

    func strings(_ key: String, maxCount: Int, maxScalars: Int) throws(DecodeFailure) -> [String] {
        var out: [String] = []
        for v in try array(key, maxCount: maxCount) {
            guard case .string(let s) = v, s.unicodeScalars.count <= maxScalars else { throw .field(key) }
            out.append(s)
        }
        return out
    }

    func optionalStrings(_ key: String, maxCount: Int, maxScalars: Int) throws(DecodeFailure) -> [String]? {
        guard has(key) else { return nil }
        return try strings(key, maxCount: maxCount, maxScalars: maxScalars)
    }

    /// A string the app will draw as words: read like `string`, then every character that can reorder or hide words
    /// (direction overrides, embeddings and isolates, controls but newline and tab, tag characters) becomes a visible
    /// `<U+XXXX>` token (`VisibleText.prose`). Done once here, so no surface can draw a door title, row or label raw
    /// (security review R2, finding 5). The limit applies to what the door sent; tokens may lengthen what is drawn.
    func prose(_ key: String, maxScalars: Int, allowEmpty: Bool = true) throws(DecodeFailure) -> String {
        VisibleText.prose(try string(key, maxScalars: maxScalars, allowEmpty: allowEmpty))
    }

    func optionalProse(_ key: String, maxScalars: Int) throws(DecodeFailure) -> String? {
        guard has(key) else { return nil }
        return try prose(key, maxScalars: maxScalars)
    }

    func optionalProseList(_ key: String, maxCount: Int, maxScalars: Int) throws(DecodeFailure) -> [String]? {
        try optionalStrings(key, maxCount: maxCount, maxScalars: maxScalars)?.map(VisibleText.prose)
    }

    func nested(_ key: String) throws(DecodeFailure) -> Fields? {
        guard has(key) else { return nil }
        return try Fields(object[key]!, key)
    }
}

/// The door's times: JavaScript's `toISOString()`, always UTC with milliseconds ("2026-12-06T22:08:00.123Z").
/// Read strictly by hand, so no locale, calendar setting or lenient formatter can change what a time means.
public enum DoorDate {
    public static func parse(_ s: String) -> Date? {
        let u = Array(s.utf8)
        // YYYY-MM-DDTHH:MM:SS, then an optional fraction, then Z or an offset.
        guard u.count >= 20, u.count <= 40 else { return nil }
        func digits(_ from: Int, _ count: Int) -> Int? {
            guard from + count <= u.count else { return nil }
            var v = 0
            for i in from..<(from + count) {
                let b = u[i]
                guard b >= 0x30, b <= 0x39 else { return nil }
                v = v * 10 + Int(b - 0x30)
            }
            return v
        }
        guard let year = digits(0, 4), u[4] == UInt8(ascii: "-"),
              let month = digits(5, 2), u[7] == UInt8(ascii: "-"),
              let day = digits(8, 2), u[10] == UInt8(ascii: "T"),
              let hour = digits(11, 2), u[13] == UInt8(ascii: ":"),
              let minute = digits(14, 2), u[16] == UInt8(ascii: ":"),
              let second = digits(17, 2) else { return nil }
        guard (1...12).contains(month), (1...daysIn(month: month, year: year)).contains(day),
              (0...23).contains(hour), (0...59).contains(minute), (0...59).contains(second) else { return nil }
        var i = 19
        var fraction = 0.0
        if i < u.count, u[i] == UInt8(ascii: ".") {
            i += 1
            var scale = 0.1
            let start = i
            while i < u.count, u[i] >= 0x30, u[i] <= 0x39 {
                fraction += Double(u[i] - 0x30) * scale
                scale /= 10
                i += 1
            }
            guard i > start, i - start <= 9 else { return nil }
        }
        var offset = 0
        guard i < u.count else { return nil }
        if u[i] == UInt8(ascii: "Z") {
            i += 1
        } else if u[i] == UInt8(ascii: "+") || u[i] == UInt8(ascii: "-") {
            let sign = u[i] == UInt8(ascii: "+") ? 1 : -1
            guard let oh = digits(i + 1, 2), u.count > i + 3, u[i + 3] == UInt8(ascii: ":"), let om = digits(i + 4, 2),
                  oh <= 23, om <= 59 else { return nil }
            offset = sign * (oh * 3600 + om * 60)
            i += 6
        } else {
            return nil
        }
        guard i == u.count else { return nil }
        let days = daysFromCivil(year: year, month: month, day: day)
        let seconds = Double(days * 86_400 + hour * 3600 + minute * 60 + second - offset) + fraction
        return Date(timeIntervalSince1970: seconds)
    }

    /// The HTTP `Date` header, IMF-fixdate only ("Sun, 06 Dec 2026 22:08:00 GMT", RFC 9110 § 5.6.7).
    public static func parseHTTP(_ s: String) -> Date? {
        let parts = s.split(separator: " ", omittingEmptySubsequences: false)
        guard parts.count == 6, parts[5] == "GMT", parts[0].count == 4, parts[0].hasSuffix(",") else { return nil }
        let months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
        guard let day = Int(parts[1]), parts[1].count == 2,
              let monthIndex = months.firstIndex(of: String(parts[2])),
              let year = Int(parts[3]), parts[3].count == 4 else { return nil }
        let clock = parts[4].split(separator: ":", omittingEmptySubsequences: false)
        guard clock.count == 3, clock.allSatisfy({ $0.count == 2 }),
              let h = Int(clock[0]), let m = Int(clock[1]), let sec = Int(clock[2]),
              (0...23).contains(h), (0...59).contains(m), (0...60).contains(sec) else { return nil }
        let month = monthIndex + 1
        guard (1...daysIn(month: month, year: year)).contains(day) else { return nil }
        let days = daysFromCivil(year: year, month: month, day: day)
        return Date(timeIntervalSince1970: Double(days * 86_400 + h * 3600 + m * 60 + min(sec, 59)))
    }

    static func daysIn(month: Int, year: Int) -> Int {
        switch month {
        case 2: return (year % 4 == 0 && year % 100 != 0) || year % 400 == 0 ? 29 : 28
        case 4, 6, 9, 11: return 30
        default: return 31
        }
    }

    /// Days since 1970-01-01 in the proleptic Gregorian calendar (H. Hinnant's days_from_civil).
    static func daysFromCivil(year: Int, month: Int, day: Int) -> Int {
        let y = month <= 2 ? year - 1 : year
        let era = (y >= 0 ? y : y - 399) / 400
        let yoe = y - era * 400
        let mp = (month + 9) % 12
        let doy = (153 * mp + 2) / 5 + day - 1
        let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy
        return era * 146_097 + doe - 719_468
    }
}
