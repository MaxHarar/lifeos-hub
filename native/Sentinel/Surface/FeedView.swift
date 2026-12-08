import SentinelKit
import SwiftUI

/// The feed (DESIGN.md § 5, wireframes P1, P2, P6): only what needs him, waiting approvals first and oldest first,
/// then the other cards newest first; or "Nothing needs you." with the last thing finished and the board open. A card
/// that closes stays as a one-line closed state until he leaves the feed, and new cards wait behind "N new" while he
/// is looking (R1), so nothing moves under his finger.
struct FeedView: View {
    let session: AppSession
    let zoom: Namespace.ID
    let wide: Bool

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Namespace private var rotor

    var body: some View {
        if let s = session.surface {
            let entries = s.model.entries
            let cards = entries.compactMap { entry -> FeedItem? in
                if case .card(let item) = entry { return item }
                return nil
            }
            let approvals = cards.filter { $0.kind == .approval && $0.approval != nil }
            VStack(alignment: .leading, spacing: Metric.sectionGap) {
                ConnectionNotice(session: session)
                if let line = s.feed.staleLine() {
                    StaleLine(line: line)
                }
                if s.feed.isPlaceholder {
                    PlaceholderCards()
                } else if !entries.isEmpty {
                    VStack(alignment: .leading, spacing: Metric.cardGap) {
                        // No "Needs you 0" over a closed line: the quiet line below says it (AUDIT-DESIGN D7).
                        if !cards.isEmpty || s.model.newCount > 0 {
                            FeedHeader(session: session, count: cards.count, newCount: s.model.newCount)
                        }
                        ForEach(entries) { entry in
                            Group {
                                switch entry {
                                case .card(let item):
                                    card(item, approvals: approvals)
                                        .accessibilityRotorEntry(id: item.id, in: rotor)
                                case .closed(let closed):
                                    ClosedLine(closed: closed)
                                }
                            }
                            .transition(Motion.arrival(reduceMotion))
                        }
                    }
                    .animation(Motion.layout(reduceMotion), value: entries.map(\.id))
                }
                if cards.isEmpty && !s.feed.isPlaceholder {
                    QuietState(session: session)
                        .transition(.opacity)
                }
                if !s.feed.isPlaceholder, session.glance()?.showsBoard ?? true {
                    board(hasCards: !cards.isEmpty, boardOpen: s.model.boardOpen)
                }
            }
            // The feed's own space: a card's frame in it changes when the card moves among the cards or resizes, and
            // never when the feed scrolls (ApprovalGate, AUDIT-DESIGN D9).
            .coordinateSpace(.named(FeedSpace.name))
            .padding(.vertical, 12)
            .animation(Motion.layout(reduceMotion), value: cards.isEmpty)
            .accessibilityElement(children: .contain)
            .accessibilityRotor("Needs you") {
                ForEach(cards) { item in
                    AccessibilityRotorEntry(Text(verbatim: rotorLabel(item)), id: item.id, in: rotor)
                }
            }
            .accessibilityIdentifier("feed")
        }
    }

    @ViewBuilder
    private func card(_ item: FeedItem, approvals: [FeedItem]) -> some View {
        if item.kind == .approval, let approval = item.approval {
            let index = (approvals.firstIndex { $0.id == item.id } ?? 0) + 1
            ApprovalCardView(session: session, item: item, card: approval,
                             position: ApprovalTextLayout.position(index, of: approvals.count), zoom: zoom, wide: wide)
        } else if item.kind == .question, let question = QuestionCardModel(item: item) {
            QuestionCardView(session: session, item: item, question: question, zoom: zoom)
        } else {
            CardView(session: session, item: item, zoom: zoom)
        }
    }

    /// iPhone: the board folds into one line while something needs him and opens in place on his tap; with nothing
    /// to do it is open. Open, its "Now" heading carries the chevron that folds it, so the folded line's words are not
    /// said twice (AUDIT-DESIGN D7). Wide: always open beneath the feed.
    @ViewBuilder
    private func board(hasCards: Bool, boardOpen: Bool) -> some View {
        if wide || !hasCards {
            GlanceView(session: session)
        } else if boardOpen {
            GlanceView(session: session, fold: { session.toggleBoard() })
                .transition(.opacity)
        } else {
            FoldedBoardLine(session: session)
        }
    }

    private func rotorLabel(_ item: FeedItem) -> String {
        if let tool = item.approval?.tool { return ApprovalNaming.arrival(tool: tool) }
        return CardSpeech.label(look: .of(item.kind), item: item)
    }
}

