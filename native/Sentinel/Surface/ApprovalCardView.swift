import SentinelKit
import SwiftUI

/// The approval card in the feed (DESIGN.md § 9, wireframe P1): the door's action whole and answered in place when it
/// takes 12 lines or fewer on screen; otherwise its first 8 lines on screen, what they leave out ("36 more lines",
/// "Line 3 continues, then 1 more line") and Read the Whole Action, with no Approve. In the wide layout, while its
/// task is open on the right, it shrinks to its head and counts.
struct ApprovalCardView: View {
    let session: AppSession
    let item: FeedItem
    let card: ApprovalCard
    let position: String?
    let zoom: Namespace.ID
    let wide: Bool

    @State private var gate = ApprovalGate(appearedAt: uptime())
    @State private var innerWidth: CGFloat = 0
    /// What the inset has measured. The card keeps it, not the inset, so it outlives any one drawing of the inset:
    /// the form and the buttons are chosen from it, and an inset drawn again after its task closed on the right
    /// starts from what was already measured (round 3, R3-3).
    @State private var measured = ActionInset.Measurements()
    /// Counts the moves reported to the gate, so the inset checks the end again after each.
    @State private var moves = 0
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.legibilityWeight) private var legibilityWeight

    var body: some View {
        let layout = ApprovalTextLayout(card: card)
        let openOnRight = wide && session.surface?.model.surface == .task(.approval(card: item.id))
        let plan = measured.plan(layout, allowsPreview: true, bold: legibilityWeight == .bold)
        let summary = plan?.summary ?? ActionCut.summary(layout, estimatedColumns: estimatedColumns(layout))
        let whole = summary.form == .whole
        VStack(alignment: .leading, spacing: 8) {
            ApprovalHead(session: session, card: card, showsCountdown: true)
            ApprovalCounts(card: card, layout: layout, position: position)
            if openOnRight {
                Text(verbatim: "Open on the right")
                    .font(.footnote)
                    .foregroundStyle(Palette.ink2)
            } else {
                // One inset in both forms, so nothing it measured is lost when the form changes.
                ActionInset(layout: layout, plan: plan, measured: $measured, gate: $gate, moves: moves)
                    .padding(.vertical, 4)
                if whole {
                    DecisionButtons(session: session, item: item, card: card, gate: gate)
                    // Under the buttons, so what it says never repeats the label above it and its words can change
                    // without moving them (AUDIT-DESIGN D2).
                    GateLine(session: session, card: card, gate: gate)
                    DecisionNotice(session: session, item: item)
                } else {
                    if !summary.moreText.isEmpty {
                        Text(verbatim: summary.moreText)
                            .font(.footnote)
                            .foregroundStyle(Palette.ink2)
                            .fixedSize(horizontal: false, vertical: true)
                            .accessibilityIdentifier("approval.more")
                    }
                    Button {
                        session.open(item)
                    } label: {
                        Text(verbatim: "Read the Whole Action")
                    }
                    .buttonStyle(OutlineCapsuleStyle())
                    .accessibilityIdentifier("approval.readAll")
                    DecisionNotice(session: session, item: item)
                }
            }
        }
        .padding(Metric.cardPadding)
        .frame(maxWidth: .infinity, alignment: .leading)
        // Measured once before it is drawn: the card's width decides how the action is cut, so it is never guessed.
        .opacity(innerWidth > 0 ? 1 : 0)
        .cardGround(.wait)
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { innerWidth = $0 }
        // A move among the cards or a change of size resets the gate (ISC-147). The frame is read in the feed's own
        // coordinate space, which scrolling does not change, so a scroll never disarms the buttons (AUDIT-DESIGN D9).
        // The countdown's text never changes the frame.
        .onGeometryChange(for: CGRect.self) { $0.frame(in: .named(FeedSpace.name)) } action: { _ in
            gate.moved(at: uptime())
            moves &+= 1
        }
        .contentShape(RoundedRectangle(cornerRadius: Metric.cardCorner, style: .continuous))
        .onTapGesture { if !whole && !openOnRight { session.open(item) } }
        .modifier(ZoomSource(id: ZoomID.of(item), zoom: zoom))
        .contextMenu {
            Button("Copy Action", systemImage: "doc.on.doc") { Pasteboard.copy(ClipboardPolicy.action(card, now: Date())) }
        }
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("approval.card.\(item.id)")
    }

    /// Cells per row inside the inset before it has measured itself: the same sum from the card's width (the inset
    /// spans it less the card's padding). Until the card has been measured it is hidden, and one cell is assumed,
    /// which only ever chooses the preview.
    private func estimatedColumns(_ layout: ApprovalTextLayout) -> Int {
        guard innerWidth > 0 else { return 1 }
        let cell = MonoCell.width(typeSize)
        let text = ActionInset.textWidth(insetWidth: innerWidth - 2 * Metric.cardPadding, gutterDigits: layout.gutterDigits, cell: cell)
        return max(1, ActionInset.columns(textWidth: text, cell: cell))
    }
}

