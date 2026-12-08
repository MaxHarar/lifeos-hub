import SwiftUI
#if os(iOS)
import UIKit
#endif

/// Whether this scene's screen is being recorded, mirrored or sent over AirPlay (DESIGN.md § 15, SECURITY.md D13).
/// iOS reports it as the `sceneCaptureState` trait (iOS 17 and later), which changes for the scene the view is in;
/// a probe view inside the scene registers for that one trait and reports each change.
#if os(iOS)
struct CaptureSignal: UIViewRepresentable {
    let changed: (Bool) -> Void

    func makeUIView(context: Context) -> Probe {
        let probe = Probe()
        probe.changed = changed
        return probe
    }

    func updateUIView(_ probe: Probe, context: Context) {
        probe.changed = changed
    }

    final class Probe: UIView {
        var changed: ((Bool) -> Void)?

        override init(frame: CGRect) {
            super.init(frame: frame)
            isUserInteractionEnabled = false
            isAccessibilityElement = false
            registerForTraitChanges([UITraitSceneCaptureState.self]) { (probe: Probe, _: UITraitCollection) in
                probe.report()
            }
        }

        required init?(coder: NSCoder) { nil }

        override func didMoveToWindow() {
            super.didMoveToWindow()
            report()
        }

        private func report() {
            changed?(traitCollection.sceneCaptureState == .active)
        }
    }
}
#else
/// The Mac has no capture state to read; the cover rule there is the window's own (Platforms stage).
struct CaptureSignal: View {
    let changed: (Bool) -> Void

    var body: some View {
        Color.clear.frame(width: 0, height: 0).onAppear { changed(false) }
    }
}
#endif
