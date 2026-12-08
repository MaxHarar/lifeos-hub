import Foundation

/// The approval card's text, laid out as PLAN § 9 and DESIGN § 9 describe (ISC-146).
///
/// The door's `detail` is shown whole, line by line. Each real line gets a number in the gutter; a long line wraps on
/// screen and its continuation carries no number, so a wrapped line can never pass for a second command. The counts
/// are the door's own, taken before any token was put in, and the end marker after the last line is what Approve
/// waits for. `VisibleText.exact` runs over the text once more as a second line of defence; on text the door already
/// made visible it changes nothing.
public struct ApprovalTextLayout: Sendable, Equatable {
    public struct Line: Sendable, Equatable, Identifiable {
        /// 1-based, as the gutter shows it.
        public let number: Int
        public let text: String
        public var id: Int { number }

        /// The line cut the way a terminal wraps it: pieces of at most `columns` cells, every character kept in
        /// order and nothing added. The inset draws one piece per row on a row that cannot wrap, so the text system
        /// never breaks a line itself and cannot hyphenate one: left to wrap, it showed `touch /tmp/dev-approved` as
        /// "dev-", "ap-", "proved", a hyphen the door's text does not have (iPhone at AX3, 2026-12-07). A character
        /// is never split. An empty line is one empty piece.
        public func pieces(columns: Int) -> [String] {
            let limit = max(1, columns)
            var pieces: [String] = []
            var current = ""
            var cells = 0
            for character in text {
                let width = Self.cells(character)
                if cells + width > limit, !current.isEmpty {
                    pieces.append(current)
                    current = ""
                    cells = 0
                }
                current.append(character)
                cells += width
            }
            pieces.append(current)
            return pieces
        }

        /// The most cells a character can take in the inset's monospaced face, so a piece never needs more room than
        /// its count says. A printable ASCII character is one cell. A tab is four: the text system draws it to the
        /// next default tab stop, at most 28 pt on, and a cell is at least 7.2 pt at every text size (SF Mono at 12
        /// pt, Footnote's smallest). Any other character is two: a CJK character from a fallback font is about 1.7
        /// cells, and an emoji about 2.05, which the inset's one cell of slack absorbs.
        public static func cells(_ character: Character) -> Int {
            if character == "\t" { return tabCells }
            return character.unicodeScalars.allSatisfy(\.isASCII) ? 1 : 2
        }

        public static let tabCells = 4
    }

    /// An action that takes this many lines or fewer on screen is answered in its card (DESIGN § 9, P1).
    public static let shortLimit = 12
    /// A longer one shows this many lines on screen first, then what they leave out and Read the Whole Action
    /// (`ActionCut.preview`).
    public static let previewCount = 8

    public let lines: [Line]
    /// The door's counts (`approval.lines`, `approval.chars`).
    public let doorLines: Int
    public let doorChars: Int

    public init(card: ApprovalCard) {
        self.init(detail: card.detail, lines: card.lines, chars: card.chars)
    }

    public init(detail: String, lines: Int, chars: Int) {
        let shown = VisibleText.exact(detail)
        self.lines = shown.split(separator: "\n", omittingEmptySubsequences: false).enumerated().map {
            Line(number: $0.offset + 1, text: String($0.element))
        }
        doorLines = max(0, lines)
        doorChars = max(0, chars)
    }

    /// The whole text as shown, for Copy Action.
    public var text: String { lines.map(\.text).joined(separator: "\n") }

    /// "2 lines · 64 characters" (the web's `approvalSize()` words, with its thousands separator).
    public var countsText: String {
        "\(Self.count(doorLines, "line")) · \(Self.count(doorChars, "character"))"
    }

    /// What VoiceOver reads for the action's container: "The exact action, 2 lines, 64 characters" (DESIGN § 19).
    public var spokenSummary: String {
        "The exact action, \(Self.count(doorLines, "line")), \(Self.count(doorChars, "character"))"
    }

    /// "End of action, 2 lines": inside the inset after the last line.
    public var endText: String { "End of action, \(Self.count(doorLines, "line"))" }

    /// How many digits the gutter needs, so it is as wide as its largest number.
    public var gutterDigits: Int { String(max(1, lines.count)).count }

    /// "1 of 2" when more than one approval waits; nothing for one.
    public static func position(_ index: Int, of total: Int) -> String? {
        guard total > 1, index >= 1, index <= total else { return nil }
        return "\(index) of \(total)"
    }

    /// Lines on screen when each line holds `columns` monospaced cells: the pieces the inset draws. A non-ASCII
    /// character counts as two cells, so the estimate errs towards long, which only moves an action into its task
    /// where all of it is shown.
    public func visualLines(columns: Int) -> Int {
        lines.reduce(0) { $0 + $1.pieces(columns: columns).count }
    }

    /// Short enough to show whole and answer in place.
    public func isShort(columns: Int) -> Bool {
        visualLines(columns: columns) <= Self.shortLimit
    }

    static func count(_ n: Int, _ noun: String, plural: String? = nil) -> String {
        let formatted = n.formatted(.number.grouping(.automatic).locale(Locale(identifier: "en_US")))
        return "\(formatted) \(n == 1 ? noun : (plural ?? noun + "s"))"
    }
}