/// The feed's content, named so a card's frame can be read in it: scrolling moves the content, not a card within it.
enum FeedSpace {
    nonisolated static let name = "feed.content"
}

/// `hand.raised` and "Approval needed" in the wait colour; the countdown at the trailing edge on the door's clock.
struct ApprovalHead: View {
    let session: AppSession
    let card: ApprovalCard
    let showsCountdown: Bool

    @Environment(\.dynamicTypeSize) private var typeSize

    var body: some View {
        // At the accessibility sizes the countdown goes beneath the title, text above secondary items (DESIGN.md § 6):
        // beside it, the slot as wide as "10:00 left" left "Approval needed" a column one syllable wide at AX5.
        if typeSize.isAccessibilitySize {
            VStack(alignment: .leading, spacing: 4) {
                title
                if showsCountdown { CountdownText(session: session, expires: card.expires, leading: true) }
            }
        } else {
            HStack(spacing: 6) {
                title
                Spacer(minLength: 8)
                if showsCountdown { CountdownText(session: session, expires: card.expires) }
            }
        }
    }

    private var title: some View {
        HStack(spacing: 6) {
            Image(systemName: "hand.raised")
                .font(.footnote.weight(.semibold))
                .foregroundStyle(Palette.wait)
                .accessibilityHidden(true)
            Text(verbatim: "Approval needed")
                .font(.footnote.weight(.semibold))
                .foregroundStyle(Palette.wait)
                .accessibilityAddTraits(.isHeader)
        }
    }
}

/// "9:56 left", repainted every second on the door's clock, never animated, in a slot as wide as "10:00 left".
struct CountdownText: View {
    let session: AppSession
    let expires: Date
    /// Beneath the title (the accessibility sizes) the text starts at the leading edge of its fixed slot.
    var leading = false

    var body: some View {
        TimelineView(.periodic(from: .now, by: 1)) { context in
            let doorNow = session.doorNow(context.date)
            ZStack(alignment: leading ? .leading : .trailing) {
                Text(verbatim: Countdown.widestText).hidden()
                Text(verbatim: Countdown.text(until: expires, doorNow: doorNow))
            }
            .font(.footnote)
            .monospacedDigit()
            .foregroundStyle(Palette.ink2)
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(Countdown.spoken(until: expires, doorNow: doorNow))
            .accessibilityIdentifier("approval.countdown")
        }
    }
}

/// The door's risk labels in its own words, then "2 lines · 64 characters" and "1 of 2".
struct ApprovalCounts: View {
    let card: ApprovalCard
    let layout: ApprovalTextLayout
    let position: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            if let risk = card.risk, !risk.isEmpty {
                Text(verbatim: risk.joined(separator: " · "))
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(Palette.wait)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityIdentifier("approval.risk")
            }
            HStack {
                Text(verbatim: layout.countsText)
                Spacer(minLength: 8)
                if let position { Text(verbatim: position).monospacedDigit() }
            }
            .font(.footnote)
            .foregroundStyle(Palette.ink2)
        }
        .doorText()
    }
}

