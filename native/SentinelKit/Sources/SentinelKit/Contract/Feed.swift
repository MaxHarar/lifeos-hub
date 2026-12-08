import Foundation

/// The kinds the app draws (PLAN § 2.2). Anything else is one plain line with no controls (ISC-137).
public enum CardKind: Sendable, Equatable, Hashable {
    case reply, interrupted, error, approval, brief, alert
    /// The thesis slice. Known only while the door names `questions` (A11); otherwise it reads as unknown.
    case question
    case unknown(String)

    public init(raw: String) {
        switch raw {
        case "reply": self = .reply
        case "interrupted": self = .interrupted
        case "error": self = .error
        case "approval": self = .approval
        case "brief": self = .brief
        case "alert": self = .alert
        case "question": self = .question
        default: self = .unknown(raw)
        }
    }

    public var isUnknown: Bool { if case .unknown = self { return true } else { return false } }
}

/// Who raised a card (A11). Absent means the door.
public enum Origin: String, Sendable { case door, sentinel }

/// The approval card's typed fields, written by the door from the paused tool call itself (door/feed.ts `Item.approval`).
public struct ApprovalCard: Sendable, Equatable {
    public let id: Int
    public let tool: String
    /// The door's words for the action, tokens already in place (ISC-79), every input field named once A2 is deployed.
    public let detail: String
    public let hash: ActionHash
    public let expires: Date
    public let lines: Int
    public let chars: Int
    /// A2: the door's labels. Absent today. No label never means safe.
    public let risk: [String]?
    /// A2: the canonical input text the hash covers; absent above 6,000 characters.
    public let input: String?

    /// The door refuses a card whose text is longer than this (door/approvals.ts `DETAIL_LIMIT`).
    public static let detailLimit = 6000

    init(json: JSONValue) throws(DecodeFailure) {
        let f = try Fields(json, "approval")
        id = try f.int("id", min: 1)
        let t = try f.string("tool", maxScalars: 128, allowEmpty: false)
        guard t.unicodeScalars.allSatisfy({ $0.value > 0x20 && $0.value < 0x7F }) else { throw .field("approval.tool") }
        tool = t
        detail = try f.string("detail", maxScalars: ApprovalCard.detailLimit)
        guard let h = ActionHash(hex: try f.string("hash", maxScalars: 64)) else { throw .field("approval.hash") }
        hash = h
        expires = try f.date("expires")
        lines = try f.int("lines", min: 1, max: 1_000_000)
        chars = try f.int("chars", max: 100_000_000)
        risk = try f.optionalProseList("risk", maxCount: 16, maxScalars: 80)
        input = try f.optionalString("input", maxScalars: ApprovalCard.detailLimit)
    }

    public init(id: Int, tool: String, detail: String, hash: ActionHash, expires: Date, lines: Int, chars: Int,
                risk: [String]? = nil, input: String? = nil) {
        self.id = id
        self.tool = tool
        self.detail = detail
        self.hash = hash
        self.expires = expires
        self.lines = lines
        self.chars = chars
        self.risk = risk
        self.input = input
    }
}

/// One option on a "Your call" card (THESIS § 5.4).
public struct QuestionOption: Sendable, Equatable {
    /// 1 to 24 of a to z, 0 to 9 and underscore, checked again here.
    public let value: String
    /// At most 40 characters, drawn with `Text(verbatim:)`.
    public let label: String

    init(json: JSONValue) throws(DecodeFailure) {
        let f = try Fields(json, "option")
        let v = try f.string("value", maxScalars: 24, allowEmpty: false)
        guard v.unicodeScalars.allSatisfy({ ("a"..."z").contains($0) || ("0"..."9").contains($0) || $0 == "_" }) else {
            throw .field("option.value")
        }
        value = v
        label = try f.prose("label", maxScalars: 40, allowEmpty: false)
    }
}

/// A question Sentinel raised (A11): never shaped like an approval.
public struct QuestionCard: Sendable, Equatable {
    public let prompt: String
    public let options: [QuestionOption]
    public let words: Bool
    public let expires: Date

    init(json: JSONValue) throws(DecodeFailure) {
        let f = try Fields(json, "question")
        prompt = try f.prose("prompt", maxScalars: 280, allowEmpty: false)
        let raw = try f.array("options", maxCount: 4)
        guard raw.count >= 2 else { throw .field("question.options") }
        var options: [QuestionOption] = []
        for o in raw { options.append(try QuestionOption(json: o)) }
        guard Set(options.map(\.value)).count == options.count else { throw .field("question.options") }
        self.options = options
        words = try f.bool("words")
        expires = try f.date("expires")
    }
}

