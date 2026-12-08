import Foundation

/// Does the card show the action exactly? (PLAN § 2.6, ATTACK X3, ISC-207.)
///
/// The hash covers the whole input and an approved card runs the whole input, so the card must show all of it.
/// PLAN § 2.6 asks only that every top-level key be drawn by its tool's lines or named under "Also set by
/// Sentinel:". This check is stricter, and so covers that rule: the app draws the card itself from the input, the
/// way door/approvals.ts `describe()` does, and the card's detail must be that drawing byte for byte. The one line
/// the app cannot draw is Write's line about the path on the hub, which must be one of the door's four sentences.
/// A tool the door has no lines for is shown as the input's JSON; that JSON, read back, must be the input.
///
/// Byte for byte means Unicode scalars, not Swift's `==`, which treats "é" and "e" plus a combining accent as
/// equal and matches whole grapheme clusters. A false refusal is safe; a false pass is not.
public enum ApprovalCoverage {
    public enum Result: Sendable, Equatable {
        case covered
        /// The card is not the drawing of this action. The card is judged whole, so every top-level key is named,
        /// sorted: none of them is known to be shown as it will run.
        case leavesOut([String])
    }

    public static let alsoSetHeader = "Also set by Sentinel:"
    public static let unchecked = "Sentinel's words, not checked:"

    /// The type a known tool's own lines need for a key (door/approvals.ts `OWN_KEYS`). A key that is not here,
    /// or that has another type, is listed under "Also set by Sentinel:".
    enum Kind: Sendable {
        case string, boolean
    }

    static let ownKeys: [String: [String: Kind]] = [
        "Bash": ["command": .string, "description": .string],
        "Write": ["file_path": .string, "content": .string],
        "Edit": ["file_path": .string, "old_string": .string, "new_string": .string, "replace_all": .boolean],
        "WebFetch": ["url": .string, "prompt": .string],
        "WebSearch": ["query": .string],
    ]

    /// Write's line about the path, door/approvals.ts `writeFacts()`. The app draws this one in its place and then
    /// accepts any of the four.
    static let unknownFacts = "The hub could not check whether this file already exists."

    public static func check(tool: String, input: JSONObject, detail: String) -> Result {
        let shown: Bool
        if let own = ownKeys[tool] {
            shown = tool == "Write" ? writeShown(own: own, input: input, detail: detail)
                : same(detail, VisibleText.exact(drawing(tool: tool, own: own, input: input, facts: "")))
        } else {
            shown = jsonShown(tool: tool, input: input, detail: detail)
        }
        return shown ? .covered : .leavesOut(input.keys.sorted(by: Canonical.utf16Less))
    }

    /// The door's text for a known tool, before `visible()`: the tool's own lines, then every other key.
    static func drawing(tool: String, own: [String: Kind], input: JSONObject, facts: String) -> String {
        func s(_ key: String) -> String {
            if case .string(let value)? = input[key] { return value }
            return ""
        }
        func said(_ key: String) -> String { s(key).isEmpty ? "" : "\n" + unchecked + "\n" + s(key) }
        var text: String
        switch tool {
        case "Bash":
            text = "Run this command:\n" + s("command") + said("description")
        case "Write":
            text = "Write the file " + s("file_path") + "\n" + facts + "\nNew content, \(s("content").unicodeScalars.count) characters:\n"
                + s("content")
        case "Edit":
            var every = false
            if case .bool(true)? = input["replace_all"] { every = true }
            text = "Edit the file " + s("file_path") + "\n"
                + (every ? "Every occurrence will be replaced." : "One occurrence will be replaced.")
                + "\nReplace:\n" + s("old_string") + "\nWith:\n" + s("new_string")
        case "WebFetch":
            text = "Fetch this address:\n" + s("url") + said("prompt")
        default:
            text = "Search the web for:\n" + s("query")
        }
        let also = input.keys.filter { key in
            switch (own[key], input[key]) {
            case (.string?, .string?), (.boolean?, .bool?): return false
            default: return true
            }
        }.sorted(by: Canonical.utf16Less)
        if !also.isEmpty {
            text += "\n" + alsoSetHeader + "\n" + also.map { printKey($0) + ": " + Canonical.text(input[$0]!) }.joined(separator: "\n")
        }
        return text
    }