/// The exact action on its inset (ISC-146): SF Mono, a right-aligned gutter numbering real lines, wrapped
/// continuations unnumbered, and the end marker after the last line, which is what Approve waits for.
///
/// The action is cut into rows by `ApprovalTextLayout.Line.pieces(columns:)`, never by the text system: each piece
/// sits on a row that cannot wrap, so no row gains a hyphen or splits a word the splitter kept whole (AUDIT-DESIGN
/// D1). The cells per row come from two measurements and no guess: the text column's own width, and ten cells of the
/// face as SwiftUI draws it at the current text size. Each row is then drawn at its own width and measured, and the
/// surface that shows the inset works out from those measurements what to draw (`ActionCut.plan`): the cut every row
/// fits, and for a card, the whole action or its first rows. Until the rows of that plan have all been measured and
/// fit, the inset is clear and its end cannot be reported seen.
struct ActionInset: View {
    let layout: ApprovalTextLayout
    /// What to draw, from `measured`; nil until the inset has measured its width and its face.
    let plan: ActionCut.Plan?
    @Binding var measured: Measurements
    @Binding var gate: ApprovalGate
    /// Counts the moves the card or task has reported. Each one resets the gate, so the end is checked again at once:
    /// an end still wholly on screen is seen again without a scroll.
    var moves = 0

    @Environment(\.clearBand) private var band
    @Environment(\.legibilityWeight) private var legibilityWeight
    @State private var endFrame: CGRect = .zero
    @AccessibilityFocusState private var endFocused: Bool

    /// What the inset has measured, kept by the surface that shows it. Nothing in it is ever cleared: each width is
    /// filed under the face and the exact pieces it was drawn with, so it stays true for as long as its key exists,
    /// can never be read for other text, and a plan never waits on a row that has already reported. Round 3 found a
    /// card left clear for good because a change of width cleared these widths after the rows had reported them, and
    /// no row reported again (R3-3).
    struct Measurements {
        /// The text column's frame: the inset less its padding.
        var contentWidth: CGFloat = 0
        /// Ten cells of the face, as drawn at the current text size.
        var rulerWidth: CGFloat = 0
        /// Each shown line's widest row as drawn.
        var drawn: [Drawn: CGFloat] = [:]

        /// A drawing: the face (its ruler, and whether Bold Text thickened it) and the pieces drawn in it.
        struct Drawn: Hashable {
            let ruler: CGFloat
            let bold: Bool
            let pieces: [String]
        }

        var cell: CGFloat { rulerWidth / CGFloat(ActionInset.rulerCells) }

        func gutterWidth(_ layout: ApprovalTextLayout) -> CGFloat { CGFloat(layout.gutterDigits) * cell }

        func textWidth(_ layout: ApprovalTextLayout) -> CGFloat { contentWidth - gutterWidth(layout) - ActionInset.gutterGap }

        /// Where a shown line's width is filed in the current face.
        func filing(_ shown: ActionCut.Shown, bold: Bool) -> Drawn { Drawn(ruler: rulerWidth, bold: bold, pieces: shown.pieces) }

        /// The plan for `layout` from what has been measured. The task passes `allowsPreview` false: it always shows
        /// the whole action. `bold` is the environment's Bold Text, which the inset reads too.
        func plan(_ layout: ApprovalTextLayout, allowsPreview: Bool, bold: Bool) -> ActionCut.Plan? {
            let text = textWidth(layout)
            return ActionCut.plan(layout: layout, columns: ActionInset.columns(textWidth: text, cell: cell),
                                  textWidth: Double(text), cell: Double(cell), allowsPreview: allowsPreview) { shown in
                drawn[filing(shown, bold: bold)].map(Double.init)
            }
        }
    }

    /// The space between the gutter and the text.
    static let gutterGap: CGFloat = 10
    /// The ruler is this many cells of the face: "0000000000".
    static let rulerCells = 10

    /// Cells per row in a text column `textWidth` wide, with one cell kept back so a row holding characters from a
    /// fallback font still fits (`ApprovalTextLayout.Line.cells`). Zero until both measurements exist.
    static func columns(textWidth: CGFloat, cell: CGFloat) -> Int {
        guard cell > 0, textWidth > 0 else { return 0 }
        return max(1, Int((textWidth / cell).rounded(.down)) - 1)
    }

    /// The text column's width inside an inset `insetWidth` wide: its padding, the gutter and the gap taken off. The
    /// card uses it to choose short or long before the inset has measured itself.
    static func textWidth(insetWidth: CGFloat, gutterDigits: Int, cell: CGFloat) -> CGFloat {
        insetWidth - 2 * Metric.insetPadding - CGFloat(gutterDigits) * cell - gutterGap
    }

    /// The end marker is drawn: the plan shows the whole action.
    private var showsEnd: Bool { plan?.form == .whole }

