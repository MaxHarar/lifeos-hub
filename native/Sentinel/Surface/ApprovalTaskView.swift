import SentinelKit
import SwiftUI

/// The approval task (DESIGN.md § 10, wireframes P3 and W2): the page itself scrolls, never a box inside a box; on
/// iPhone and iPad Deny and Approve are pinned on glass at the bottom with the countdown in the top bar. On the Mac
/// the two buttons sit under the end marker, because a window's bottom edge is often dragged off the screen.
struct ApprovalTaskView: View {
    let session: AppSession
    let cardID: Int
    let wide: Bool

    @State private var gate = ApprovalGate(appearedAt: uptime())
    @State private var band: CGRect = .zero
    /// Counts the resizes reported to the gate, so the inset checks the end again after each.
    @State private var moves = 0
    /// What the inset has measured; the task always shows the whole action.
    @State private var measured = ActionInset.Measurements()
    @Environment(\.legibilityWeight) private var legibilityWeight

    var body: some View {
        let model = session.surface?.model
        let item = model?.item(cardID)
        let card = model?.closed[cardID] == nil ? item?.approval : nil
        ScrollView {
            VStack(alignment: .leading, spacing: 12) {
                if let card, let item {
                    let layout = ApprovalTextLayout(card: card)
                    ApprovalHead(session: session, card: card, showsCountdown: false)
                    ApprovalCounts(card: card, layout: layout, position: nil)
                    ActionInset(layout: layout,
                                plan: measured.plan(layout, allowsPreview: false, bold: legibilityWeight == .bold),
                                measured: $measured, gate: $gate, moves: moves)
                        // In the task the page scrolls and nothing arrives above the action, so only a change of size
                        // (a rotation, a resized window, a new text size) is a move; a scroll never disarms the
                        // buttons (AUDIT-DESIGN D9).
                        .onGeometryChange(for: CGSize.self) { $0.size } action: { _ in
                            gate.moved(at: uptime())
                            moves &+= 1
                        }
                    #if os(macOS)
                    DecisionButtons(session: session, item: item, card: card, gate: gate)
                    #endif
                    GateLine(session: session, card: card, gate: gate)
                    DecisionNotice(session: session, item: item)
                } else {
                    SettledView(session: session, cardID: cardID)
                }
            }
            .padding(.vertical, 16)
            .readingColumn(regular: wide)
            .environment(\.clearBand, band)
        }
        // The countdown is bare text beside the back button: a hard top edge keeps the action from reading through it
        // (AUDIT-DESIGN D12).
        .scrollEdgeEffectStyle(.hard, for: .top)
        .measuresClearBand($band)
        .background(Palette.ground.ignoresSafeArea())
        .safeAreaBar(edge: .top) {
            TaskBar(session: session, wide: wide) {
                if let card { CountdownText(session: session, expires: card.expires) }
            }
        }
        #if os(iOS)
        .safeAreaBar(edge: .bottom) {
            if let card, let item {
                DecisionButtons(session: session, item: item, card: card, gate: gate)
                    .padding(.horizontal, 16)
                    .padding(.vertical, 10)
                    .readingColumn(regular: wide)
                    .glassEffect(.regular, in: RoundedRectangle(cornerRadius: 28, style: .continuous))
                    .padding(.horizontal, 8)
                    .padding(.bottom, 4)
            }
        }
        #endif
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("approval.task")
    }
}

/// An approval that is no longer waiting: what happened to it, and, when another device settled it, that this one
/// did not (R11). The words stay until he moves on. "No longer waiting" only when nothing better is known: never under
/// "Denied 2:00 AM" (AUDIT-DESIGN D8).
struct SettledView: View {
    let session: AppSession
    let cardID: Int

    var body: some View {
        let closed = session.surface?.model.closed[cardID]
        let note = session.surface?.model.settledNote
        VStack(alignment: .leading, spacing: 12) {
            if let closed {
                ClosedLine(closed: closed)
            }
            if let line = note ?? (closed == nil ? AppModel.Closing.cleared.words() : nil) {
                Text(verbatim: line)
                    .font(.body)
                    .foregroundStyle(Palette.ink)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("approval.settled")
            }
        }
    }
}

/// A task's top bar: the one way back, a title, and the trailing control (the countdown, Speak replies).
struct TaskBar<Trailing: View>: View {
    let session: AppSession
    let wide: Bool
    var title: String?
    @ViewBuilder var trailing: Trailing

    init(session: AppSession, wide: Bool, title: String? = nil, @ViewBuilder trailing: () -> Trailing) {
        self.session = session
        self.wide = wide
        self.title = title
        self.trailing = trailing()
    }

    var body: some View {
        HStack(spacing: 12) {
            if wide {
                BackButton(title: "Conversation", spoken: "Back to the conversation") { session.back() }
            } else {
                let back = session.backTitle
                BackButton(title: back.title, spoken: back.spoken) { session.back() }
            }
            if let title {
                Text(verbatim: title)
                    .font(.headline)
                    .foregroundStyle(Palette.ink)
                    .lineLimit(1)
                    .accessibilityAddTraits(.isHeader)
            }
            Spacer(minLength: 8)
            trailing
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 6)
        .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
    }
}
