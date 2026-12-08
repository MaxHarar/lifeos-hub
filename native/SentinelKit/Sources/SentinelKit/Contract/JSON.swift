import Foundation

/// Why something from the door was refused. It carries fixed words and field names only, never door text,
/// so it can be logged (SECURITY.md S19).
public enum DecodeFailure: Error, Equatable, Sendable {
    /// The body is larger than the reader allows.
    case tooLarge
    /// The body nests arrays or objects deeper than the reader allows (ISC-179).
    case tooDeep
    /// The bytes are not JSON as RFC 8259 defines it. The reason is a fixed phrase.
    case malformed(String)
    /// The JSON is well formed, but this field is missing, of the wrong type, or outside its bounds.
    case field(String)
    /// The item or field uses a name no schema version may ever describe (SECURITY.md S18).
    case reserved(String)
}

/// A JSON number exactly as it was written, and its value.
/// The text is kept because the approval seal compares canonical text byte for byte (PLAN § 2.6).
public struct JSONNumber: Sendable, Hashable {
    public let text: String
    public let value: Double

    /// The value as an integer, when it was written with no fraction and no exponent and fits in an Int.
    public var integer: Int? {
        guard !text.contains(where: { $0 == "." || $0 == "e" || $0 == "E" }) else { return nil }
        return Int(text)
    }
}

/// A JSON object with its keys in the order they were written.
public struct JSONObject: Sendable, Equatable {
    public let keys: [String]
    public let values: [String: JSONValue]

    public init(keys: [String], values: [String: JSONValue]) {
        self.keys = keys
        self.values = values
    }

    public subscript(key: String) -> JSONValue? { values[key] }
}

/// One JSON value. Built only by `JSON.parse`, which enforces the limits below while it reads.
public indirect enum JSONValue: Sendable, Equatable {
    case null
    case bool(Bool)
    case number(JSONNumber)
    case string(String)
    case array([JSONValue])
    case object(JSONObject)
}

/// What the reader accepts.
public struct JSONLimits: Sendable {
    public var maxBytes: Int
    public var maxDepth: Int
    public var allowDuplicateKeys: Bool

    public init(maxBytes: Int, maxDepth: Int, allowDuplicateKeys: Bool) {
        self.maxBytes = maxBytes
        self.maxDepth = maxDepth
        self.allowDuplicateKeys = allowDuplicateKeys
    }

    /// Door responses: at most 16 MiB, 32 levels (ISC-179), no duplicate keys.
    public static let door = JSONLimits(maxBytes: 16 * 1024 * 1024, maxDepth: DepthGuard.limit, allowDuplicateKeys: false)
    /// One stream line: at most 4 MiB (ISC-134), 32 levels, no duplicate keys.
    public static let streamLine = JSONLimits(maxBytes: NDJSONSplitter.maxLine, maxDepth: DepthGuard.limit, allowDuplicateKeys: false)
}

/// A strict RFC 8259 reader.
///
/// Foundation's readers silently keep the last of two equal keys and turn numbers into doubles, and neither can
/// refuse a deep body before building it. The approval seal needs all three (PLAN § 2.6), so the whole app reads
/// door JSON through this one reader: one set of rules for every body.
public enum JSON {
    public static func parse(_ data: Data, limits: JSONLimits = .door) throws(DecodeFailure) -> JSONValue {
        guard data.count <= limits.maxBytes else { throw .tooLarge }
        var reader = Reader(bytes: [UInt8](data), limits: limits)
        return try reader.document()
    }

    public static func parse(_ text: String, limits: JSONLimits = .door) throws(DecodeFailure) -> JSONValue {
        try parse(Data(text.utf8), limits: limits)
    }
}

private struct Reader {
    let bytes: [UInt8]
    let limits: JSONLimits
    var at = 0
    var depth = 0

    init(bytes: [UInt8], limits: JSONLimits) {
        self.bytes = bytes
        self.limits = limits
    }

    mutating func document() throws(DecodeFailure) -> JSONValue {
        skipSpace()
        let v = try value()
        skipSpace()
        guard at == bytes.count else { throw .malformed("text after the value") }
        return v
    }

    mutating func skipSpace() {
        while at < bytes.count {
            switch bytes[at] {
            case 0x20, 0x09, 0x0A, 0x0D: at += 1
            default: return
            }
        }
    }

