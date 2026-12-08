import Foundation

/// How an approval card closed (door/approvals.ts `Outcome`).
public enum ApprovalOutcome: Sendable, Equatable {
    case approved, denied, expired
    case other(String)

    init(raw: String) {
        switch raw {
        case "approved": self = .approved
        case "denied": self = .denied
        case "expired": self = .expired
        default: self = .other(raw)
        }
    }
}

/// A failure code from the door's `error` event ("stopped", "credential", "run_failed", "door_failed", ...).
public struct StreamErrorCode: RawRepresentable, Sendable, Hashable {
    public let rawValue: String
    public init(rawValue: String) { self.rawValue = rawValue }

    public static let stopped = StreamErrorCode(rawValue: "stopped")
    public static let credential = StreamErrorCode(rawValue: "credential")
}

/// One line of the `POST /ask` stream (door.ts `ask()`, `runTurn()`, the approval hooks and the duplicate line).
public enum StreamEvent: Sendable, Equatable {
    case accepted(id: Int, turn: Int, threadID: String, clientID: String?)
    case queued(ahead: Int)
    case delta(String)
    case boundary
    case activity(tool: String)
    case approval(id: Int, turn: Int)
    case approvalClosed(id: Int, outcome: ApprovalOutcome)
    case tick
    case done(id: Int, replyID: Int, turn: Int, threadID: String, focus: Focus?)
    /// The door's `error` event.
    case failed(code: StreamErrorCode, message: String, id: Int?, replyID: Int?, turn: Int?, threadID: String?)
    case duplicate(id: Int, turn: Int)
    /// A type this build does not know. Skipped (ISC-138).
    case unknown(type: String)
    /// A type this build knows, with fields it cannot read. Skipped like an unknown type; if it was the turn's end,
    /// the stream closes without one and the turn is followed through the thread instead.
    case malformed(type: String)

    /// One line, without its newline. A line that is not a JSON object with a string `type` is `.malformed("")`.
    public static func decode(line: Data) -> StreamEvent {
        guard let json = try? JSON.parse(line, limits: .streamLine),
              case .object(let o) = json, case .string(let type)? = o["type"] else { return .malformed(type: "") }
        do {
            return try decode(type: type, json: json)
        } catch {
            return .malformed(type: String(type.prefix(64)))
        }
    }

    static func decode(type: String, json: JSONValue) throws(DecodeFailure) -> StreamEvent {
        let f = try Fields(json, "event")
        switch type {
        case "accepted":
            let cid = try f.optionalString("client_id", maxScalars: 64)
            if let cid, !ClientID.isValid(cid) { throw .field("client_id") }
            return .accepted(id: try f.int("id", min: 1), turn: try f.int("turn", min: 1),
                             threadID: try ThreadID.validate(try f.string("thread_id", maxScalars: 64, allowEmpty: false), field: "thread_id"),
                             clientID: cid)
        case "queued":
            return .queued(ahead: try f.int("ahead", max: 10_000))
        case "delta":
            return .delta(try f.prose("text", maxScalars: NDJSONSplitter.maxLine))
        case "boundary":
            return .boundary
        case "activity":
            return .activity(tool: try f.prose("tool", maxScalars: 64))
        case "approval":
            return .approval(id: try f.int("id", min: 1), turn: try f.int("turn"))
        case "approval_closed":
            return .approvalClosed(id: try f.int("id", min: 1), outcome: ApprovalOutcome(raw: try f.string("outcome", maxScalars: 32)))
        case "tick":
            return .tick
        case "done":
            var focus: Focus? = nil
            if let nf = try f.nested("focus") { focus = try Focus(json: .object(nf.object)) }
            return .done(id: try f.int("id", min: 1), replyID: try f.int("reply_id", min: 1), turn: try f.int("turn", min: 1),
                         threadID: try ThreadID.validate(try f.string("thread_id", maxScalars: 64, allowEmpty: false), field: "thread_id"),
                         focus: focus)
        case "error":
            let code = try f.string("code", maxScalars: 64, allowEmpty: false)
            var thread: String? = nil
            if let t = try f.optionalString("thread_id", maxScalars: 64) { thread = try ThreadID.validate(t, field: "thread_id") }
            return .failed(code: StreamErrorCode(rawValue: code), message: try f.prose("message", maxScalars: 4_000),
                           id: try f.optionalInt("id", min: 1), replyID: try f.optionalInt("reply_id", min: 1),
                           turn: try f.optionalInt("turn"), threadID: thread)
        case "duplicate":
            return .duplicate(id: try f.int("id", min: 1), turn: try f.int("turn", min: 1))
        default:
            return .unknown(type: String(type.prefix(64)))
        }
    }
}