    /// Write: the drawing with the facts line left open. That line is never blank and holds no hidden character,
    /// so `visible()` leaves it whole and folds nothing across it: the drawing splits into the part before it and the
    /// part after it, and the card must be the first, one of the four sentences, then the second.
    static func writeShown(own: [String: Kind], input: JSONObject, detail: String) -> Bool {
        var path = ""
        if case .string(let p)? = input["file_path"] { path = p }
        let whole = Array(VisibleText.exact(drawing(tool: "Write", own: own, input: input, facts: unknownFacts)).utf8)
        let upTo = Array(VisibleText.exact("Write the file " + path + "\n" + unknownFacts).utf8)
        let factsBytes = unknownFacts.utf8.count
        guard upTo.count >= factsBytes, whole.count >= upTo.count, whole.starts(with: upTo) else { return false }
        let before = whole[..<(upTo.count - factsBytes)]
        let after = whole[upTo.count...]
        let card = Array(detail.utf8)
        guard card.count >= before.count + after.count, card.starts(with: before),
              card[(card.count - after.count)...].elementsEqual(after) else { return false }
        let line = String(decoding: card[before.count..<(card.count - after.count)], as: UTF8.self)
        return isWriteFacts(line)
    }

    /// The door's four sentences about a path, door/approvals.ts `writeFacts()`.
    static func isWriteFacts(_ line: String) -> Bool {
        for fixed in ["This creates a new file.", "That path is a folder, so this write will fail.", unknownFacts] where same(line, fixed) {
            return true
        }
        let head = Array("This overwrites an existing file of ".utf8), tail = Array(" bytes.".utf8)
        let bytes = Array(line.utf8)
        guard bytes.count > head.count + tail.count, bytes.starts(with: head), bytes.suffix(tail.count).elementsEqual(tail) else {
            return false
        }
        let digits = bytes[head.count..<(bytes.count - tail.count)]
        return digits.count <= 16 && digits.allSatisfy { $0 >= 0x30 && $0 <= 0x39 } && (digits.count == 1 || digits.first != 0x30)
    }

    /// Any other tool: the door prints `JSON.stringify(input, null, 2)` under "Use the tool <name> with:". The key
    /// order there is the model's, which the canonical input no longer holds, so the JSON is read back instead: with
    /// every hidden-character token turned back into its character, it must be exactly the input.
    static func jsonShown(tool: String, input: JSONObject, detail: String) -> Bool {
        // The door sends the card already visible: a raw hidden character or an unfolded run of blank lines is not
        // its drawing, even where the JSON would read back the same.
        guard same(VisibleText.exact(detail), detail) else { return false }
        let head = Array((VisibleText.exact("Use the tool " + tool + " with:") + "\n").utf8)
        let card = Array(detail.utf8)
        guard card.starts(with: head) else { return false }
        let shown = String(decoding: card[head.count...], as: UTF8.self)
        guard let value = try? JSON.parse(restoringHidden(shown)) else { return false }
        return same(Canonical.text(value), Canonical.text(.object(input)))
    }

    /// The text with each `<U+XXXX>` token that `visible()` could have written turned back into its character. A
    /// token-shaped run of plain text in a value is read the same way, so such a value fails the check: a refusal.
    static func restoringHidden(_ text: String) -> String {
        let scalars = Array(text.unicodeScalars)
        var out = String.UnicodeScalarView()
        var i = 0
        while i < scalars.count {
            if scalars[i] == "<", i + 3 < scalars.count, scalars[i + 1] == "U", scalars[i + 2] == "+",
               let close = scalars[(i + 3)...].prefix(7).firstIndex(of: ">") {
                let hex = String(String.UnicodeScalarView(scalars[(i + 3)..<close]))
                if let value = UInt32(hex, radix: 16), VisibleText.isHidden(value, in: VisibleText.hiddenRanges),
                   same(VisibleText.token(value), "<U+" + hex + ">"), let scalar = Unicode.Scalar(value) {
                    out.append(scalar)
                    i = close + 1
                    continue
                }
            }
            out.append(scalars[i])
            i += 1
        }
        return String(out)
    }

    /// A key as an "Also set by Sentinel:" line prints it (door/approvals.ts `printKey`): bare when it is a plain
    /// name of 1 to 64 letters, digits, `_` or `-`, otherwise as a JSON string, so no key can break a line or pass
    /// for two.
    static func printKey(_ key: String) -> String {
        let scalars = key.unicodeScalars
        let bare = !scalars.isEmpty && scalars.count <= 64 && scalars.allSatisfy { s in
            (s >= "A" && s <= "Z") || (s >= "a" && s <= "z") || (s >= "0" && s <= "9") || s == "_" || s == "-"
        }
        if bare { return key }
        var quoted = ""
        Canonical.quote(key, into: &quoted)
        return quoted
    }

    /// Byte equality of the UTF-8 forms: no Unicode equivalence, no grapheme matching.
    static func same(_ a: String, _ b: String) -> Bool {
        a.utf8.elementsEqual(b.utf8)
    }
}
