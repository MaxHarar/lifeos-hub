import SentinelKit
import SwiftUI

/// The ground and the mark, no words: what the app switcher sees whenever the scene is not active (ISC-188,
/// SECURITY.md D13). Drawn over everything, before the system takes its snapshot.
struct CoverView: View {
    var body: some View {
        ZStack {
            Palette.ground.ignoresSafeArea()
            SentinelMark(size: 72)
        }
        .accessibilityHidden(true)
    }
}

/// While the screen is recorded, mirrored or sent over AirPlay, the content gives way to one sentence.
struct CapturedView: View {
    var body: some View {
        ZStack {
            Palette.ground.ignoresSafeArea()
            VStack(spacing: 18) {
                SentinelMark(size: 56)
                Text(verbatim: CoverPolicy.capturedWords)
                    .font(.body)
                    .foregroundStyle(Palette.ink2)
                    .multilineTextAlignment(.center)
                    .frame(maxWidth: 300)
            }
            .padding(24)
        }
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("cover.captured")
    }
}

extension View {
    /// The cover rule for anything presented above the root (sheets): the same cover by the same call, the app's
    /// activity included, so nothing the session shows is left in a snapshot or behind another app on the Mac.
    func coveredWhenInactive(_ session: AppSession) -> some View {
        modifier(CoverModifier(session: session))
    }
}

private struct CoverModifier: ViewModifier {
    let session: AppSession
    @Environment(\.scenePhase) private var scenePhase

    func body(content: Content) -> some View {
        content.overlay {
            switch CoverPolicy.cover(scene: CoverPolicy.Phase(scenePhase), appActive: session.appActive, captured: session.captured) {
            case .plain: CoverView()
            case .captured: CapturedView()
            case .none: EmptyView()
            }
        }
    }
}

extension CoverPolicy.Phase {
    init(_ phase: ScenePhase) {
        switch phase {
        case .active: self = .active
        case .inactive: self = .inactive
        default: self = .background
        }
    }
}
