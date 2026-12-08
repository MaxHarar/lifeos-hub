import SentinelKit
import SwiftUI

/// The one conversation (DESIGN.md § 10, wireframe P4): his messages and Sentinel's replies in the reading column,
/// what a run did as quiet lines, the live state at the end, and the composer. "N approvals waiting" sits at the top;
/// a reply that lands while he is scrolled up waits behind "New reply" instead of moving the page.
struct ConversationView: View {
    let session: AppSession
    let anchor: Int?
    let wide: Bool

    @State private var position = ScrollPosition(idType: Int.self)
    @State private var atBottom = true
    @State private var unseenReply = false
    @State private var anchored = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        let s = session.surface
        let rows = s?.rows ?? []
        let choices = ThreadSentence.choiceLabels(rows)
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 20) {
                if !rows.isEmpty {
                    Button {
                        session.loadEarlier()
                    } label: {
                        Text(verbatim: "Show Earlier")
                    }
                    .buttonStyle(QuietButtonStyle())
                    .frame(maxWidth: .infinity)
                    .accessibilityIdentifier("conversation.earlier")
                }
                if rows.isEmpty && s?.turn == nil && s?.threadLoaded == true {
                    FirstRun(session: session)
                }
                ForEach(rows) { row in
                    VStack(alignment: .leading, spacing: 8) {
                        RowView(session: session, row: row, choiceLabel: choices[row.id])
                        if let chip = s?.chip, chip.replyRowID == row.id {
                            OpenChip(session: session, chip: chip)
                        }
                    }
                    .id(row.id)
                    .onScrollVisibilityChange(threshold: 0.6) { visible in
                        if visible { session.rowSeen(row.id) }
                    }
                }
                if let turn = s?.turn {
                    LiveTurnView(session: session, turn: turn, rows: rows)
                }
                if let chip = s?.chip, chip.replyRowID.map({ id in !rows.contains { $0.id == id } }) ?? true {
                    OpenChip(session: session, chip: chip)
                }
            }
            .padding(.vertical, 16)
            .readingColumn(regular: wide)
            .scrollTargetLayout()
        }
        .scrollPosition($position)
        .defaultScrollAnchor(.bottom)
        // The bar holds bare text ("Conversation", the device stamp of a row beside Speak replies): a hard edge keeps
        // rows from reading through it (AUDIT-DESIGN D12; Apple, ScrollEdgeEffectStyle.hard).
        .scrollEdgeEffectStyle(.hard, for: .top)
        .scrollDismissesKeyboard(.interactively)
        .onScrollGeometryChange(for: Bool.self) { geo in
            geo.visibleRect.maxY >= geo.contentSize.height - 48
        } action: { _, bottom in
            atBottom = bottom
            if bottom { unseenReply = false }
        }
        .onChange(of: rows.last?.id) { _, _ in
            guard let last = rows.last else { return }
            if atBottom {
                withAnimation(Motion.layout(reduceMotion)) { position.scrollTo(edge: .bottom) }
            } else if RowStyle.of(last) == .reply {
                unseenReply = true
            }
        }
        .onChange(of: rows.count, initial: true) { _, _ in scrollToAnchor(rows) }
        .background(Palette.ground.ignoresSafeArea())
        .safeAreaBar(edge: .top) {
            // The waiting line sits under the bar, never in the list: the list opens at its newest row, so a line at
            // its top was off screen in any thread taller than the screen (AUDIT-DESIGN D5, DESIGN.md line 366).
            VStack(alignment: .leading, spacing: 0) {
                ConversationBar(session: session, wide: wide)
                // On iPhone the feed and its offline notice are behind this screen: the notice is pinned here too, with
                // Try Again (AUDIT-DESIGN D10). Wide, the feed beside it already shows it.
                if !wide {
                    ConnectionNotice(session: session)
                        .readingColumn(regular: wide)
                        .padding(.bottom, 6)
                }
                ApprovalsWaitingLine(session: session)
                    .readingColumn(regular: wide)
            }
        }
        .safeAreaBar(edge: .bottom) {
            VStack(spacing: 8) {
                if unseenReply {
                    Button {
                        unseenReply = false
                        withAnimation(Motion.layout(reduceMotion)) { position.scrollTo(edge: .bottom) }
                    } label: {
                        HStack(spacing: 6) {
                            Image(systemName: "arrow.down").font(.footnote.weight(.semibold)).accessibilityHidden(true)
                            Text(verbatim: "New reply").font(.subheadline.weight(.semibold))
                        }
                        .foregroundStyle(Palette.accentText)
                        .padding(.horizontal, 16)
                        .frame(minHeight: Metric.hit)
                        .contentShape(Capsule())
                    }
                    .buttonStyle(.plain)
                    .glassEffect(.regular.interactive(), in: Capsule())
                    .transition(.opacity)
                    .accessibilityIdentifier("conversation.newReply")
                }
                Composer(session: session)
            }
            .animation(Motion.arrive, value: unseenReply)
        }
        .onAppear { session.conversationOnScreen = true }
        .onDisappear { session.conversationOnScreen = false }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("conversation")
    }

    /// A card's row: once it is held, the page centres on it, once.
    private func scrollToAnchor(_ rows: [Row]) {
        guard let anchor, !anchored, rows.contains(where: { $0.id == anchor }) else { return }
        anchored = true
        position.scrollTo(id: anchor, anchor: .center)
    }
}

