import SentinelKit
import SwiftUI

/// A reply's offer of a task that did not meet the focus rule (R12, ISC-202): a chip under the reply. The surface moves
/// only when he taps it, and only if what it names is still there.
struct OpenChip: View {
    let session: AppSession
    let chip: Chip

    var body: some View {
        Button {
            session.followChip()
        } label: {
            HStack(spacing: 6) {
                Image(systemName: "arrow.up.forward")
                    .font(.footnote.weight(.semibold))
                    .accessibilityHidden(true)
                Text(verbatim: "Open")
                    .font(.subheadline.weight(.semibold))
            }
            .foregroundStyle(Palette.accentText)
            .padding(.horizontal, 14)
            .frame(minHeight: Metric.buttonHeight)
            .overlay(Capsule().strokeBorder(Palette.line, lineWidth: Metric.hairline))
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Open")
        .accessibilityHint(chip.focus.target == .card ? "Opens the card this reply names." : "Shows the message this reply names.")
        .accessibilityIdentifier("reply.openChip")
    }
}
