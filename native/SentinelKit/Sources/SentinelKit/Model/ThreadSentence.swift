import Foundation

/// The door's own sentences in the thread, read back into what the app draws (AUDIT-DESIGN D6).
///
/// The door writes some rows for the model, not for Max: the question row (`questionRowText` in
/// door/sentinel-ui.ts), his row when he picks an option (`choiceText`), the record after it (`choiceRecordText`)
/// and the alert row (`alertText` in door/alerts.ts). Drawn as written they read 'Max chose option "plan_c" on your
/// question 1.' and "Alert from vigil (high): Backup failed". The app recognises exactly those forms, by the row's
/// role and device as well as its words, and draws typed lines instead. A door row in no known form is never drawn
/// in the door's words by default: it is "From the hub", with Show for its words.
///
/// The forms are checked against the door's own functions by a fixture (test/native-sentence-parity.test.ts writes
/// `thread-sentences.json`; ThreadSentenceTests reads it).
public enum ThreadSentence: Sendable, Equatable {
    /// "Sentinel asked: …": the prompt only; the options are on the question's card.
    case question(prompt: String)
    /// The door's record of his choice, the row after his own: the option's value and its label.
    case choiceRecord(value: String, label: String)
    /// An alert the Mac's monitoring sent: who sent it, how severe, its title and any text under it.
    case alert(source: String, severity: String, title: String, text: String?)
    /// A notice the door wrote for him about his approval keys, shown as written.
    case notice(String)
    /// A door row in no form this app knows.
    case unknown

    /// The door's severities (door/alerts.ts `SEVERITIES`).
    public static let severities = ["critical", "high", "medium", "low", "info"]
    public static let unknownWords = "From the hub"

    /// What a row the door wrote itself (role `system`, no status) is; nil for any other row.
    public static func read(_ row: Row) -> ThreadSentence? {
        guard row.role == .system else { return nil }
        if row.device.lowercased() == RowStyle.alertDevice {
            guard let a = alert(row.text) else { return .unknown }
            return .alert(source: a.source, severity: a.severity, title: a.title, text: a.text)
        }
        guard row.status == nil else { return nil }
        if row.device == "hub", let prompt = questionPrompt(row.text) { return .question(prompt: prompt) }
        if let record = choiceRecord(row.text) { return .choiceRecord(value: record.value, label: record.label) }
        if row.device == "hub", row.text.hasSuffix(noticeEnding) { return .notice(row.text) }
        return .unknown
    }

    /// The label to draw for each of his rows that is a choice, by row id. A row of his counts as a choice only when
    /// the door's record of it follows in the same turn, from the same device, naming the same option, so a message
    /// he typed in the door's words is still drawn as he typed it.
    public static func choiceLabels(_ rows: [Row]) -> [Int: String] {
        var records: [String: (value: String, label: String)] = [:]
        for row in rows {
            if case .choiceRecord(let value, let label)? = read(row) { records["\(row.turn)/\(row.device)"] = (value, label) }
        }
        guard !records.isEmpty else { return [:] }
        var labels: [Int: String] = [:]
        for row in rows where row.role == .user {
            guard let value = choiceValue(row.text), let record = records["\(row.turn)/\(row.device)"], record.value == value else { continue }
            labels[row.id] = record.label
        }
        return labels
    }

    // MARK: The door's forms

    /// door/sentinel-ui.ts `VALUE_RE`: 1 to 24 of a to z, 0 to 9 and underscore.
    static func isOptionValue(_ s: Substring) -> Bool {
        (1...24).contains(s.unicodeScalars.count)
            && s.unicodeScalars.allSatisfy { ("a"..."z").contains($0) || ("0"..."9").contains($0) || $0 == "_" }
    }

    /// door/alerts.ts `SOURCE_RE`: 1 to 40 of a to z, 0 to 9 and hyphen.
    static func isSource(_ s: Substring) -> Bool {
        (1...40).contains(s.unicodeScalars.count)
            && s.unicodeScalars.allSatisfy { ("a"..."z").contains($0) || ("0"..."9").contains($0) || $0 == "-" }
    }

    /// `Max chose option "plan_c" on your question 12.` → "plan_c".
    static func choiceValue(_ text: String) -> String? {
        let head = "Max chose option \"", middle = "\" on your question "
        guard text.hasPrefix(head), text.hasSuffix(".") else { return nil }
        let start = text.index(text.startIndex, offsetBy: head.count)
        guard let m = text.range(of: middle, range: start..<text.endIndex) else { return nil }
        let end = text.index(before: text.endIndex)
        guard m.upperBound <= end else { return nil }
        let value = text[start..<m.lowerBound], id = text[m.upperBound..<end]
        guard isOptionValue(value), !id.isEmpty, id.unicodeScalars.allSatisfy({ ("0"..."9").contains($0) }) else { return nil }
        return String(value)
    }

