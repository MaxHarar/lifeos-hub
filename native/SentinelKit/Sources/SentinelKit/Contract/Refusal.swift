import Foundation

/// A refusal from the door. Both body shapes it uses are read (PLAN § 2.3):
/// `{"error":{"code","message"}}` from `refuse()`, and `{"error":"identity_unavailable"}` on the identity 503.
public enum DoorRefusal: Sendable, Equatable, Error {
    case coded(status: Int, code: String, message: String)
    case bare(status: Int, code: String)
    /// A status the app did not expect, with a body it could not read.
    case unreadable(status: Int)

    public var status: Int {
        switch self {
        case .coded(let s, _, _), .bare(let s, _), .unreadable(let s): return s
        }
    }

    public var code: String {
        switch self {
        case .coded(_, let c, _), .bare(_, let c): return c
        case .unreadable: return ""
        }
    }

    /// The door's own sentence, when it sent one. Shown with `Text(verbatim:)` only.
    public var message: String? {
        if case .coded(_, _, let m) = self, !m.isEmpty { return m }
        return nil
    }

    public static func decode(status: Int, body: Data) -> DoorRefusal {
        guard let json = try? JSON.parse(body, limits: JSONLimits(maxBytes: 64 * 1024, maxDepth: 4, allowDuplicateKeys: false)),
              case .object(let o) = json else { return .unreadable(status: status) }
        switch o["error"] {
        case .object(let e)?:
            guard case .string(let code)? = e["code"], isCode(code) else { return .unreadable(status: status) }
            var message = ""
            if case .string(let m)? = e["message"], m.unicodeScalars.count <= 1_000 { message = m }
            return .coded(status: status, code: code, message: message)
        case .string(let code)?:
            return isCode(code) ? .bare(status: status, code: code) : .unreadable(status: status)
        default:
            return .unreadable(status: status)
        }
    }

    /// Codes are the door's own identifiers: lowercase letters, digits and underscores, at most 64.
    static func isCode(_ s: String) -> Bool {
        let u = s.unicodeScalars
        return (1...64).contains(u.count) && u.allSatisfy { ("a"..."z").contains($0) || ("0"..."9").contains($0) || $0 == "_" }
    }
}