/// One card in the feed.
public struct FeedItem: Sendable, Equatable, Identifiable {
    public let id: Int
    public let ts: Date
    public let kind: CardKind
    public let turn: Int
    public let rowID: Int
    /// At most 140 characters after the door's `excerpt()`.
    public let title: String
    public let origin: Origin
    public let outside: [String]?
    public let approval: ApprovalCard?
    public let question: QuestionCard?

    /// A card read whole, or a refusal naming the field. The catalog decoder turns a refusal into the unknown line.
    init(json: JSONValue, questionsOn: Bool) throws(DecodeFailure) {
        let f = try Fields(json, "item")
        id = try f.int("id", min: 1)
        ts = try f.date("ts")
        let rawKind = try f.string("kind", maxScalars: 64, allowEmpty: false)
        // A kind the app does not draw is shown as one plain line, so its name is drawn as words too.
        var k = CardKind(raw: rawKind)
        if case .unknown = k { k = .unknown(VisibleText.prose(rawKind)) }
        if k == .question && !questionsOn { k = .unknown(rawKind) }
        kind = k
        turn = try f.int("turn")
        rowID = try f.int("row_id")
        title = try f.prose("title", maxScalars: 140)
        if let o = try f.optionalString("origin", maxScalars: 16) {
            guard let parsed = Origin(rawValue: o) else { throw .field("origin") }
            origin = parsed
        } else {
            origin = .door
        }
        outside = try f.optionalProseList("outside", maxCount: 8, maxScalars: 16)
        // A card carries exactly the typed parts its kind owns: an approval only on an approval card,
        // a question only on a question card raised by Sentinel.
        if let a = try f.nested("approval") {
            guard k == .approval else { throw .field("approval") }
            approval = try ApprovalCard(json: .object(a.object))
        } else {
            guard k != .approval else { throw .field("approval") }
            approval = nil
        }
        if let q = try f.nested("question") {
            guard k == .question, origin == .sentinel else { throw .field("question") }
            question = try QuestionCard(json: .object(q.object))
        } else {
            guard k != .question else { throw .field("question") }
            question = nil
        }
    }

    /// The unknown-kind line: an id to list it by, its kind name to show in mono, and nothing that acts.
    init(unknownAt index: Int, json: JSONValue, name: String) {
        var readableID: Int? = nil
        var readableTS: Date? = nil
        if case .object(let o) = json {
            if case .number(let n)? = o["id"], let i = n.integer, i > 0 { readableID = i }
            if case .string(let s)? = o["ts"] { readableTS = DoorDate.parse(s) }
        }
        id = readableID ?? -(index + 1)
        ts = readableTS ?? .distantPast
        kind = .unknown(name)
        turn = 0
        rowID = 0
        title = ""
        origin = .door
        outside = nil
        approval = nil
        question = nil
    }

    public init(id: Int, ts: Date, kind: CardKind, turn: Int, rowID: Int, title: String, origin: Origin = .door,
                outside: [String]? = nil, approval: ApprovalCard? = nil, question: QuestionCard? = nil) {
        self.id = id
        self.ts = ts
        self.kind = kind
        self.turn = turn
        self.rowID = rowID
        self.title = title
        self.origin = origin
        self.outside = outside
        self.approval = approval
        self.question = question
    }
}

/// The newest reply in the thread, for "Last finished".
public struct LastFinished: Sendable, Equatable {
    public let rowID: Int
    public let ts: Date
    public let title: String

    init(json: JSONValue) throws(DecodeFailure) {
        let f = try Fields(json, "last_finished")
        rowID = try f.int("row_id", min: 1)
        ts = try f.date("ts")
        title = try f.prose("title", maxScalars: 140)
    }
}

/// `GET /feed`.
public struct Feed: Sendable, Equatable {
    public let items: [FeedItem]
    public let lastFinished: LastFinished?
    /// A11: Sentinel cards the caps held back in the last hour.
    public let held: Int?

    public init(items: [FeedItem], lastFinished: LastFinished?, held: Int?) {
        self.items = items
        self.lastFinished = lastFinished
        self.held = held
    }
}