    /// `Max chose option "plan_c" on Sentinel's question. Sentinel's offer read: "Plan C"` → ("plan_c", "Plan C").
    static func choiceRecord(_ text: String) -> (value: String, label: String)? {
        let head = "Max chose option \"", middle = "\" on Sentinel's question. Sentinel's offer read: \""
        guard text.hasPrefix(head), text.hasSuffix("\"") else { return nil }
        let start = text.index(text.startIndex, offsetBy: head.count)
        guard let m = text.range(of: middle, range: start..<text.endIndex), m.upperBound < text.endIndex else { return nil }
        let value = text[start..<m.lowerBound], label = text[m.upperBound..<text.index(before: text.endIndex)]
        // door/sentinel-ui.ts: a label is 1 to 40 characters on one line, not all spaces.
        guard isOptionValue(value), (1...40).contains(label.unicodeScalars.count), !label.contains(where: \.isNewline),
              !label.allSatisfy(\.isWhitespace) else { return nil }
        return (String(value), String(label))
    }

    /// `Sentinel asked: Which plan?\nOptions offered: "Plan A" (plan_a), …` → "Which plan?". Labels are one line, so
    /// the last "Options offered" line is the door's, whatever the prompt says.
    static func questionPrompt(_ text: String) -> String? {
        let head = "Sentinel asked: ", tail = "\nOptions offered: "
        guard text.hasPrefix(head) else { return nil }
        let start = text.index(text.startIndex, offsetBy: head.count)
        guard let t = text.range(of: tail, options: .backwards, range: start..<text.endIndex) else { return nil }
        let prompt = text[start..<t.lowerBound].trimmingCharacters(in: .whitespacesAndNewlines)
        return prompt.isEmpty ? nil : prompt
    }

    /// `Alert from vigil (high): Backup failed\n\nThe 2 AM run stopped.` → its four parts. The source has no spaces
    /// and the title no line breaks (door/alerts.ts), so neither can be confused with what follows them.
    static func alert(_ text: String) -> (source: String, severity: String, title: String, text: String?)? {
        let head = "Alert from "
        guard text.hasPrefix(head) else { return nil }
        let rest = text.dropFirst(head.count)
        guard let space = rest.firstIndex(of: " ") else { return nil }
        let source = rest[rest.startIndex..<space]
        guard isSource(source) else { return nil }
        let tagged = rest[rest.index(after: space)...]
        guard let severity = severities.first(where: { tagged.hasPrefix("(\($0)): ") }) else { return nil }
        let body = tagged.dropFirst("(\(severity)): ".count)
        let title: Substring, more: Substring
        if let gap = body.range(of: "\n\n") {
            title = body[body.startIndex..<gap.lowerBound]
            more = body[gap.upperBound...]
        } else {
            title = body
            more = ""
        }
        let cleanTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanTitle.isEmpty, !cleanTitle.contains(where: \.isNewline) else { return nil }
        let cleanMore = more.trimmingCharacters(in: .whitespacesAndNewlines)
        return (String(source), severity, cleanTitle, cleanMore.isEmpty ? nil : cleanMore)
    }

    /// How the door's security notices to him end (door/door.ts: a key added, a setup window shut after wrong codes).
    static let noticeEnding = "If that was not you, tell Sentinel from the terminal."
}

/// The one quiet line a system row draws as in the conversation, and what Show opens under it.
public struct EventWords: Sendable, Equatable {
    /// The line's words; the time is added where it is drawn.
    public let words: String
    /// What Show opens: the exact action of an approval, or the words of a door row this app does not know.
    public let detail: String?

    public init(words: String, detail: String?) {
        self.words = words
        self.detail = detail
    }

    public static func of(_ row: Row) -> EventWords {
        switch row.status {
        case .approval?: return EventWords(words: DeviceName.eventText(row), detail: row.text)
        case .approved?, .denied?, .expired?, .stopped?: return EventWords(words: DeviceName.eventText(row), detail: nil)
        // The door's own words to him about a turn that failed or was cut short (door/door.ts, door/thread.ts).
        case .error?, .interrupted?: return EventWords(words: row.text, detail: nil)
        case .other?: return EventWords(words: ThreadSentence.unknownWords, detail: row.text)
        case nil: break
        }
        switch ThreadSentence.read(row) {
        case .question(let prompt)?: return EventWords(words: "Sentinel asked: \(prompt)", detail: nil)
        case .choiceRecord(_, let label)?: return EventWords(words: "You chose \(label)", detail: nil)
        case .notice(let text)?: return EventWords(words: text, detail: nil)
        case .alert?, .unknown?, nil: return EventWords(words: ThreadSentence.unknownWords, detail: row.text)
        }
    }
}
