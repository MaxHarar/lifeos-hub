import SentinelKit
import SwiftUI

/// The glance board (DESIGN.md § 11, PLAN § 4.5): only what the door reports. The live turn with its fixed activity
/// words and the time since the door accepted it, the queue, and the held line. In Flight and Today wait for the
/// door's glance routes (ISA F7), so the board does not draw them: it says only what is true now (ISC-145).
struct GlanceView: View {
    /// The board's id in the feed's scroll view: opening it from the folded line scrolls it into view.
    static let boardID = "board"

    let session: AppSession
    /// Set on iPhone when the board was opened from its folded line: the "Now" heading then folds it again.
    var fold: (() -> Void)? = nil

    var body: some View {
        TimelineView(.periodic(from: .now, by: 1)) { context in
            if let glance = session.glance(at: context.date) {
                VStack(alignment: .leading, spacing: 4) {
                    heading
                    NowRow(now: glance.now)
                    if let queue = glance.queueLine {
                        BoardRow(glyph: "circle", color: Palette.ink2, text: queue)
                    }
                    if let held = glance.heldLine {
                        BoardRow(glyph: "pause.circle", color: Palette.ink2, text: held)
                            .accessibilityIdentifier("glance.held")
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .id(Self.boardID)
                .accessibilityElement(children: .contain)
                .accessibilityIdentifier("glance.board")
            }
        }
    }

    @ViewBuilder
    private var heading: some View {
        if let fold {
            Button(action: fold) {
                HStack(spacing: 8) {
                    SectionLabel(title: "Now")
                    Spacer(minLength: 8)
                    Image(systemName: "chevron.right")
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(Palette.ink2)
                        .rotationEffect(.degrees(90))
                        .accessibilityHidden(true)
                }
                .frame(minHeight: Metric.hit)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityValue("Open")
            .accessibilityHint("Folds the board.")
            .accessibilityIdentifier("glance.folded")
        } else {
            SectionLabel(title: "Now")
                .padding(.bottom, 4)
        }
    }
}

/// The live turn: the working ring, its words, the elapsed time trailing, and "started 5:30 PM" beneath it.
struct NowRow: View {
    let now: GlanceModel.Now

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 12) {
            // Only a line that draws a glyph is indented; "Nothing running." starts under the heading (AUDIT-DESIGN D17).
            if now.mark != .none {
                Group {
                    switch now.mark {
                    case .working:
                        StatusRing(look: .working, size: 16)
                    case .waiting:
                        // The turn waits for him: the hand in the wait colour, as on the approval card (AUDIT-DESIGN D3).
                        Image(systemName: "hand.raised.fill")
                            .font(.system(size: 13, weight: .semibold))
                            .foregroundStyle(Palette.wait)
                            .frame(width: 16, height: 16)
                            .accessibilityHidden(true)
                    case .none:
                        EmptyView()
                    }
                }
                .alignmentGuide(.firstTextBaseline) { $0[VerticalAlignment.center] + 5 }
            }
            VStack(alignment: .leading, spacing: 2) {
                Text(verbatim: now.words)
                    .font(.subheadline)
                    .foregroundStyle(now.running ? Palette.ink : Palette.ink2)
                    .accessibilityIdentifier("glance.now")
                if let started = now.started {
                    Text(verbatim: started)
                        .font(.footnote)
                        .foregroundStyle(Palette.ink2)
                }
            }
            Spacer(minLength: 8)
            if let elapsed = now.elapsed {
                Text(verbatim: elapsed)
                    .font(.footnote)
                    .monospacedDigit()
                    .foregroundStyle(Palette.ink2)
                    .accessibilityIdentifier("glance.elapsed")
            }
        }
        .frame(minHeight: Metric.hit)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(spoken)
    }

    /// "Running a command, started 5:30 PM, 42 seconds so far" (DESIGN.md § 19).
    private var spoken: String {
        var parts = [now.words]
        if let started = now.started { parts.append(started) }
        if let seconds = now.elapsedSeconds { parts.append("\(seconds) second\(seconds == 1 ? "" : "s") so far") }
        return parts.joined(separator: ", ")
    }
}

/// One line of the board: a 16 pt glyph and the words, at least 44 pt tall.
struct BoardRow: View {
    let glyph: String
    let color: Color
    let text: String

    /// 16 pt at the default size, growing with the footnote glyph so a large one never spills out of its column.
    @ScaledMetric(relativeTo: .footnote) private var glyphWidth: CGFloat = 16

    var body: some View {
        HStack(spacing: 12) {
            Image(systemName: glyph)
                .font(.footnote)
                .foregroundStyle(color)
                .frame(width: glyphWidth)
                .accessibilityHidden(true)
            Text(verbatim: text)
                .font(.subheadline)
                .foregroundStyle(Palette.ink)
                .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
        }
        .frame(minHeight: Metric.hit)
        .accessibilityElement(children: .combine)
    }
}

/// The board folded into one line of counts at the end of the feed (iPhone, while something needs him). His tap
/// opens it in place; its "Now" heading folds it again.
struct FoldedBoardLine: View {
    let session: AppSession

    var body: some View {
        TimelineView(.periodic(from: .now, by: 1)) { context in
            Button {
                session.toggleBoard()
            } label: {
                HStack(spacing: 8) {
                    Text(verbatim: session.glance(at: context.date)?.foldedLine ?? "")
                        .font(.subheadline)
                        .monospacedDigit()
                        .foregroundStyle(Palette.ink2)
                        .multilineTextAlignment(.leading)
                    Spacer(minLength: 8)
                    Image(systemName: "chevron.right")
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(Palette.ink2)
                        .accessibilityHidden(true)
                }
                .frame(minHeight: Metric.hit)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityValue("Folded")
            .accessibilityHint("Opens the board.")
            .accessibilityIdentifier("glance.folded")
        }
    }
}
