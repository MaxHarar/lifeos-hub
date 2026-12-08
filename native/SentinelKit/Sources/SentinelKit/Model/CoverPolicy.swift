import Foundation

/// When the cover replaces everything (PLAN § 7, DESIGN § 15, ISC-188).
///
/// Whenever the scene is not active the cover (the ground and the mark, no words) shows, so it is up at `.inactive`,
/// before the system takes its app-switcher snapshot. While the scene is active but its screen is recorded, mirrored
/// or shared, the content gives way to one sentence instead.
public enum CoverPolicy {
    public enum Phase: Sendable, Equatable { case active, inactive, background }

    public enum Cover: Sendable, Equatable {
        case none
        /// The ground and the mark, no words.
        case plain
        /// "Hidden while this screen is recorded or mirrored."
        case captured
    }

    /// The one decision for the root and for every sheet (security review R2, finding 3). On the Mac a window stays
    /// `.active` behind another app, so the app's own activity is part of the phase: before this, the root asked with
    /// it and the sheets without it, and a sheet open over a covered root stayed readable.
    public static func cover(scene: Phase, appActive: Bool, captured: Bool) -> Cover {
        cover(phase: appActive ? scene : .inactive, captured: captured)
    }

    /// Not public: the app reaches the rule only through `cover(scene:appActive:captured:)`, so no surface can ask
    /// without the app's activity.
    static func cover(phase: Phase, captured: Bool) -> Cover {
        guard phase == .active else { return .plain }
        return captured ? .captured : .none
    }

    public static let capturedWords = "Hidden while this screen is recorded or mirrored."
}