/// "Conversation", the way back on iPhone, and Speak replies when the hub has voice.
struct ConversationBar: View {
    let session: AppSession
    let wide: Bool

    var body: some View {
        HStack(spacing: 12) {
            if wide {
                Text(verbatim: "Conversation")
                    .font(.headline)
                    .foregroundStyle(Palette.ink)
                    .accessibilityAddTraits(.isHeader)
                    .frame(minHeight: Metric.hit)
            } else {
                let back = session.backTitle
                BackButton(title: back.title, spoken: back.spoken) { session.back() }
            }
            Spacer(minLength: 8)
            if !wide && session.surface?.connection == .offline {
                // The broken ring and the status word, as on the feed's bar (AUDIT-DESIGN D10, DESIGN.md line 488).
                HStack(spacing: 6) {
                    StatusRing(look: .offline, size: 18)
                    Text(verbatim: "Offline")
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(Palette.ink2)
                }
                .accessibilityElement(children: .combine)
                .accessibilityIdentifier("conversation.offline")
            }
            if session.capability?.voice == true {
                SpeakToggle(session: session)
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 6)
        .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
    }
}

/// A speaker glyph whose accessible name is "Speak replies", as on the web.
struct SpeakToggle: View {
    let session: AppSession

    var body: some View {
        Button {
            session.speakReplies.toggle()
            if !session.speakReplies { session.stopSpeaking() }
        } label: {
            Image(systemName: session.speakReplies ? "speaker.wave.2.fill" : "speaker.slash")
                .font(.body.weight(.medium))
                .foregroundStyle(session.speakReplies ? Palette.accentText : Palette.ink2)
                .frame(width: Metric.slotDrawn, height: Metric.slotDrawn)
        }
        .buttonStyle(.glass)
        .buttonBorderShape(.circle)
        .frame(minWidth: Metric.hit, minHeight: Metric.hit)
        .fixedGlyph("Speak replies", systemImage: session.speakReplies ? "speaker.wave.2.fill" : "speaker.slash")
        .accessibilityLabel("Speak replies")
        .accessibilityValue(session.speakReplies ? "On" : "Off")
        .accessibilityAddTraits(.isToggle)
        .accessibilityIdentifier("conversation.speak")
    }
}

/// "1 approval waiting" under the conversation's bar: one 44 pt row in the wait colour that opens the oldest.
struct ApprovalsWaitingLine: View {
    let session: AppSession

    var body: some View {
        let waiting = session.approvalsWaiting
        if let first = waiting.first {
            Button {
                session.open(first)
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: "hand.raised")
                        .accessibilityHidden(true)
                    Text(verbatim: ApprovalNaming.waiting(waiting.count))
                    Spacer(minLength: 8)
                    Image(systemName: "chevron.right")
                        .accessibilityHidden(true)
                }
                .font(.footnote.weight(.semibold))
                .foregroundStyle(Palette.wait)
                .padding(.horizontal, 14)
                .frame(minHeight: Metric.hit)
                .contentShape(Capsule())
            }
            .buttonStyle(.plain)
            .glassEffect(.regular.interactive(), in: Capsule())
            .padding(.bottom, 6)
            .accessibilityHint("Opens the oldest.")
            .accessibilityIdentifier("conversation.approvals")
        }
    }
}

