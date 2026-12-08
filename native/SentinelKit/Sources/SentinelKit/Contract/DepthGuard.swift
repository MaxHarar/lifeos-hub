import Foundation

/// Refuses a JSON body nested deeper than 32 levels before any reader builds it (ISC-179, SECURITY.md S16).
///
/// A byte scan: brackets inside strings do not count. The structural characters are ASCII, so they can never
/// be part of a multi-byte UTF-8 sequence, and the scan needs no decoding. `JSON.parse` enforces the same
/// limit while it reads; this check lets the client refuse a body without parsing any of it.
public enum DepthGuard {
    public static let limit = 32

    /// The deepest nesting of arrays and objects in `data`, counting only brackets outside strings.
    public static func depth(of data: Data) -> Int {
        var deepest = 0
        var depth = 0
        var inString = false
        var escaped = false
        for b in data {
            if inString {
                if escaped { escaped = false }
                else if b == UInt8(ascii: "\\") { escaped = true }
                else if b == UInt8(ascii: "\"") { inString = false }
                continue
            }
            switch b {
            case UInt8(ascii: "\""): inString = true
            case UInt8(ascii: "{"), UInt8(ascii: "["):
                depth += 1
                if depth > deepest { deepest = depth }
            case UInt8(ascii: "}"), UInt8(ascii: "]"):
                depth -= 1
            default: break
            }
        }
        return deepest
    }

    public static func check(_ data: Data, limit: Int = DepthGuard.limit) throws(DecodeFailure) {
        if depth(of: data) > limit { throw .tooDeep }
    }
}