    var body: some View {
        let gutterWidth = measured.gutterWidth(layout)
        let bold = legibilityWeight == .bold
        VStack(alignment: .leading, spacing: 2) {
            if let plan {
                ForEach(plan.shown) { shown in
                    let filed = measured.filing(shown, bold: bold)
                    HStack(alignment: .firstTextBaseline, spacing: Self.gutterGap) {
                        Text(verbatim: "\(shown.line.number)")
                            .foregroundStyle(Palette.ink2)
                            .lineLimit(1)
                            .fixedSize()
                            .frame(width: gutterWidth, alignment: .trailing)
                        // One row per piece; a continuation row has no number. A row cannot wrap, and is never shrunk
                        // or cut either: it is drawn at its own width and measured, and a row wider than its column
                        // makes the action cut again with fewer cells (`ActionRowFit`; security review R2, finding 4).
                        // An empty line keeps its height, so a file's final line break shows as a numbered empty line.
                        VStack(alignment: .leading, spacing: 0) {
                            ForEach(Array(shown.pieces.enumerated()), id: \.offset) { _, piece in
                                Text(verbatim: piece.isEmpty ? " " : piece)
                                    .lineLimit(1)
                                    .fixedSize()
                            }
                        }
                        .fixedSize()
                        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width in
                            measured.drawn[filed] = width
                        }
                        // Each drawing is a view of its own, so it reports its width when it is first drawn, under
                        // its own key.
                        .id(filed)
                        .foregroundStyle(Palette.ink)
                        .frame(minWidth: 0, maxWidth: .infinity, alignment: .leading)
                    }
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel(Text(verbatim: "Line \(shown.line.number): \(shown.text)"))
                }
                if plan.form == .whole {
                    Text(verbatim: layout.endText)
                        .font(.footnote)
                        .foregroundStyle(Palette.ink2)
                        .fixedSize(horizontal: false, vertical: true)
                        .padding(.top, 6)
                        .padding(.leading, gutterWidth + Self.gutterGap)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .onGeometryChange(for: CGRect.self) { $0.frame(in: .global) } action: { endFrame = $0 }
                        .accessibilityFocused($endFocused)
                        .accessibilityIdentifier("approval.end")
                }
            }
        }
        .font(MonoCell.font)
        .frame(maxWidth: .infinity, alignment: .leading)
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { measured.contentWidth = $0 }
        .background(alignment: .topLeading) {
            // The ruler: ten cells of the face as drawn here, at this text size, so the cell is measured, not assumed.
            Text(verbatim: String(repeating: "0", count: Self.rulerCells))
                .font(MonoCell.font)
                .lineLimit(1)
                .fixedSize()
                .hidden()
                .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { measured.rulerWidth = $0 }
                .accessibilityHidden(true)
        }
        .padding(Metric.insetPadding)
        .frame(maxWidth: .infinity, alignment: .leading)
        // Clear until every row of the plan has been measured: then drawn whole inside its column, or, for a row that
        // cannot fit even at one cell per row, shown, but with its end never counting as seen.
        .opacity(plan?.fit != nil ? 1 : 0)
        .background(Palette.inset, in: RoundedRectangle(cornerRadius: Metric.insetCorner, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: Metric.insetCorner, style: .continuous).strokeBorder(Palette.line, lineWidth: Metric.hairline))
        .doorText()
        .onChange(of: endFrame) { check() }
        .onChange(of: band) { check() }
        .onChange(of: moves) {
            // A move reset the gate; VoiceOver focus still on the end marker counts again, as does an end on screen.
            if endFocused && showsEnd { gate.voiceOverReachedEnd() }
            check()
        }
        .onChange(of: plan, initial: true) { check() }
        .onChange(of: endFocused) { _, focused in if focused && showsEnd { gate.voiceOverReachedEnd() } }
        .accessibilityElement(children: .contain)
        .accessibilityLabel(layout.spokenSummary)
        .accessibilityIdentifier("approval.action")
    }

    /// The end has been seen once it lies wholly inside the part of the scroll view no bar covers, and only once the
    /// whole action is drawn with every row whole: a clear inset is not on screen, and a preview has no end.
    private func check() {
        guard let plan, plan.form == .whole, plan.rowsFit, !endFrame.isEmpty, !band.isEmpty else { return }
        gate.endVisibility(fullyVisible: band.contains(endFrame))
    }
}

/// The gate line keeps its height in every state, so the buttons never move: the read-to-end words in wait until the
/// end has been seen, then what Approve will do; or, when the card can't be approved here, why.
struct GateLine: View {
    let session: AppSession
    let card: ApprovalCard
    let gate: ApprovalGate

