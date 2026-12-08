import SwiftUI
#if os(iOS)
import UIKit
#endif

/// The moments that get a haptic (DESIGN.md § 14). iPhone only, and every one doubles something on screen; never
/// on cards arriving, replies finishing, scrolling, the gate opening or the countdown.
enum HapticMoment: Equatable {
    /// The hold passed 350 ms: speak now.
    case listening
    /// Released and sent.
    case sent
    /// The hub accepted an approval.
    case approved
    /// A check was refused, or a message failed to send.
    case failed
    case denied
    case stopped
    /// An approval arrived while the app was on screen.
    case approvalArrived

    var feedback: SensoryFeedback {
        switch self {
        case .listening, .approvalArrived: return .impact(weight: .medium)
        case .sent, .denied, .stopped: return .impact(weight: .light)
        case .approved: return .success
        case .failed: return .error
        }
    }
}

/// One request: the moment and a sequence number, so the same moment twice plays twice.
struct HapticPulse: Equatable {
    let moment: HapticMoment
    let seq: Int
}

extension View {
    /// Plays each pulse on iPhone when the Haptics setting is on; the system's own switch still silences all of them.
    func haptics(_ pulse: HapticPulse?, enabled: Bool) -> some View {
        #if os(iOS)
        sensoryFeedback(trigger: pulse) { _, new in
            guard enabled, UIDevice.current.userInterfaceIdiom == .phone, let new else { return nil }
            return new.moment.feedback
        }
        #else
        self
        #endif
    }
}
