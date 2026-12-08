import Foundation

/// A port of the door's `canonical()` (door/approvals.ts), byte for byte (PLAN § 2.6).
///
/// Objects print their keys sorted by UTF-16 code units, as JavaScript's default sort compares them; strings are
/// escaped as `JSON.stringify` escapes them (U+2028 and U+2029 stay raw, other controls become lowercase `\u00XX`);
/// numbers print as JavaScript's `Number.prototype.toString` prints them. A mismatch can only make the app refuse a
/// card, never sign a wrong one.
public enum Canonical {
    public enum Failure: Error, Equatable, Sendable {
        /// The input is not JSON, nests deeper than 32, or repeats a key.
        case unreadable(DecodeFailure)
        /// The input reads, but printing it canonically gives different bytes.
        case notCanonical
    }

    /// The canonical text of a value.
    public static func text(_ value: JSONValue) -> String {
        var out = ""
        write(value, into: &out)
        return out
    }

    /// Parses `input` and requires it to print back as exactly the same bytes. Two readers can then never
    /// disagree about what the text says: duplicate keys, extra spaces, other escapes or other number spellings
    /// are all refused.
    public static func verify(_ input: String) -> Result<JSONValue, Failure> {
        let value: JSONValue
        do {
            value = try JSON.parse(input, limits: JSONLimits(maxBytes: 64 * 1024, maxDepth: DepthGuard.limit, allowDuplicateKeys: false))
        } catch {
            return .failure(.unreadable(error))
        }
        return Array(text(value).utf8) == Array(input.utf8) ? .success(value) : .failure(.notCanonical)
    }

    static func write(_ value: JSONValue, into out: inout String) {
        switch value {
        case .null: out += "null"
        case .bool(let b): out += b ? "true" : "false"
        case .number(let n): out += number(n.value)
        case .string(let s): quote(s, into: &out)
        case .array(let items):
            out += "["
            for (i, item) in items.enumerated() {
                if i > 0 { out += "," }
                write(item, into: &out)
            }
            out += "]"
        case .object(let o):
            out += "{"
            for (i, key) in o.keys.sorted(by: utf16Less).enumerated() {
                if i > 0 { out += "," }
                quote(key, into: &out)
                out += ":"
                write(o.values[key]!, into: &out)
            }
            out += "}"
        }
    }

    /// JavaScript's default string comparison: UTF-16 code units, lexicographically.
    public static func utf16Less(_ a: String, _ b: String) -> Bool {
        var ia = a.utf16.makeIterator(), ib = b.utf16.makeIterator()
        while true {
            switch (ia.next(), ib.next()) {
            case (nil, nil): return false
            case (nil, _): return true
            case (_, nil): return false
            case (let x?, let y?): if x != y { return x < y }
            }
        }
    }

    /// `JSON.stringify(string)`.
    public static func quote(_ s: String, into out: inout String) {
        out += "\""
        for scalar in s.unicodeScalars {
            switch scalar.value {
            case 0x22: out += "\\\""
            case 0x5C: out += "\\\\"
            case 0x08: out += "\\b"
            case 0x0C: out += "\\f"
            case 0x0A: out += "\\n"
            case 0x0D: out += "\\r"
            case 0x09: out += "\\t"
            case 0x00..<0x20:
                let hex = String(scalar.value, radix: 16)
                out += "\\u" + String(repeating: "0", count: 4 - hex.count) + hex
            default:
                out.unicodeScalars.append(scalar)
            }
        }
        out += "\""
    }

    /// `Number.prototype.toString()` for a value read from JSON. A literal too large for a double reads as
    /// infinity in JavaScript, and `JSON.stringify` prints it as `null`.
    public static func number(_ x: Double) -> String {
        guard x.isFinite else { return "null" }
        if x == 0 { return "0" }
        if x < 0 { return "-" + number(-x) }
        // Swift's description is the shortest decimal that reads back as the same double, as ECMAScript asks.
        let (digits, n) = shortestDigits(x)
        let k = digits.count
        if k <= n && n <= 21 {
            return digits + String(repeating: "0", count: n - k)
        }
        if 0 < n && n <= 21 {
            let i = digits.index(digits.startIndex, offsetBy: n)
            return String(digits[..<i]) + "." + String(digits[i...])
        }
        if -6 < n && n <= 0 {
            return "0." + String(repeating: "0", count: -n) + digits
        }
        let e = n - 1
        let exponent = (e >= 0 ? "+" : "-") + String(abs(e))
        if k == 1 { return digits + "e" + exponent }
        return String(digits.first!) + "." + String(digits.dropFirst()) + "e" + exponent
    }

    /// The digits s and the exponent n of ECMAScript's Number::toString: x = 0.s × 10^n, s with no leading or
    /// trailing zeros.
    static func shortestDigits(_ x: Double) -> (String, Int) {
        let d = x.description // "123.456", "1e-07", "1.5e+300", "100.0"
        var mantissa = Substring(d)
        var exponent = 0
        if let e = d.firstIndex(where: { $0 == "e" || $0 == "E" }) {
            mantissa = d[..<e]
            exponent = Int(d[d.index(after: e)...])!
        }
        var intPart = mantissa
        var fracPart: Substring = ""
        if let dot = mantissa.firstIndex(of: ".") {
            intPart = mantissa[..<dot]
            fracPart = mantissa[mantissa.index(after: dot)...]
        }
        var digits = Array(intPart + fracPart)
        var n = intPart.count + exponent
        while digits.first == "0" { digits.removeFirst(); n -= 1 }
        while digits.last == "0" { digits.removeLast() }
        return (String(digits), n)
    }
}