    mutating func value() throws(DecodeFailure) -> JSONValue {
        guard at < bytes.count else { throw .malformed("unexpected end") }
        switch bytes[at] {
        case UInt8(ascii: "{"): return try object()
        case UInt8(ascii: "["): return try array()
        case UInt8(ascii: "\""): return .string(try string())
        case UInt8(ascii: "t"): try literal("true"); return .bool(true)
        case UInt8(ascii: "f"): try literal("false"); return .bool(false)
        case UInt8(ascii: "n"): try literal("null"); return .null
        case UInt8(ascii: "-"), UInt8(ascii: "0")...UInt8(ascii: "9"): return .number(try number())
        default: throw .malformed("unexpected character")
        }
    }

    mutating func literal(_ word: StaticString) throws(DecodeFailure) {
        let n = word.utf8CodeUnitCount
        guard at + n <= bytes.count else { throw .malformed("unexpected end") }
        let expected = UnsafeBufferPointer(start: word.utf8Start, count: n)
        for i in 0..<n where bytes[at + i] != expected[i] { throw .malformed("bad literal") }
        at += n
    }

    mutating func enter() throws(DecodeFailure) {
        depth += 1
        if depth > limits.maxDepth { throw .tooDeep }
    }

    mutating func object() throws(DecodeFailure) -> JSONValue {
        try enter()
        at += 1
        var keys: [String] = []
        var values: [String: JSONValue] = [:]
        skipSpace()
        if at < bytes.count, bytes[at] == UInt8(ascii: "}") {
            at += 1; depth -= 1
            return .object(JSONObject(keys: [], values: [:]))
        }
        while true {
            skipSpace()
            guard at < bytes.count, bytes[at] == UInt8(ascii: "\"") else { throw .malformed("object key") }
            let key = try string()
            skipSpace()
            guard at < bytes.count, bytes[at] == UInt8(ascii: ":") else { throw .malformed("missing colon") }
            at += 1
            skipSpace()
            let v = try value()
            if values[key] != nil {
                guard limits.allowDuplicateKeys else { throw .malformed("duplicate key") }
            } else {
                keys.append(key)
            }
            values[key] = v
            skipSpace()
            guard at < bytes.count else { throw .malformed("unexpected end") }
            if bytes[at] == UInt8(ascii: ",") { at += 1; continue }
            if bytes[at] == UInt8(ascii: "}") { at += 1; break }
            throw .malformed("object separator")
        }
        depth -= 1
        return .object(JSONObject(keys: keys, values: values))
    }

    mutating func array() throws(DecodeFailure) -> JSONValue {
        try enter()
        at += 1
        var items: [JSONValue] = []
        skipSpace()
        if at < bytes.count, bytes[at] == UInt8(ascii: "]") {
            at += 1; depth -= 1
            return .array([])
        }
        while true {
            skipSpace()
            items.append(try value())
            skipSpace()
            guard at < bytes.count else { throw .malformed("unexpected end") }
            if bytes[at] == UInt8(ascii: ",") { at += 1; continue }
            if bytes[at] == UInt8(ascii: "]") { at += 1; break }
            throw .malformed("array separator")
        }
        depth -= 1
        return .array(items)
    }

    mutating func number() throws(DecodeFailure) -> JSONNumber {
        let start = at
        if bytes[at] == UInt8(ascii: "-") { at += 1 }
        guard at < bytes.count else { throw .malformed("bad number") }
        if bytes[at] == UInt8(ascii: "0") {
            at += 1
        } else if isDigit(bytes[at]) {
            while at < bytes.count, isDigit(bytes[at]) { at += 1 }
        } else {
            throw .malformed("bad number")
        }
        if at < bytes.count, bytes[at] == UInt8(ascii: ".") {
            at += 1
            guard at < bytes.count, isDigit(bytes[at]) else { throw .malformed("bad number") }
            while at < bytes.count, isDigit(bytes[at]) { at += 1 }
        }
        if at < bytes.count, bytes[at] == UInt8(ascii: "e") || bytes[at] == UInt8(ascii: "E") {
            at += 1
            if at < bytes.count, bytes[at] == UInt8(ascii: "+") || bytes[at] == UInt8(ascii: "-") { at += 1 }
            guard at < bytes.count, isDigit(bytes[at]) else { throw .malformed("bad number") }
            while at < bytes.count, isDigit(bytes[at]) { at += 1 }
        }
        let text = String(decoding: bytes[start..<at], as: UTF8.self)
        // A literal too large for a double reads as infinity, as JavaScript reads it.
        guard let value = Double(text) else { throw .malformed("bad number") }
        return JSONNumber(text: text, value: value)
    }

