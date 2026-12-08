import Foundation

/// The device id pattern the door accepts for `client_id` (door.ts `CLIENT_ID`).
public enum ClientID {
    public static func isValid(_ s: String) -> Bool {
        let scalars = s.unicodeScalars
        guard (1...64).contains(scalars.count) else { return false }
        return scalars.allSatisfy { c in
            ("a"..."z").contains(c) || ("A"..."Z").contains(c) || ("0"..."9").contains(c) || c == "-" || c == "_"
        }
    }
}

/// Why a turn has no ordinary reply, or a step in an approval (door/thread.ts `RowStatus`).
/// A value this build does not know is kept as `.other`, never treated as one it does.
public enum RowStatus: Sendable, Equatable {
    case interrupted, error, approval, approved, denied, expired, stopped
    case other(String)

    init(raw: String) {
        switch raw {
        case "interrupted": self = .interrupted
        case "error": self = .error
        case "approval": self = .approval
        case "approved": self = .approved
        case "denied": self = .denied
        case "expired": self = .expired
        case "stopped": self = .stopped
        default: self = .other(raw)
        }
    }
}

/// A reply's offer of the task it is about (A10). Opened only by the rule of PLAN § 2.2.
public struct Focus: Sendable, Equatable {
    public enum Target: String, Sendable { case card, row }
    public let target: Target
    public let id: Int

    public init(target: Target, id: Int) {
        self.target = target
        self.id = id
    }

    init(json: JSONValue) throws(DecodeFailure) {
        let f = try Fields(json, "focus")
        guard let t = Target(rawValue: try f.string("target", maxScalars: 8)) else { throw .field("focus.target") }
        target = t
        id = try f.int("id", min: 1)
    }
}

/// One thread row (door/thread.ts `Row`).
public struct Row: Sendable, Equatable, Identifiable {
    public enum Role: String, Sendable { case user, assistant, system }

    /// The longest row text the app will hold. A reply over 64 KB draws its start and Show All (ISC-179);
    /// a row over 4 MiB is refused like a stream line of that size (ISC-134).
    public static let maxText = 4 * 1024 * 1024

    public let id: Int
    public let ts: Date
    public let role: Role
    /// Shown only through its device name (ISC-103). Rows from `vigil` draw as alerts (ISC-217).
    public let device: String
    /// 0 on rows the door writes itself.
    public let turn: Int
    public let text: String
    public let status: RowStatus?
    public let code: String?
    public let clientID: String?
    public let focus: Focus?

    public init(json: JSONValue) throws(DecodeFailure) {
        let f = try Fields(json, "row")
        id = try f.int("id", min: 1)
        ts = try f.date("ts")
        guard let r = Role(rawValue: try f.string("role", maxScalars: 16)) else { throw .field("role") }
        role = r
        device = try f.string("device", maxScalars: 64)
        turn = try f.int("turn")
        text = try f.prose("text", maxScalars: Row.maxText)
        // Tokens lengthen a row; one that grew past what the app holds is refused like an oversize row (ISC-134).
        guard text.unicodeScalars.count <= Row.maxText else { throw .field("text") }
        status = try f.optionalString("status", maxScalars: 32).map(RowStatus.init(raw:))
        code = try f.optionalString("code", maxScalars: 64)
        let cid = try f.optionalString("client_id", maxScalars: 64)
        if let cid, !ClientID.isValid(cid) { throw .field("client_id") }
        clientID = cid
        if let nf = try f.nested("focus") { focus = try Focus(json: .object(nf.object)) } else { focus = nil }
    }

    public init(id: Int, ts: Date, role: Role, device: String, turn: Int, text: String, status: RowStatus? = nil,
                code: String? = nil, clientID: String? = nil, focus: Focus? = nil) {
        self.id = id
        self.ts = ts
        self.role = role
        self.device = device
        self.turn = turn
        self.text = text
        self.status = status
        self.code = code
        self.clientID = clientID
        self.focus = focus
    }
}

/// `GET /thread?tail=`, `?since=` or `?before=&limit=`.
/// Rows are judged one by one: a row that fails to decode is left out and its id, when readable, is kept in
/// `skippedIDs`, so a bad row never fails the page and never stalls `since` (the same rule as feed items, § 2.5).
public struct ThreadPage: Sendable, Equatable {
    public let threadID: String
    public let rows: [Row]
    public let skippedIDs: [Int]

    public init(json: JSONValue) throws(DecodeFailure) {
        let f = try Fields(json, "thread")
        threadID = try ThreadID.validate(try f.string("thread_id", maxScalars: 64, allowEmpty: false), field: "thread_id")
        var rows: [Row] = []
        var skipped: [Int] = []
        for v in try f.array("rows", maxCount: 5_000) {
            do {
                rows.append(try Row(json: v))
            } catch {
                if case .object(let o) = v, case .number(let n)? = o["id"], let id = n.integer, id > 0 { skipped.append(id) }
            }
        }
        self.rows = rows
        self.skippedIDs = skipped
    }

    /// The newest row id the page accounts for, read or skipped: where the next `since` starts.
    public var lastID: Int? { (rows.map(\.id) + skippedIDs).max() }
}