    var body: some View {
        let refusal = SealCheck.blocking(card)
        let words: String
        let color: Color
        if let refusal {
            words = ApprovalSeal.words(refusal)
            color = Palette.fail
        } else if gate.endSeen {
            words = session.approveReadyWords
            color = Palette.ink2
        } else {
            words = ApprovalGate.readToEndWords
            color = Palette.wait
        }
        return ZStack(alignment: .topLeading) {
            // Every sentence the line can hold, hidden, so it is as tall as the tallest of them.
            ForEach([ApprovalGate.readToEndWords, session.approveReadyWords] + (refusal.map { [ApprovalSeal.words($0)] } ?? []), id: \.self) {
                Text(verbatim: $0).hidden()
            }
            Text(verbatim: words).foregroundStyle(color)
        }
        .font(.footnote)
        .frame(maxWidth: .infinity, alignment: .leading)
        .fixedSize(horizontal: false, vertical: true)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(words)
        .accessibilityIdentifier("approval.gateLine")
    }
}

/// Which seal refusals stop Approve on today's door. The browser approves with the passkey against the door's own
/// record, so a door that sends no input (`noInput`) is not a reason to block; a card that leaves out part of the
/// action, or whose hash does not match what it shows, is (PLAN § 9, ISC-207).
enum SealCheck {
    static func blocking(_ card: ApprovalCard) -> ApprovalSeal.Refusal? {
        guard case .refused(let refusal) = ApprovalSeal.check(card) else { return nil }
        if case .noInput = refusal { return nil }
        return refusal
    }
}

/// Deny at the leading side, an outline; Approve at the trailing side, filled; equal widths, 12 apart, no default
/// button. At the accessibility text sizes they stack with Approve on top. Both ignore touches until the card has
/// held still for 1.5 s; Approve waits for the end as well.
struct DecisionButtons: View {
    let session: AppSession
    let item: FeedItem
    let card: ApprovalCard
    let gate: ApprovalGate

    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.openURL) private var openURL

    var body: some View {
        TimelineView(.periodic(from: .now, by: 0.25)) { _ in
            let now = uptime()
            let deciding = session.deciding.contains(item.id)
            let live = gate.buttonsLive(at: now) && !deciding && session.feedLive
            let canApprove = live && gate.canApprove(at: now) && SealCheck.blocking(card) == nil
            let subject = ApprovalNaming.subject(card.detail)
            let deny = Button {
                session.deny(item)
            } label: {
                if deciding { ProgressView() } else { Text(verbatim: "Deny") }
            }
            .buttonStyle(OutlineCapsuleStyle(enabled: live))
            .disabled(!live)
            .accessibilityLabel("Deny: \(subject)")
            .accessibilityInputLabels(["Deny"])
            .accessibilityIdentifier("approval.deny")
            let approve = Button {
                if let url = session.approveTapped() { openURL(url) }
            } label: {
                // Never two lines (AUDIT-DESIGN D2): the whole label where it fits, else "Approve", with the line
                // under the buttons saying where approving happens.
                ViewThatFits(in: .horizontal) {
                    Text(verbatim: session.approveLabel).lineLimit(1)
                    Text(verbatim: "Approve").lineLimit(1)
                }
            }
            .buttonStyle(FillCapsuleStyle(enabled: canApprove))
            .disabled(!canApprove)
            .accessibilityLabel("Approve: \(subject)")
            .accessibilityInputLabels(["Approve", session.approveLabel])
            .accessibilityHint(canApprove ? session.approveHint : ApprovalGate.disabledHint)
            .accessibilityIdentifier("approval.approve")
            Group {
                if typeSize.isAccessibilitySize {
                    VStack(spacing: Metric.buttonGap) { approve; deny }
                } else {
                    HStack(spacing: Metric.buttonGap) { deny; approve }
                }
            }
        }
    }
}

/// What a decision came to when it did not close the card: the hub refused or could not be reached.
struct DecisionNotice: View {
    let session: AppSession
    let item: FeedItem

    var body: some View {
        if let words = session.surface?.decisionNotice[item.id] {
            Text(verbatim: words)
                .font(.footnote)
                .foregroundStyle(Palette.fail)
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityIdentifier("approval.notice")
        }
    }
}