    mutating func string() throws(DecodeFailure) -> String {
        at += 1 // the opening quote
        var out: [UInt8] = []
        var pendingHigh: UInt32? = nil
        func flushHigh(_ out: inout [UInt8], _ pending: inout UInt32?) {
            // A high surrogate with no low partner. JavaScript keeps it; a Swift String cannot, so it becomes U+FFFD.
            if pending != nil { appendScalar(0xFFFD, to: &out); pending = nil }
        }
        while true {
            guard at < bytes.count else { throw .malformed("unterminated string") }
            let b = bytes[at]
            if b == UInt8(ascii: "\"") {
                flushHigh(&out, &pendingHigh)
                at += 1
                break
            }
            if b < 0x20 { throw .malformed("raw control character in string") }
            if b != UInt8(ascii: "\\") {
                flushHigh(&out, &pendingHigh)
                out.append(b)
                at += 1
                continue
            }
            at += 1
            guard at < bytes.count else { throw .malformed("unterminated escape") }
            let e = bytes[at]
            at += 1
            switch e {
            case UInt8(ascii: "\""): flushHigh(&out, &pendingHigh); out.append(0x22)
            case UInt8(ascii: "\\"): flushHigh(&out, &pendingHigh); out.append(0x5C)
            case UInt8(ascii: "/"): flushHigh(&out, &pendingHigh); out.append(0x2F)
            case UInt8(ascii: "b"): flushHigh(&out, &pendingHigh); out.append(0x08)
            case UInt8(ascii: "f"): flushHigh(&out, &pendingHigh); out.append(0x0C)
            case UInt8(ascii: "n"): flushHigh(&out, &pendingHigh); out.append(0x0A)
            case UInt8(ascii: "r"): flushHigh(&out, &pendingHigh); out.append(0x0D)
            case UInt8(ascii: "t"): flushHigh(&out, &pendingHigh); out.append(0x09)
            case UInt8(ascii: "u"):
                guard at + 4 <= bytes.count else { throw .malformed("short unicode escape") }
                var unit: UInt32 = 0
                for i in 0..<4 {
                    guard let h = hexValue(bytes[at + i]) else { throw .malformed("bad unicode escape") }
                    unit = unit << 4 | UInt32(h)
                }
                at += 4
                if (0xD800...0xDBFF).contains(unit) {
                    flushHigh(&out, &pendingHigh)
                    pendingHigh = unit
                } else if (0xDC00...0xDFFF).contains(unit) {
                    if let high = pendingHigh {
                        let scalar = 0x10000 + ((high - 0xD800) << 10) + (unit - 0xDC00)
                        appendScalar(scalar, to: &out)
                        pendingHigh = nil
                    } else {
                        appendScalar(0xFFFD, to: &out) // a lone low surrogate
                    }
                } else {
                    flushHigh(&out, &pendingHigh)
                    appendScalar(unit, to: &out)
                }
            default:
                throw .malformed("bad escape")
            }
        }
        guard let s = String(validating: out, as: UTF8.self) else { throw .malformed("invalid UTF-8") }
        return s
    }
}

@inline(__always) private func isDigit(_ b: UInt8) -> Bool { b >= 0x30 && b <= 0x39 }

@inline(__always) private func hexValue(_ b: UInt8) -> UInt8? {
    switch b {
    case 0x30...0x39: return b - 0x30
    case 0x41...0x46: return b - 0x41 + 10
    case 0x61...0x66: return b - 0x61 + 10
    default: return nil
    }
}

private func appendScalar(_ value: UInt32, to out: inout [UInt8]) {
    let scalar = Unicode.Scalar(value) ?? "\u{FFFD}"
    out.append(contentsOf: Array(String(Character(scalar)).utf8))
}
