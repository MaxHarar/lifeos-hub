import SentinelKit
import SwiftUI

/// One row of the conversation (DESIGN.md § 10, PLAN § 9): his messages as right-aligned blocks on `mine` with the
/// device and time under them; Sentinel's replies as reading text with no bubble; events as one quiet line; and every
/// row from device `vigil` as an alert line, never as Sentinel's words (ISC-217). The door's sentences written for
/// the model are drawn as what they mean, never in the door's words (ThreadSentence, AUDIT-DESIGN D6).
struct RowView: View {
    let session: AppSession
    let row: Row
    /// The label of the option this row of his chose, when it is a choice (ThreadSentence.choiceLabels).
    var choiceLabel: String? = nil

    var body: some View {
        switch RowStyle.of(row) {
        case .mine:
            MineBlock(text: choiceLabel ?? row.text, meta: DeviceName.meta(device: row.device, time: ClockText.time(row.ts)))
                .accessibilityIdentifier("row.mine")
        case .reply:
            ReplyBlock(session: session, row: row)
        case .event:
            EventLine(row: row)
        case .alert:
            AlertLine(row: row)
        }
    }
}

/// His words: Body on `mine`, 16 pt corners with the bottom trailing corner at 8, right-aligned, the meta beneath.
struct MineBlock: View {
    let text: String
    let meta: String

    var body: some View {
        VStack(alignment: .trailing, spacing: 4) {
            Text(verbatim: text)
                .font(.body)
                .foregroundStyle(Palette.onMine)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                .background(Palette.mine, in: UnevenRoundedRectangle(topLeadingRadius: 16, bottomLeadingRadius: 16,
                                                                     bottomTrailingRadius: 8, topTrailingRadius: 16,
                                                                     style: .continuous))
                .doorText()
            Text(verbatim: meta)
                .font(.footnote)
                .foregroundStyle(Palette.ink2)
        }
        .frame(maxWidth: .infinity, alignment: .trailing)
        .padding(.leading, 48)
        .accessibilityElement(children: .combine)
    }
}

/// "Sentinel, 5:31 PM", then the reply as reading text. A failed or interrupted turn says so above its words.
struct ReplyBlock: View {
    let session: AppSession
    let row: Row

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                if let mark = statusMark {
                    Image(systemName: mark.glyph)
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(mark.color)
                        .accessibilityHidden(true)
                    Text(verbatim: mark.words)
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(mark.color)
                }
                Text(verbatim: "Sentinel, \(ClockText.time(row.ts))")
                    .font(.footnote)
                    .foregroundStyle(Palette.ink2)
            }
            ReplyText(session: session, text: row.text)
        }
        .contextMenu {
            Button("Copy Reply", systemImage: "doc.on.doc") { Pasteboard.copy(ClipboardPolicy.reply(row.text, now: Date())) }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("row.reply")
    }

    private var statusMark: (glyph: String, words: String, color: Color)? {
        switch row.status {
        case .error?: return ("exclamationmark.triangle", "Failed", Palette.fail)
        case .interrupted?: return ("pause.circle", "Interrupted", Palette.ink2)
        case .stopped?: return ("stop.circle", "Stopped", Palette.ink2)
        default: return nil
        }
    }
}

/// What a run did, as one quiet line in the flow. Show opens what the line stands for: an approval's exact action, or
/// the words of a door row this app does not know ("From the hub").
struct EventLine: View {
    let row: Row

    @State private var open = false

    var body: some View {
        let event = EventWords.of(row)
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(verbatim: "\(event.words) · \(ClockText.time(row.ts))")
                    .font(.footnote)
                    .foregroundStyle(Palette.ink2)
                    .fixedSize(horizontal: false, vertical: true)
                    .doorText()
                Spacer(minLength: 8)
                if event.detail != nil {
                    Button {
                        open.toggle()
                    } label: {
                        HStack(spacing: 4) {
                            Text(verbatim: open ? "Hide" : "Show")
                            Image(systemName: "chevron.right")
                                .rotationEffect(.degrees(open ? 90 : 0))
                                .accessibilityHidden(true)
                        }
                    }
                    .buttonStyle(QuietButtonStyle())
                    .accessibilityLabel(row.status == .approval ? (open ? "Hide the action" : "Show the action") : (open ? "Hide the hub's words" : "Show the hub's words"))
                }
            }
            if open, let detail = event.detail {
                Text(verbatim: detail)
                    .font(.footnote.monospaced())
                    .foregroundStyle(Palette.ink)
                    .padding(Metric.insetPadding)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(Palette.inset, in: RoundedRectangle(cornerRadius: Metric.insetCorner, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: Metric.insetCorner, style: .continuous).strokeBorder(Palette.line, lineWidth: Metric.hairline))
                    .doorText()
            }
        }
        .frame(minHeight: 24)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("row.event")
    }
}

/// An alert from the Mac's monitoring as a typed line: the triangle, its title in Body, any text under it, then who
/// sent it, how severe and when, in Footnote ink2 (AUDIT-DESIGN D6). Never drawn as Sentinel's reply (ISC-217). An
/// alert row in no form this app knows is "Alert", with Show for the door's words.
struct AlertLine: View {
    let row: Row

    @State private var open = false

    var body: some View {
        let parts = Self.parts(row)
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Image(systemName: "exclamationmark.triangle")
                    .font(.body.weight(.semibold))
                    .foregroundStyle(parts.urgent ? Palette.fail : Palette.wait)
                    .accessibilityHidden(true)
                Text(verbatim: parts.title)
                    .font(.body)
                    .foregroundStyle(Palette.ink)
                    .fixedSize(horizontal: false, vertical: true)
                    .doorText()
            }
            if let text = parts.text, parts.known || open {
                Text(verbatim: text)
                    .font(.subheadline)
                    .foregroundStyle(Palette.ink)
                    .fixedSize(horizontal: false, vertical: true)
                    .doorText()
            }
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(verbatim: "\(parts.meta) · \(ClockText.time(row.ts))")
                    .font(.footnote)
                    .foregroundStyle(Palette.ink2)
                    .fixedSize(horizontal: false, vertical: true)
                if !parts.known {
                    Spacer(minLength: 8)
                    Button {
                        open.toggle()
                    } label: {
                        Text(verbatim: open ? "Hide" : "Show")
                    }
                    .buttonStyle(QuietButtonStyle())
                        .accessibilityLabel(open ? "Hide the hub's words" : "Show the hub's words")
                }
            }
        }
        .padding(Metric.cardPadding)
        .frame(maxWidth: .infinity, alignment: .leading)
        .cardGround(.plain)
        .accessibilityElement(children: parts.known ? .combine : .contain)
        .accessibilityIdentifier("row.alert")
    }

    private static func parts(_ row: Row) -> (title: String, text: String?, meta: String, urgent: Bool, known: Bool) {
        if case .alert(let source, let severity, let title, let text)? = ThreadSentence.read(row) {
            return (title, text, "\(source), \(severity)", severity == "critical" || severity == "high", true)
        }
        return ("Alert", row.text, row.device.lowercased(), true, false)
    }
}
