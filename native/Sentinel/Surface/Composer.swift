import SentinelKit
import SwiftUI

/// The bottom bar (DESIGN.md § 12, PLAN § 9): what needs saying about the box, the box itself on glass, and one slot
/// at its trailing end shared by Stop, Send and Talk exactly as the web's `slotFor` decides. While he talks, the box
/// gives way to the listening bar; the slot keeps its place so his finger never loses the control.
struct Composer: View {
    let session: AppSession

    @FocusState private var focused: Bool
    #if os(iOS)
    @Environment(\.horizontalSizeClass) private var sizeClass
    /// iPad: the reading column's width and its 20 pt margin, so the box lines up with the content (AUDIT-DESIGN D13).
    private var regular: Bool { sizeClass == .regular }
    #else
    private let regular = true
    #endif

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            UndoCapsule(session: session)
                .frame(maxWidth: .infinity)
            ComposerNotices(session: session)
            if let q = session.answering {
                AnsweringBanner(prompt: q.prompt) { session.stopAnswering() }
            }
            HStack(alignment: .bottom, spacing: 8) {
                Group {
                    switch session.voice {
                    case .listening:
                        ListeningBar(session: session)
                    case .transcribing:
                        HStack(spacing: 10) {
                            StatusRing(look: .working, size: 18)
                            Text(verbatim: "Transcribing…").font(.body).foregroundStyle(Palette.ink2)
                            Spacer(minLength: 0)
                        }
                        .frame(minHeight: Metric.hit)
                        .accessibilityElement(children: .combine)
                        .accessibilityIdentifier("composer.transcribing")
                    case .idle, .speaking:
                        TextField(text: Binding(get: { session.draft }, set: { session.draft = $0 }), axis: .vertical) {
                            Text(verbatim: session.answering == nil ? "Message Sentinel" : "Your answer")
                        }
                        .font(.body)
                        .lineLimit(1...5)
                        .focused($focused)
                        .writingToolsBehavior(.disabled)
                        .frame(minHeight: Metric.hit)
                        .onKeyPress(keys: [.return], phases: .down) { press in
                            // A keyboard's Return sends and Shift-Return starts a new line; the on-screen keyboard's
                            // return key always starts a new line and Send sends.
                            if press.modifiers.contains(.shift) { return .ignored }
                            if session.canSend { session.send() }
                            return .handled
                        }
                        .accessibilityLabel(session.answering == nil ? "Message Sentinel" : "Your answer")
                        .accessibilityIdentifier("composer.field")
                    }
                }
                .padding(.leading, regular ? LayoutRule.margin(regularWidth: true) : 16)
                Slot(session: session)
            }
            .padding(.vertical, 4)
            .padding(.trailing, 4)
            .glassEffect(.regular.interactive(), in: RoundedRectangle(cornerRadius: 26, style: .continuous))
        }
        .frame(maxWidth: regular ? LayoutRule.readingColumn + 2 * LayoutRule.margin(regularWidth: true) : .infinity)
        .frame(maxWidth: .infinity)
        .padding(.horizontal, 12)
        .padding(.bottom, 8)
        .padding(.top, 4)
        .accessibilityIdentifier("composer")
    }
}

/// The words the box needs: a talk hint, a send that failed, the hub out of reach while his words wait in the box,
/// or an Open chip that named something gone.
struct ComposerNotices: View {
    let session: AppSession

    var body: some View {
        let s = session.surface
        VStack(alignment: .leading, spacing: 4) {
            if let hint = session.talkHint {
                Text(verbatim: hint)
                    .foregroundStyle(Palette.ink2)
                    .accessibilityIdentifier("composer.hint")
            }
            if let notice = s?.sendNotice {
                Text(verbatim: notice)
                    .foregroundStyle(Palette.fail)
                    .accessibilityIdentifier("composer.sendNotice")
            }
            if let s, s.connection != .online, !session.draft.isEmpty {
                Text(verbatim: Notices.offline(boxHasText: true))
                    .foregroundStyle(Palette.ink2)
                    .accessibilityIdentifier("composer.offline")
            }
        }
        .font(.footnote)
        .fixedSize(horizontal: false, vertical: true)
        .padding(.horizontal, 8)
    }
}

/// After Reply in Words: the box answers this question until he sends or cancels.
struct AnsweringBanner: View {
    let prompt: String
    let cancel: () -> Void

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            Text(verbatim: "Answering: \(prompt)")
                .font(.footnote)
                .foregroundStyle(Palette.ink2)
                .lineLimit(2)
                .doorText()
            Spacer(minLength: 8)
            Button("Cancel", action: cancel)
                .buttonStyle(QuietButtonStyle())
                .accessibilityLabel("Stop answering")
                .accessibilityIdentifier("composer.stopAnswering")
        }
        .padding(.horizontal, 8)
        .accessibilityIdentifier("composer.answering")
    }
}

/// The slot (the web's `slotFor`): a running turn, Stop; text in the box, Send; an empty box and a hub with voice,
/// Talk; otherwise a disabled Send.
struct Slot: View {
    let session: AppSession

    var body: some View {
        let hasText = !session.draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        let listening = session.voice == .listening || session.voice == .transcribing
        Group {
            if session.turnRunning && !listening {
                SlotButton(glyph: "stop.fill", label: "Stop", filled: false, enabled: true) { session.stop() }
                    .keyboardShortcut(".", modifiers: .command)
                    .accessibilityIdentifier("composer.stop")
            } else if hasText && !listening {
                SlotButton(glyph: "arrow.up", label: "Send", filled: true, enabled: session.canSend) { session.send() }
                    .accessibilityIdentifier("composer.send")
            } else if session.capability?.voice == true {
                TalkControl(session: session)
            } else {
                SlotButton(glyph: "arrow.up", label: "Send", filled: true, enabled: false) {}
                    .accessibilityIdentifier("composer.send")
            }
        }
        .frame(width: Metric.hit, height: Metric.hit)
    }
}

/// A 36 pt circle in a 44 pt hit area: Send is filled; Stop is a glass circle, the mic's shape (AUDIT-DESIGN D15).
struct SlotButton: View {
    let glyph: String
    let label: String
    let filled: Bool
    let enabled: Bool
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Image(systemName: glyph)
                .font(.body.weight(.semibold))
                .foregroundStyle(filled ? Palette.onFill : Palette.ink)
                .frame(width: Metric.slotDrawn, height: Metric.slotDrawn)
                .background(filled ? Palette.fill : Color.clear, in: Circle())
                .glassEffect(filled ? .identity : .regular.interactive(), in: Circle())
                .frame(width: Metric.hit, height: Metric.hit)
                .contentShape(Circle())
                .opacity(enabled ? 1 : 0.35)
        }
        .buttonStyle(.plain)
        .disabled(!enabled)
        .fixedGlyph(label, systemImage: glyph)
        .accessibilityLabel(label)
    }
}
