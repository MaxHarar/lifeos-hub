import SentinelKit
import SwiftUI

/// A card of the common anatomy (DESIGN.md § 9): glyph and kind label, the clock time and Dismiss, then the door's
/// one line, whole. Door text is drawn with `Text(verbatim:)` and nothing on a card is parsed, linked or selectable.
struct CardView: View {
    let session: AppSession
    let item: FeedItem
    let zoom: Namespace.ID

    var body: some View {
        let look = CardLook.of(item.kind)
        if item.kind.isUnknown {
            UnknownCard(kind: item.kind)
        } else {
            VStack(alignment: .leading, spacing: 8) {
                CardHead(look: look, time: item.ts, dismiss: look.dismissable ? { session.dismiss(item) } : nil)
                Text(verbatim: item.title)
                    .font(.body)
                    .foregroundStyle(Palette.ink)
                    .fixedSize(horizontal: false, vertical: true)
                    .doorText()
            }
            .padding(Metric.cardPadding)
            .frame(maxWidth: .infinity, alignment: .leading)
            .cardGround(look.tone)
            .contentShape(RoundedRectangle(cornerRadius: Metric.cardCorner, style: .continuous))
            .onTapGesture { session.open(item) }
            .modifier(ZoomSource(id: ZoomID.of(item), zoom: zoom))
            .contextMenu {
                if look.dismissable { Button("Dismiss", systemImage: "xmark") { session.dismiss(item) } }
            }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(CardSpeech.label(look: look, item: item))
            .accessibilityAddTraits(.isButton)
            .accessibilityAction { session.open(item) }
            .accessibilityAction(named: "Dismiss") { if look.dismissable { session.dismiss(item) } }
            .accessibilityIdentifier("card.\(item.id)")
        }
    }
}

/// What VoiceOver reads for a card: "Failed, 5:31 PM. Couldn't read the Garmin export." (DESIGN.md § 19).
enum CardSpeech {
    static func label(look: CardLook, item: FeedItem) -> String {
        let time = ClockText.time(item.ts)
        let head = look.label.map { "\($0), \(time)" } ?? "Sentinel, \(time)"
        return "\(head). \(item.title)"
    }
}

/// The card's head: the kind's glyph and label at the leading edge, the time and Dismiss at the trailing edge.
struct CardHead: View {
    let look: CardLook
    let time: Date
    let dismiss: (() -> Void)?

    var body: some View {
        HStack(alignment: .center, spacing: 6) {
            if let glyph = look.glyph {
                Image(systemName: glyph)
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(look.glyphColor)
                    .accessibilityHidden(true)
            }
            if let label = look.label {
                Text(verbatim: label)
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(look.labelColor)
            }
            Spacer(minLength: 8)
            Text(verbatim: ClockText.time(time))
                .font(.footnote)
                .monospacedDigit()
                .foregroundStyle(Palette.ink2)
            if let dismiss {
                DismissButton(action: dismiss)
            }
        }
        .frame(minHeight: 20)
    }
}

/// Dismiss: an `xmark` drawn 24 pt in a 44 pt hit area, overhanging the card's padding so the head keeps its height.
struct DismissButton: View {
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Image(systemName: "xmark")
                .font(.footnote.weight(.semibold))
                .foregroundStyle(Palette.ink2)
                .frame(width: Metric.dismissDrawn, height: Metric.dismissDrawn)
                .frame(width: Metric.hit, height: Metric.hit)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        // The 44 pt square keeps its own frame; only the head's layout is spared its extra height and the card's
        // trailing padding absorbs the overhang, so the glyph lines up with the card's text edge.
        .padding(.vertical, -((Metric.hit - Metric.dismissDrawn) / 2))
        .padding(.trailing, -((Metric.hit - Metric.dismissDrawn) / 2))
        .fixedGlyph("Dismiss", systemImage: "xmark")
        .accessibilityLabel("Dismiss")
        .accessibilityIdentifier("card.dismiss")
    }
}

/// "This version of the app can't show this item." with the kind's name in mono beneath it, and nothing else
/// (ISC-137): no buttons, no tap, nothing fetched.
struct UnknownCard: View {
    let kind: CardKind

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(verbatim: CardLook.unknownWords)
                .font(.body)
                .foregroundStyle(Palette.ink)
            if case .unknown(let raw) = kind {
                Text(verbatim: raw)
                    .font(.footnote.monospaced())
                    .foregroundStyle(Palette.ink2)
            }
        }
        .padding(Metric.cardPadding)
        .frame(maxWidth: .infinity, alignment: .leading)
        .cardGround(.plain)
        .doorText()
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("card.unknown")
    }
}

/// A card that closed while he was on the feed: one line on the surface, where the card was, until he leaves.
struct ClosedLine: View {
    let closed: AppModel.Closed

    var body: some View {
        HStack(spacing: 8) {
            Image(systemName: glyph)
                .font(.footnote.weight(.semibold))
                .foregroundStyle(color)
                .accessibilityHidden(true)
            Text(verbatim: closed.closing.words())
                .font(.subheadline)
                .foregroundStyle(color)
            Spacer(minLength: 0)
        }
        .padding(.horizontal, Metric.cardPadding)
        .frame(minHeight: Metric.hit)
        .cardGround(.plain)
        .accessibilityElement(children: .combine)
        .accessibilityIdentifier("card.closed.\(closed.item.id)")
    }

    private var glyph: String {
        switch closed.closing {
        case .approved: return "checkmark"
        case .denied: return "xmark"
        case .expired: return "clock"
        case .chosen, .answered: return "checkmark"
        case .dismissed: return "xmark"
        case .cleared: return "minus"
        }
    }

    private var color: Color {
        if case .approved = closed.closing { return Palette.done }
        return Palette.ink2
    }
}

/// Placeholder rows after unlocking, until the door's first feed answer (ISC-143): the card's shape with two
/// still bars, no shimmer and no words from the door.
struct PlaceholderCards: View {
    var body: some View {
        VStack(spacing: Metric.cardGap) {
            ForEach(0..<2, id: \.self) { index in
                VStack(alignment: .leading, spacing: 10) {
                    Capsule().fill(Palette.line).frame(width: 96, height: 10)
                    Capsule().fill(Palette.line).frame(maxWidth: index == 0 ? .infinity : 220).frame(height: 12)
                    Capsule().fill(Palette.line).frame(width: 180, height: 12)
                }
                .padding(Metric.cardPadding)
                .frame(maxWidth: .infinity, alignment: .leading)
                .cardGround(.plain)
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("Waiting for the hub's first answer")
        .accessibilityIdentifier("feed.placeholder")
    }
}

/// The source of the zoom into a task, keyed the same way the task screen reads it.
enum ZoomID {
    static func of(_ item: FeedItem) -> String? {
        AppModel.task(for: item).flatMap(of)
    }

    static func of(_ task: AppModel.Task) -> String? {
        switch task {
        case .approval(let id), .question(let id): return "card-\(id)"
        case .conversation(let anchor?): return "row-\(anchor)"
        case .conversation(nil): return nil
        }
    }
}

struct ZoomSource: ViewModifier {
    let id: String?
    let zoom: Namespace.ID

    func body(content: Content) -> some View {
        #if os(iOS)
        if let id {
            content.matchedTransitionSource(id: id, in: zoom)
        } else {
            content
        }
        #else
        content
        #endif
    }
}
