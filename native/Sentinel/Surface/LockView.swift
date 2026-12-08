import SentinelKit
import SwiftUI

/// The lock screen (DESIGN.md P8, § 15): the mark, "Sentinel", "Locked" and Unlock. No door data is in this view.
struct LockView: View {
    let lock: AppLock
    let unlock: () -> Void

    var body: some View {
        ZStack {
            Color("Ground").ignoresSafeArea()
            VStack(spacing: 14) {
                Spacer()
                // The ring alone, without its dot: locked (DESIGN.md M2, AUDIT-DESIGN D3). Nothing about the hub is
                // known here, so the screen claims no state.
                SentinelMark(size: 76, dot: false)
                    .padding(.bottom, 10)
                Text(verbatim: "Sentinel")
                    .font(.title2.weight(.semibold))
                    .foregroundStyle(Color("Ink"))
                Text(verbatim: words)
                    .font(.body)
                    .foregroundStyle(Color("Ink2"))
                    .multilineTextAlignment(.center)
                    .frame(maxWidth: 320)
                    .accessibilityIdentifier("lock.words")
                if let title = buttonTitle {
                    Button(action: unlock) {
                        Text(verbatim: title)
                            .font(.body.weight(.semibold))
                            .frame(minWidth: 160, minHeight: 44)
                    }
                    .buttonStyle(FillButtonStyle())
                    .padding(.top, 14)
                    .accessibilityIdentifier("lock.unlock")
                }
                Spacer()
                Spacer()
            }
            .padding(24)
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("lock.screen")
    }

    private var words: String {
        switch lock.state {
        case .locked(.noDoor?): return AppLock.noDoorWords
        case .locked(.unreachable?): return Self.unreachable
        case .locked(.stopped(let f)?): return Notices.sendFailed(f)
        default: return "Locked"
        }
    }

    private var buttonTitle: String? {
        switch lock.state {
        case .locked(.noDoor?), .unlocking, .open: return nil
        case .locked(.unreachable?): return "Try Again"
        default: return "Unlock"
        }
    }

    /// The plan's words name the iPhone; on the iPad and the Mac they name that device.
    private static var unreachable: String {
        #if os(iOS)
        if UIDevice.current.userInterfaceIdiom == .pad {
            return AppLock.unreachableWords.replacingOccurrences(of: "this iPhone", with: "this iPad")
        }
        return AppLock.unreachableWords
        #else
        return AppLock.unreachableWords.replacingOccurrences(of: "this iPhone", with: "this Mac")
        #endif
    }
}

/// The ring and the dot (DESIGN.md § 18): ring centre radius 340, stroke 92, dot radius 132, on a 1024 canvas.
struct SentinelMark: View {
    let size: CGFloat
    var dot = true

    var body: some View {
        let ring = size * 680 / 1024
        ZStack {
            Circle()
                .stroke(Color("AccentColor"), lineWidth: size * 92 / 1024)
                .frame(width: ring, height: ring)
            if dot {
                Circle()
                    .fill(Color("AccentColor"))
                    .frame(width: size * 264 / 1024, height: size * 264 / 1024)
            }
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }
}

/// The one primary action on screen: the fill colour, white words (DESIGN.md § 7).
struct FillButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .foregroundStyle(Color("OnFill"))
            .padding(.horizontal, 22)
            .background(Color("Fill").opacity(configuration.isPressed ? 0.82 : 1), in: Capsule())
            .contentShape(Capsule())
    }
}