/// "Needs you  2", and "2 new" when cards arrived while he was looking: his tap draws them (R1).
struct FeedHeader: View {
    let session: AppSession
    let count: Int
    let newCount: Int

    var body: some View {
        HStack(spacing: 8) {
            SectionLabel(title: "Needs you", count: count)
            Spacer(minLength: 8)
            if newCount > 0 {
                Button {
                    session.revealNew()
                } label: {
                    Text(verbatim: "\(newCount) new")
                        .font(.footnote.weight(.semibold))
                        .monospacedDigit()
                        .foregroundStyle(Palette.accentText)
                        .padding(.horizontal, 12)
                        .frame(minHeight: Metric.hit)
                        .contentShape(Capsule())
                }
                .buttonStyle(.plain)
                .glassEffect(.regular.interactive(), in: Capsule())
                .accessibilityLabel("\(newCount) new")
                .accessibilityHint("Shows the new cards.")
                .accessibilityIdentifier("feed.new")
            }
        }
        .frame(minHeight: Metric.hit)
    }
}

/// "Nothing needs you." and the last thing finished, or "Nothing has finished yet." (ISC-65).
struct QuietState: View {
    let session: AppSession

    var body: some View {
        if let glance = session.glance() {
            VStack(alignment: .leading, spacing: 4) {
                if let quiet = glance.quietLine {
                    Text(verbatim: quiet)
                        .font(.title2.weight(.semibold))
                        .foregroundStyle(Palette.ink)
                        .fixedSize(horizontal: false, vertical: true)
                        .accessibilityAddTraits(.isHeader)
                        .accessibilityIdentifier("feed.quiet")
                }
                if let line = glance.lastFinishedLine {
                    Text(verbatim: line)
                        .font(.footnote)
                        .monospacedDigit()
                        .foregroundStyle(Palette.ink2)
                        .padding(.top, 4)
                }
                if let title = glance.lastFinishedTitle {
                    Text(verbatim: title)
                        .font(.body)
                        .foregroundStyle(Palette.ink)
                        .fixedSize(horizontal: false, vertical: true)
                        .doorText()
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}

/// While the hub is out of reach with cards still drawn: "Showing what was here at 2:01 AM." Approvals are gone from
/// the feed while it is stale (ISC-104).
struct StaleLine: View {
    let line: String

    var body: some View {
        Text(verbatim: line)
            .font(.subheadline)
            .foregroundStyle(Palette.ink)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
            .accessibilityIdentifier("feed.stale")
    }
}

/// The connection in words (DESIGN.md § 15): "Reconnecting…" after one failed read; after two, the hub out of reach,
/// what to check, and Try Again.
struct ConnectionNotice: View {
    let session: AppSession

    var body: some View {
        switch session.surface?.connection {
        case .offline?:
            VStack(alignment: .leading, spacing: 12) {
                Text(verbatim: ThisDevice.unreachableWords)
                    .font(.body)
                    .foregroundStyle(Palette.ink)
                    .fixedSize(horizontal: false, vertical: true)
                Button {
                    session.retry()
                } label: {
                    Text(verbatim: "Try Again").padding(.horizontal, 8)
                }
                .buttonStyle(OutlineCapsuleStyle())
                .fixedSize()
                .accessibilityIdentifier("feed.tryAgain")
            }
            .padding(Metric.cardPadding)
            .frame(maxWidth: .infinity, alignment: .leading)
            .cardGround(.plain)
            .accessibilityElement(children: .contain)
            .accessibilityIdentifier("feed.offline")
        case .connecting?:
            Text(verbatim: Notices.reconnecting)
                .font(.subheadline)
                .foregroundStyle(Palette.ink2)
                .frame(minHeight: Metric.hit)
                .accessibilityIdentifier("feed.reconnecting")
        default:
            EmptyView()
        }
    }
}

/// "Dismissed" with Undo for 4 seconds, on glass: a transient capsule, not content.
struct UndoCapsule: View {
    let session: AppSession

    var body: some View {
        if session.undo != nil {
            HStack(spacing: 12) {
                Text(verbatim: "Dismissed")
                    .font(.subheadline)
                    .foregroundStyle(Palette.ink)
                Button {
                    session.undoDismiss()
                } label: {
                    Text(verbatim: "Undo")
                }
                .buttonStyle(QuietButtonStyle())
                .accessibilityIdentifier("undo.button")
            }
            .padding(.horizontal, 18)
            .glassEffect(.regular, in: Capsule())
            .accessibilityElement(children: .contain)
            .accessibilityLabel("Dismissed")
            .accessibilityIdentifier("undo.capsule")
            .transition(.opacity)
        }
    }
}