/// An empty thread: what this is, and three examples that fill the box without sending (the web's words).
struct FirstRun: View {
    let session: AppSession
    static let examples = ["What should I focus on today?", "Help me plan this week.", "What do you know about my goals?"]

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(verbatim: "One conversation with Sentinel, kept on your hub and the same on every device.")
                .font(.title3.weight(.semibold))
                .foregroundStyle(Palette.ink)
                .fixedSize(horizontal: false, vertical: true)
            ForEach(Self.examples, id: \.self) { example in
                Button {
                    session.draft = example
                } label: {
                    Text(verbatim: example)
                        .font(.subheadline)
                        .foregroundStyle(Palette.ink)
                        .padding(.horizontal, 14)
                        .frame(minHeight: Metric.hit)
                        .background(Palette.inset, in: Capsule())
                        .overlay(Capsule().strokeBorder(Palette.line, lineWidth: Metric.hairline))
                        .contentShape(Capsule())
                }
                .buttonStyle(.plain)
                .accessibilityHint("Puts this in the box. It isn't sent.")
            }
        }
        .padding(.top, 24)
        .accessibilityIdentifier("conversation.firstRun")
    }
}

/// This device's turn: his words in place until the hub returns his row, the reply as it streams, and the live state
/// in words with the time since the hub accepted it.
struct LiveTurnView: View {
    let session: AppSession
    let turn: TurnState
    let rows: [Row]

    var body: some View {
        let live = turn.live
        let mineHeld = rows.contains { $0.clientID == turn.clientID }
        let replyHeld = live.replyID.map { id in rows.contains { $0.id == id } } ?? false
        VStack(alignment: .leading, spacing: 16) {
            if !mineHeld && turn.question == nil {
                MineBlock(text: turn.text, meta: live.phase == .sending ? "Sending" : DeviceName.meta(device: AppSession.deviceID(),
                                                                                                        time: ClockText.time(turn.acceptedAt ?? session.doorNow())))
                    .accessibilityIdentifier("row.mine.pending")
            }
            if !replyHeld && !live.streamedText.isEmpty {
                VStack(alignment: .leading, spacing: 6) {
                    Text(verbatim: "Sentinel")
                        .font(.footnote)
                        .foregroundStyle(Palette.ink2)
                    ReplyText(session: session, text: live.streamedText)
                }
                .accessibilityIdentifier("row.reply.live")
            }
            if live.phase != .done {
                LiveStatusLine(session: session, turn: turn)
            }
        }
    }
}

/// The ring and the status in words, with the elapsed time on the door's clock: "Working: Running a command 0:42".
struct LiveStatusLine: View {
    let session: AppSession
    let turn: TurnState

    var body: some View {
        let words = turn.live.lineStatus(awaitingApproval: turn.awaitingApproval)
        let failed = turn.live.phase == .failed
        if !words.isEmpty {
            TimelineView(.periodic(from: .now, by: 1)) { context in
                HStack(spacing: 10) {
                    if failed {
                        Image(systemName: turn.live.error?.code == "stopped" ? "stop.circle" : "exclamationmark.triangle")
                            .font(.footnote.weight(.semibold))
                            .foregroundStyle(turn.live.error?.code == "stopped" ? Palette.ink2 : Palette.fail)
                            .accessibilityHidden(true)
                    } else {
                        StatusRing(look: .working, size: 16)
                    }
                    Text(verbatim: words)
                        .font(.subheadline)
                        .foregroundStyle(failed ? Palette.ink2 : Palette.ink)
                    if !failed, let started = turn.acceptedAt {
                        Text(verbatim: Self.elapsed(session.doorNow(context.date).timeIntervalSince(started)))
                            .font(.subheadline)
                            .monospacedDigit()
                            .foregroundStyle(Palette.ink2)
                    }
                    Spacer(minLength: 0)
                }
                .frame(minHeight: Metric.hit)
                .accessibilityElement(children: .combine)
                .accessibilityIdentifier("conversation.live")
            }
        }
    }

    static func elapsed(_ seconds: TimeInterval) -> String {
        let s = max(0, Int(seconds))
        return s >= 3600 ? String(format: "%d:%02d:%02d", s / 3600, s / 60 % 60, s % 60) : String(format: "%d:%02d", s / 60, s % 60)
    }
}
