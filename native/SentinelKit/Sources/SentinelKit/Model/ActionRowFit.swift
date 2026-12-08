import Foundation

/// Whether the exact action's rows, drawn at their own width, fit the text column (security review R2, finding 4).
///
/// Rows are cut by `ApprovalTextLayout.Line.pieces(columns:)` from a measured cell, but a glyph from a fallback font
/// (an emoji, a CJK character, a symbol) can be wider than the cells it was counted as. The rows used to be allowed to
/// shrink to half size and then cut with an ellipsis, so a row could lose characters he was asked to approve. Now a
/// row is never shrunk or cut: each is drawn at its own width and measured, and when one is wider than the column the
/// action is cut again with fewer cells per row, until every row fits. Until they fit, the inset stays clear and its
/// end cannot be reported seen, so Approve cannot arm on rows nobody could read whole.
public enum ActionRowFit: Sendable, Equatable {
    case fits
    /// Cut again with this many fewer cells per row.
    case shrink(by: Int)
    /// Already one cell per row and a row is still wider than its column: it cannot be drawn whole here, and the gate
    /// stays closed.
    case cannotFit

    /// Layout rounds widths to fractions of a point; a row this much wider than its column still fits.
    public static let tolerance = 0.5

    /// `widest` is the widest drawn row, `textWidth` the column it must fit, `cell` the measured width of one cell, and
    /// `columns` the cells per row it was cut with.
    public static func judge(widest: Double, textWidth: Double, cell: Double, columns: Int) -> ActionRowFit {
        guard widest > textWidth + tolerance else { return .fits }
        guard columns > 1, cell > 0, cell.isFinite, widest.isFinite else { return .cannotFit }
        let over = Int(((widest - textWidth) / cell).rounded(.up))
        return .shrink(by: min(columns - 1, max(1, over)))
    }
}
