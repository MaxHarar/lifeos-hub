import Foundation

/// Characters a person cannot see, or that change how the text around them is shown, made visible as
/// `<U+XXXX>` tokens in the door's own form (door/approvals.ts `visible()`; PLAN § 9).
public enum VisibleText {
    /// The door's ranges, copied from door/approvals.ts `HIDDEN_RANGES`: C0 and C1 controls but newline and tab,
    /// DEL, soft hyphen, the Arabic letter mark, the Mongolian vowel separator, zero-width characters and the
    /// left-to-right and right-to-left marks, line and paragraph separators, direction embeddings, overrides and
    /// isolates, word joiner and invisible operators, variation selectors, the zero-width no-break space, tag
    /// characters and the supplementary variation selectors.
    public static let hiddenRanges: [ClosedRange<UInt32>] = [
        0x0000...0x0008, 0x000B...0x001F, 0x007F...0x009F,
        0x00AD...0x00AD, 0x061C...0x061C, 0x180E...0x180E,
        0x200B...0x200F,
        0x2028...0x202E,
        0x2060...0x2064, 0x2066...0x2069,
        0xFE00...0xFE0F, 0xFEFF...0xFEFF,
        0xE0000...0xE007F, 0xE0100...0xE01EF,
    ]

    /// What prose hides: controls, direction marks, embeddings, overrides and isolates, line and paragraph
    /// separators, interlinear annotation marks and tag characters. Joiners and variation selectors are kept,
    /// because emoji are built from them; they cannot reorder text or carry words.
    public static let proseRanges: [ClosedRange<UInt32>] = [
        0x0000...0x0008, 0x000B...0x001F, 0x007F...0x009F,
        0x061C...0x061C,
        0x200E...0x200F,
        0x2028...0x202E,
        0x2066...0x2069,
        0xFFF9...0xFFFB,
        0xE0000...0xE007F,
    ]

    /// More blank lines in a row than this become one token that says how many (door: `BLANK_RUN`).
    static let blankRun = 2

    public static func token(_ value: UInt32) -> String {
        let hex = String(value, radix: 16, uppercase: true)
        return "<U+" + String(repeating: "0", count: max(0, 4 - hex.count)) + hex + ">"
    }

    static func isHidden(_ v: UInt32, in ranges: [ClosedRange<UInt32>]) -> Bool {
        for r in ranges where r.contains(v) { return true }
        return false
    }

    /// The door's `visible()`, for the exact action: every hidden character a token, long blank-line runs folded.
    /// Applied to text the door already made visible it changes nothing, so it is a safe second line of defence.
    public static func exact(_ text: String) -> String {
        var flat = ""
        flat.reserveCapacity(text.utf8.count)
        for s in text.unicodeScalars {
            if isHidden(s.value, in: hiddenRanges) { flat += token(s.value) } else { flat.unicodeScalars.append(s) }
        }
        let lines = flat.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
        var out: [String] = []
        var i = 0
        while i < lines.count {
            if isBlank(lines[i]) && i < lines.count - 1 {
                var j = i
                while j < lines.count - 1 && isBlank(lines[j]) { j += 1 }
                let run = j - i
                if run > blankRun { out.append("<\(run) blank lines>") } else { out.append(contentsOf: lines[i..<j]) }
                i = j
            } else {
                out.append(lines[i])
                i += 1
            }
        }
        return out.joined(separator: "\n")
    }

    /// For prose: replies, titles, rows. Nothing that can reorder or hide words reaches the screen raw.
    public static func prose(_ text: String) -> String {
        guard text.unicodeScalars.contains(where: { isHidden($0.value, in: proseRanges) }) else { return text }
        var out = ""
        out.reserveCapacity(text.utf8.count + 16)
        for s in text.unicodeScalars {
            if isHidden(s.value, in: proseRanges) { out += token(s.value) } else { out.unicodeScalars.append(s) }
        }
        return out
    }

    /// The door's blank test: `/^[ \t]*$/`.
    static func isBlank(_ line: String) -> Bool {
        line.unicodeScalars.allSatisfy { $0 == " " || $0 == "\t" }
    }
}
