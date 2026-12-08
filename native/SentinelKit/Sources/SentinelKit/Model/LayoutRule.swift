import Foundation

/// The layout rule (DESIGN § 8, § 16, ISC-155): read from the width and the size class, never the device model.
public enum LayoutRule {
    public enum Columns: Sendable, Equatable { case one, two }

    /// Two panes need this much width in regular width, and more at the accessibility text sizes.
    public static let twoColumnWidth: Double = 900
    public static let twoColumnWidthAccessibility: Double = 1100
    /// The leading column: 384 pt, between 360 and 420.
    public static let leadingPreferred: Double = 384
    public static let leadingRange: ClosedRange<Double> = 360...420
    /// The reading column is at most this wide.
    public static let readingColumn: Double = 640
    /// Every tappable thing on iPhone and iPad (DESIGN § 19).
    public static let minimumHit: Double = 44

    public static func columns(width: Double, regularWidth: Bool, accessibilityText: Bool) -> Columns {
        guard regularWidth, width.isFinite else { return .one }
        return width >= (accessibilityText ? twoColumnWidthAccessibility : twoColumnWidth) ? .two : .one
    }

    /// The leading column's width for a window this wide: 384 at 1100 pt and below, growing to 420 on wide windows.
    public static func leadingWidth(total: Double) -> Double {
        guard total.isFinite, total > 0 else { return leadingPreferred }
        let share = total * 0.35
        return min(leadingRange.upperBound, max(leadingRange.lowerBound, max(leadingPreferred, share)))
    }

    /// The screen margin: 16 on iPhone and in compact width, 20 in regular width.
    public static func margin(regularWidth: Bool) -> Double {
        regularWidth ? 20 : 16
    }

    /// The width a reading column takes inside a pane this wide, after margins.
    public static func readingWidth(pane: Double, margin: Double) -> Double {
        max(0, min(readingColumn, pane - 2 * margin))
    }
}
