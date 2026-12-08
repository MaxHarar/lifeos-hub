import Foundation

/// How the approval inset cuts the exact action into rows, and how much of it a card shows (ISC-146, DESIGN.md § 9).
///
/// The inset draws each row at its own width and measures it (`ActionRowFit`). `plan` reads those measurements and
/// works out, afresh every time it is asked, the cells per row to cut with and whether the card shows the whole
/// action or its first rows. It stores nothing, and the inset never throws a measurement away, so two things that
/// went wrong in round 3 cannot happen (R3-3): the inset waiting for ever on rows that had already reported, whose
/// widths a reset then erased, and a card swinging between its two forms. Measurements only accumulate, and as they
/// do the cut only narrows and a card only goes from whole to cut short, never back, until the width or the text size
/// changes.
public enum ActionCut {
    /// What the inset shows.
    public enum Form: Sendable, Equatable {
        /// The whole action and its end marker, answered in place.
        case whole
        /// Its first rows, then what they leave out; it is answered in the approval task.
        case preview
    }

    /// A real line and the pieces of it on screen.
    public struct Shown: Sendable, Equatable, Identifiable {
        public let line: ApprovalTextLayout.Line
        public let pieces: [String]
        /// The line goes on past its last drawn piece. Only the preview's last line can.
        public let continues: Bool
        public var id: Int { line.number }

        /// The drawn text: the whole line, or the part of it a preview shows.
        public var text: String { pieces.joined() }
    }

    /// What the card needs from the inset: the form, and what a preview leaves out.
    public struct Summary: Sendable, Equatable {
        public let form: Form
        /// "35 more lines" or "Line 3 continues, then 1 more line" for a preview; empty for the whole action.
        public let moreText: String
    }

    public struct Plan: Sendable, Equatable {
        public let form: Form
        /// Cells per row.
        public let columns: Int
        /// Nil until every shown line has been drawn and measured at `columns`.
        public let fit: ActionRowFit?
        public let shown: [Shown]
        public let moreText: String

        /// Every row is drawn whole inside its column: the only state in which the end can count as seen.
        public var rowsFit: Bool { fit == .fits }

        public var summary: Summary { Summary(form: form, moreText: moreText) }
    }

    /// The plan from what the inset has measured. `columns` is the most cells a row can hold in the measured text
    /// column (`ActionInset.columns`), zero until it has been measured; `width` gives the widest row of a shown line
    /// as drawn in the current face, nil until those pieces have been drawn in it. The inset files each width under
    /// the face and the exact pieces drawn, so a width can never be read for text it was not measured on. With
    /// `allowsPreview` false (the approval task) the action is always shown whole.
    ///
    /// The whole action is shown when it takes `ApprovalTextLayout.shortLimit` rows or fewer at the cut its own rows
    /// settle on. While those rows are still being measured the whole action stays the plan, since it is clear and
    /// cannot be approved until they fit; once they settle on a cut that makes it longer, the preview is the plan,
    /// for good, at this width and text size.
    public static func plan(layout: ApprovalTextLayout, columns full: Int, textWidth: Double, cell: Double,
                            allowsPreview: Bool, width: (Shown) -> Double?) -> Plan? {
        guard full > 0 else { return nil }
        if !allowsPreview || layout.visualLines(columns: full) <= ApprovalTextLayout.shortLimit {
            let whole = settle(from: full, textWidth: textWidth, cell: cell, width: width) { wholeShown(layout, columns: $0) }
            if !allowsPreview || whole.fit == nil
                || layout.visualLines(columns: whole.columns) <= ApprovalTextLayout.shortLimit {
                return Plan(form: .whole, columns: whole.columns, fit: whole.fit,
                            shown: wholeShown(layout, columns: whole.columns), moreText: "")
            }
        }
        let cut = settle(from: full, textWidth: textWidth, cell: cell, width: width) { preview(layout, columns: $0).shown }
        let shown = preview(layout, columns: cut.columns)
        return Plan(form: .preview, columns: cut.columns, fit: cut.fit, shown: shown.shown, moreText: shown.moreText)
    }

    /// What a card shows before its inset has measured anything, from the card's own sum of the cells per row. A
    /// card not yet measured at all assumes one cell, which only ever chooses the preview.
    public static func summary(_ layout: ApprovalTextLayout, estimatedColumns columns: Int) -> Summary {
        let columns = max(1, columns)
        if layout.isShort(columns: columns) { return Summary(form: .whole, moreText: "") }
        return Summary(form: .preview, moreText: preview(layout, columns: columns).moreText)
    }

    /// Every line, whole.
    static func wholeShown(_ layout: ApprovalTextLayout, columns: Int) -> [Shown] {
        layout.lines.map { Shown(line: $0, pieces: $0.pieces(columns: columns), continues: false) }
    }

    /// The first `ApprovalTextLayout.previewCount` rows: whole lines, and the start of the next line when it does not
    /// fit whole, so even an action whose second line is 80 rows long shows the start of that line. Then what is
    /// left out, in real lines, the way the counts above the inset count them: "35 more lines", or "Line 2
    /// continues, then 1 more line" when the rows stop inside a line.
    public static func preview(_ layout: ApprovalTextLayout, columns: Int) -> (shown: [Shown], moreText: String) {
        var shown: [Shown] = []
        var rows = 0
        for line in layout.lines where rows < ApprovalTextLayout.previewCount {
            let pieces = line.pieces(columns: columns)
            let room = ApprovalTextLayout.previewCount - rows
            if pieces.count <= room {
                shown.append(Shown(line: line, pieces: pieces, continues: false))
                rows += pieces.count
            } else {
                shown.append(Shown(line: line, pieces: Array(pieces.prefix(room)), continues: true))
                rows += room
            }
        }
        let after = layout.lines.count - shown.count
        let more = after > 0 ? ApprovalTextLayout.count(after, "more line", plural: "more lines") : ""
        let moreText: String
        if let last = shown.last, last.continues {
            moreText = more.isEmpty ? "Line \(last.line.number) continues" : "Line \(last.line.number) continues, then \(more)"
        } else {
            moreText = more
        }
        return (shown, moreText)
    }

    /// From the most cells a row can hold, follow each measured judgement to the cut it sends the rows to, until a
    /// cut whose rows fit, one not yet fully measured, or one cell per row. Each step takes at least one cell off
    /// (`ActionRowFit.judge`), so it always ends.
    static func settle(from full: Int, textWidth: Double, cell: Double, width: (Shown) -> Double?,
                       shown: (Int) -> [Shown]) -> (columns: Int, fit: ActionRowFit?) {
        var columns = max(1, full)
        while true {
            var widest = 0.0
            for line in shown(columns) {
                guard let drawn = width(line) else { return (columns, nil) }
                widest = max(widest, drawn)
            }
            let fit = ActionRowFit.judge(widest: widest, textWidth: textWidth, cell: cell, columns: columns)
            guard case .shrink(let by) = fit else { return (columns, fit) }
            columns -= by
        }
    }
}
