import Foundation

/// The reply being written, as the stream has described it so far: the web's `Live` and `step()` (app/logic.ts),
/// plus the native updates for a detached turn, a recovered row and a failed send (PLAN § 4.3).
public struct LiveTurn: Sendable, Equatable {
    public enum Phase: Sendable, Equatable {
        case sending, queued, thinking, working, writing, detached, done, failed
    }

    public private(set) var phase: Phase = .sending
    public private(set) var text = ""
    public private(set) var ahead = 0
    public private(set) var tool: String?
    public private(set) var turn: Int?
    public private(set) var rowID: Int?
    public private(set) var replyID: Int?
    public private(set) var error: (code: String, message: String)?
    public private(set) var failure: DoorFailure?
    public private(set) var acceptedClientID: String?
    public private(set) var focus: Focus?
    /// The stored row that replaced the streamed text, once.
    public private(set) var recoveredRowID: Int?

    public init() {}

    public static func == (a: LiveTurn, b: LiveTurn) -> Bool {
        a.phase == b.phase && a.text == b.text && a.ahead == b.ahead && a.tool == b.tool && a.turn == b.turn
            && a.rowID == b.rowID && a.replyID == b.replyID && a.error?.code == b.error?.code
            && a.error?.message == b.error?.message && a.failure == b.failure && a.recoveredRowID == b.recoveredRowID
    }

    var terminal: Bool { phase == .done || phase == .failed }

    public mutating func apply(_ update: TurnUpdate) {
        switch update {
        case .event(let e): step(e)
        case .detached:
            if !terminal { phase = .detached }
        case .recovered(let row):
            // The stored row replaces whatever was streamed, exactly once.
            guard recoveredRowID == nil else { return }
            recoveredRowID = row.id
            replyID = row.id
            text = row.text
            if row.role == .assistant {
                phase = .done
            } else {
                phase = .failed
                error = (row.code ?? (row.status == .stopped ? "stopped" : "error"), row.text)
            }
            focus = row.focus
        case .failed(let f):
            failure = f
            phase = .failed
        }
    }

    /// The web's `step`.
    public mutating func step(_ e: StreamEvent) {
        switch e {
        case .accepted(let id, let turn, _, let clientID):
            self.turn = turn
            rowID = id
            acceptedClientID = clientID
            if phase == .sending { phase = .thinking }
        case .duplicate(let id, let turn):
            self.turn = turn
            rowID = id
            phase = .detached
        case .queued(let n):
            if !terminal { phase = .queued; ahead = n }
        case .activity(let t):
            if !terminal { phase = .working; tool = t }
        case .delta(let t):
            if !terminal { phase = .writing; tool = nil; text += t }
        case .boundary:
            // A new message of the same reply: everything shown stays, and the next one starts after a blank line.
            if !terminal, !text.isEmpty, !text.hasSuffix("\n\n") {
                if text.hasSuffix("\n") { text += "\n" } else { text += "\n\n" }
            }
        case .done(_, let reply, _, _, let f):
            phase = .done
            replyID = reply
            focus = f
        case .failed(let code, let message, _, let reply, _, _):
            phase = .failed
            error = (code.rawValue, message)
            replyID = reply
        default:
            break // tick, approval, approval_closed, unknown and malformed lines: liveness and side effects only
        }
    }

    /// The stored reply joins the streamed messages with a blank line; the bubble must end with the same words.
    public var streamedText: String {
        var t = text
        while let last = t.unicodeScalars.last, Markdown.isSpace(UInt16(truncatingIfNeeded: last.value)), last.value <= 0xFFFF {
            t.unicodeScalars.removeLast()
        }
        return t
    }

    static let toolWords: [String: String] = [
        "Bash": "Running a command", "Read": "Reading a file", "Edit": "Editing a file", "MultiEdit": "Editing a file",
        "Write": "Editing a file", "NotebookEdit": "Editing a file", "WebSearch": "Searching the web", "WebFetch": "Reading a page",
    ]

    /// The native conversation's live line: the web's words, and "Writing" while the reply streams, where the web
    /// shows nothing because its streaming bubble says it (AUDIT-DESIGN D15).
    public func lineStatus(awaitingApproval: Bool = false) -> String {
        let words = status(awaitingApproval: awaitingApproval)
        return words.isEmpty && phase == .writing ? "Writing" : words
    }

    /// The words on the live bubble (the web's `liveStatus`, ISC-102), plus the approval wait DESIGN.md adds.
    public func status(awaitingApproval: Bool = false) -> String {
        if awaitingApproval && !terminal { return "Waiting for your approval" }
        switch phase {
        case .sending: return "Sending"
        case .queued: return ahead > 0 ? "Waiting behind \(ahead)" : "Up next"
        case .thinking: return "Thinking"
        case .working:
            if let t = tool, let w = Self.toolWords[t] { return "Working: \(w)" }
            return "Working"
        case .writing, .done: return ""
        case .detached: return "Still working on the hub"
        case .failed: return error?.code == "stopped" ? "Stopped" : "Failed"
        }
    }
}
