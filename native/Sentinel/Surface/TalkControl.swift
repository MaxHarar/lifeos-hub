import SentinelKit
import SwiftUI

/// Talk (DESIGN.md § 12, PLAN § 10): a 36 pt glass circle with the `mic` glyph in a 44 pt hit area. Hold it: after
/// 350 ms listening starts; let go to send; slide more than 44 pt away first to cancel. A short tap records nothing
/// and shows the hint. Under VoiceOver or Switch Control, or with the Tap to Talk setting, one activation starts and a
/// second sends. With a keyboard, Space held on the focused control talks and Escape cancels.
struct TalkControl: View {
    let session: AppSession

    @State private var pressed = false

    var body: some View {
        let listening = session.voice == .listening
        Group {
            if session.tapMode {
                Button {
                    session.talkDown()
                } label: {
                    glyph(listening: listening)
                }
                .buttonStyle(.plain)
                .fixedGlyph(listening ? "Send what you said" : "Talk", systemImage: listening ? "arrow.up" : "mic")
                .accessibilityLabel(listening ? "Send what you said" : "Talk")
                .accessibilityHint(listening ? "Sends what you said." : "Starts listening. Activate again to send.")
            } else {
                glyph(listening: listening)
                    .gesture(
                        DragGesture(minimumDistance: 0, coordinateSpace: .local)
                            .onChanged { value in
                                if !pressed {
                                    pressed = true
                                    session.talkDown()
                                }
                                session.talkMoved(distance: Double(hypot(value.translation.width, value.translation.height)))
                            }
                            .onEnded { _ in
                                pressed = false
                                session.talkUp()
                            }
                    )
                    .fixedGlyph("Talk", systemImage: "mic", viewer: false)
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel("Talk")
                    .accessibilityHint("Hold to talk, release to send.")
                    .accessibilityAddTraits(.isButton)
            }
        }
        .focusable()
        .onKeyPress(keys: [.space], phases: [.down, .up]) { press in
            if press.phase == .down {
                guard !pressed else { return .handled }
                pressed = true
                session.talkDown()
            } else {
                pressed = false
                session.talkUp()
            }
            return .handled
        }
        .onKeyPress(.escape) {
            session.talkCancel()
            return .handled
        }
        .accessibilityIdentifier("composer.talk")
    }

    private func glyph(listening: Bool) -> some View {
        Image(systemName: listening ? "arrow.up" : "mic")
            .font(.body.weight(.semibold))
            .foregroundStyle(listening ? Palette.onFill : Palette.ink)
            .frame(width: Metric.slotDrawn, height: Metric.slotDrawn)
            .background {
                if listening { Circle().fill(Palette.fill) }
            }
            .glassEffect(listening ? .identity : .regular.interactive(), in: Circle())
            .frame(width: Metric.hit, height: Metric.hit)
            .contentShape(Circle())
    }
}

/// While he talks, in place of the box: the ring, "Listening 0:03", and what letting go will do. Tap to Talk adds
/// Cancel; Escape cancels too.
struct ListeningBar: View {
    let session: AppSession

    var body: some View {
        HStack(spacing: 10) {
            StatusRing(look: .listening, size: 20)
            VStack(alignment: .leading, spacing: 2) {
                TimelineView(.periodic(from: .now, by: 1)) { context in
                    Text(verbatim: "Listening \(LiveStatusLine.elapsed(context.date.timeIntervalSince(session.listeningSince ?? context.date)))")
                        .font(.body)
                        .monospacedDigit()
                        .foregroundStyle(Palette.ink)
                }
                Text(verbatim: hint)
                    .font(.footnote)
                    .foregroundStyle(session.cancelling ? Palette.fail : Palette.ink2)
            }
            Spacer(minLength: 0)
            if session.tapMode {
                Button("Cancel") { session.talkCancel() }
                    .buttonStyle(QuietButtonStyle())
                    .keyboardShortcut(.escape, modifiers: [])
                    .accessibilityLabel("Cancel, nothing is sent")
                    .accessibilityIdentifier("composer.talkCancel")
            }
        }
        .frame(minHeight: Metric.hit)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("composer.listening")
    }

    private var hint: String {
        if session.tapMode { return "Tap again to send." }
        return session.cancelling ? TalkMachine.cancelHint : "Release to send. Slide away to cancel."
    }
}
