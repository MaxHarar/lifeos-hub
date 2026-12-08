import SentinelKit
import SwiftUI

/// The colour tokens (DESIGN.md § 6), each with its dark and Increase Contrast forms in the asset catalog.
enum Palette {
    static let ground = Color("Ground")
    static let surface = Color("Surface")
    static let inset = Color("Inset")
    static let line = Color("Line")
    static let ink = Color("Ink")
    static let ink2 = Color("Ink2")
    static let accent = Color("AccentColor")
    static let accentText = Color("AccentText")
    static let fill = Color("Fill")
    static let onFill = Color("OnFill")
    static let mine = Color("Mine")
    static let onMine = Color("OnMine")
    static let wait = Color("Wait")
    static let waitBg = Color("WaitBg")
    static let waitLine = Color("WaitLine")
    static let fail = Color("Fail")
    static let failBg = Color("FailBg")
    static let failLine = Color("FailLine")
    static let done = Color("Done")
    static let placeholder = Color("Placeholder")
}

/// Sizes from DESIGN.md § 7 and § 8.
enum Metric {
    static let cardCorner: CGFloat = 16
    static let cardPadding: CGFloat = 16
    static let cardGap: CGFloat = 12
    static let sectionGap: CGFloat = 24
    static let insetCorner: CGFloat = 12
    static let insetPadding: CGFloat = 12
    static let hairline: CGFloat = 1
    static let buttonHeight: CGFloat = 44
    /// The buttons of a sheet at a part-height detent (the Approve in Browser note, the link check). On the iPhone the
    /// system draws such a sheet inset from the screen's edges and scaled down to fit, so a button laid out 44 tall
    /// measured 164 by 42 on screen (the round 3 readiness walk; the same button on the card measured 163 by 44).
    /// Laid out 48 tall, it stays above 44 at the scale the inset gives on every iPhone width (about 0.955).
    #if os(iOS)
    static let sheetButtonHeight: CGFloat = 48
    #else
    static let sheetButtonHeight: CGFloat = 44
    #endif
    static let buttonGap: CGFloat = 12
    static let hit: CGFloat = LayoutRule.minimumHit
    static let slotDrawn: CGFloat = 36
    static let dismissDrawn: CGFloat = 24
    static let boardTimeColumn: CGFloat = 64
}

/// A glyph drawn in a fixed circle or square (the slot, the bar buttons, Dismiss) cannot grow with the text, so it
/// stops at the largest standard size, and at the accessibility sizes a long press shows it in the Large Content
/// Viewer instead (DESIGN.md § 6: "Controls that cannot grow ... show the Large Content Viewer"). Apple pairs the two:
/// "When limiting the Dynamic Type size, consider if adding a large content view with
/// accessibilityShowsLargeContentViewer would be appropriate" (View.dynamicTypeSize(_:)). `viewer: false` is for
/// hold to talk, where the viewer's own long press would start listening as well.
struct FixedGlyph: ViewModifier {
    let label: String
    let systemImage: String
    let viewer: Bool

    func body(content: Content) -> some View {
        if viewer {
            content
                .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
                .accessibilityShowsLargeContentViewer { Label(label, systemImage: systemImage) }
        } else {
            content.dynamicTypeSize(...DynamicTypeSize.xxxLarge)
        }
    }
}

extension View {
    func fixedGlyph(_ label: String, systemImage: String, viewer: Bool = true) -> some View {
        modifier(FixedGlyph(label: label, systemImage: systemImage, viewer: viewer))
    }
}

/// The motion values (DESIGN.md § 13): arrivals fade with a 4 pt rise over 0.15 s, layout moves on a smooth
/// 0.3 s spring with no bounce, and Reduce Motion turns every change into a 0.2 s cross-fade.
enum Motion {
    static func layout(_ reduce: Bool) -> Animation { reduce ? .easeInOut(duration: 0.2) : .smooth(duration: 0.3) }
    static let arrive = Animation.easeOut(duration: 0.15)

    static func arrival(_ reduce: Bool) -> AnyTransition {
        reduce ? .opacity : .opacity.combined(with: .offset(y: 4))
    }
}

/// The one filled action (Approve, Send, Try Again): white on the fill colour, a capsule 44 tall (48 in a part-height
/// sheet, `Metric.sheetButtonHeight`).
struct FillCapsuleStyle: ButtonStyle {
    var enabled = true
    var height = Metric.buttonHeight

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.headline)
            .foregroundStyle(Palette.onFill)
            .frame(maxWidth: .infinity, minHeight: height)
            .padding(.horizontal, 16)
            .background(Palette.fill.opacity(configuration.isPressed ? 0.82 : 1), in: Capsule())
            .opacity(enabled ? 1 : 0.4)
            .contentShape(Capsule())
    }
}

/// Deny's weight: a 1.5 pt outline in ink2 with the label in ink, never filled (DESIGN.md § 9).
struct OutlineCapsuleStyle: ButtonStyle {
    var enabled = true
    var height = Metric.buttonHeight

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.headline)
            .foregroundStyle(Palette.ink)
            .frame(maxWidth: .infinity, minHeight: height)
            .padding(.horizontal, 16)
            .background(Palette.ink2.opacity(configuration.isPressed ? 0.12 : 0), in: Capsule())
            .overlay(Capsule().strokeBorder(Palette.ink2, lineWidth: 1.5))
            .opacity(enabled ? 1 : 0.4)
            .contentShape(Capsule())
    }
}

/// A quiet text button with a hit area at least 44 by 44 points (Show All, Try Again on a notice, Undo). The width
/// counts too: "Undo" and "Hide" alone are about 35 points wide, under the 44 by 44 rule of ISC-154.
struct QuietButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .font(.subheadline.weight(.semibold))
            .foregroundStyle(Palette.accentText)
            .frame(minWidth: Metric.hit, minHeight: Metric.hit)
            .contentShape(Rectangle())
            .opacity(configuration.isPressed ? 0.6 : 1)
    }
}

/// The ring of the mark as the status light (DESIGN.md § 13): still and dotted when quiet; a 90 degree arc that
/// travels once every 1.6 s while a turn runs; the dot gone while offline. With Reduce Motion the arc holds still at
/// twelve o'clock and the words carry the meaning.
struct StatusRing: View {
    /// DESIGN.md line 23: still with a blue dot, all quiet; a travelling arc, work in flight; an amber dot, something
    /// waits for him; a broken ring, out of reach; the ring alone, locked (M2); a heavier ring, listening.
    enum Look: Equatable {
        case quiet, working, listening, offline, waiting, locked

        init(_ ring: GlanceModel.Ring) {
            switch ring {
            case .locked: self = .locked
            case .offline: self = .offline
            case .waiting: self = .waiting
            case .working: self = .working
            case .listening: self = .listening
            case .quiet: self = .quiet
            }
        }
    }

    let look: Look
    var size: CGFloat = 22
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    /// The broken ring: four arcs, each 0.18 of the circumference with 0.07 between, round caps (AUDIT-DESIGN D3).
    static let brokenArcs = 4
    static let brokenArc: CGFloat = 0.18
    static let brokenGap: CGFloat = 0.07

    var body: some View {
        let stroke = max(2, size * 92 / 1024 * 1.6)
        ZStack {
            switch look {
            case .quiet, .waiting, .locked:
                Circle().stroke(Palette.accent, lineWidth: stroke)
                if look != .locked {
                    Circle().fill(look == .waiting ? Palette.wait : Palette.accent).frame(width: size * 0.36, height: size * 0.36)
                }
            case .offline:
                ForEach(0..<Self.brokenArcs, id: \.self) { i in
                    let start = CGFloat(i) * (Self.brokenArc + Self.brokenGap)
                    Circle().trim(from: start, to: start + Self.brokenArc)
                        .stroke(Palette.accent, style: StrokeStyle(lineWidth: stroke, lineCap: .round))
                        .rotationEffect(.degrees(-90 + Double(Self.brokenGap) * 180))
                }
            case .listening:
                Circle().stroke(Palette.accent, lineWidth: stroke * 1.5)
            case .working:
                Circle().stroke(Palette.accent.opacity(0.28), lineWidth: stroke)
                if reduceMotion {
                    Circle().trim(from: 0, to: 0.25).stroke(Palette.accent, style: StrokeStyle(lineWidth: stroke, lineCap: .round))
                        .rotationEffect(.degrees(-90))
                } else {
                    TimelineView(.animation) { context in
                        let turn = context.date.timeIntervalSinceReferenceDate.truncatingRemainder(dividingBy: 1.6) / 1.6
                        Circle().trim(from: 0, to: 0.25).stroke(Palette.accent, style: StrokeStyle(lineWidth: stroke, lineCap: .round))
                            .rotationEffect(.degrees(turn * 360 - 90))
                    }
                }
            }
        }
        .padding(stroke / 2)
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }
}

extension View {
    /// Door text in a card or a reply: no Writing Tools (ISC-212). Text is never made selectable anywhere.
    func doorText() -> some View {
        writingToolsBehavior(.disabled)
    }

    /// A card's ground: the surface fill or a tone's background, a hairline, 16 pt continuous corners, no shadow.
    func cardGround(_ tone: CardLook.Tone) -> some View {
        let shape = RoundedRectangle(cornerRadius: Metric.cardCorner, style: .continuous)
        let fill: Color, line: Color
        switch tone {
        case .plain: fill = Palette.surface; line = Palette.line
        case .wait: fill = Palette.waitBg; line = Palette.waitLine
        case .fail: fill = Palette.failBg; line = Palette.failLine
        }
        return background(fill, in: shape).overlay(shape.strokeBorder(line, lineWidth: Metric.hairline))
    }
}

/// Seconds on a monotonic clock since the app first asked: the gate's and the talk control's time base. Only
/// differences are read. `ContinuousClock` rather than `ProcessInfo.systemUptime`, which Apple lists as a required
/// reason API (system boot time), so the privacy manifest declares `UserDefaults` alone (ISC-193).
func uptime() -> TimeInterval {
    let elapsed = ContinuousClock.now - uptimeOrigin
    return Double(elapsed.components.seconds) + Double(elapsed.components.attoseconds) / 1e18
}

private let uptimeOrigin = ContinuousClock.now

/// "iPhone", "iPad" or "Mac": the device the app's own words name.
enum ThisDevice {
    static var word: String {
        #if os(iOS)
        return UIDevice.current.userInterfaceIdiom == .pad ? "iPad" : "iPhone"
        #else
        return "Mac"
        #endif
    }

    static var isPhone: Bool {
        #if os(iOS)
        return UIDevice.current.userInterfaceIdiom == .phone
        #else
        return false
        #endif
    }

    /// The plan's sentence names the iPhone; on the iPad and the Mac it names that device.
    static var unreachableWords: String {
        AppLock.unreachableWords.replacingOccurrences(of: "this iPhone", with: "this \(word)")
    }
}

extension EnvironmentValues {
    /// The part of the nearest scroll view that no bar covers, in global coordinates (`measuresClearBand`). The
    /// approval gate counts the end of an action as seen only when it lies wholly inside this band, so an end marker
    /// under a glass bar is not on screen (Apple's documentation does not say whether `onScrollVisibilityChange`
    /// counts the area under bars).
    @Entry var clearBand: CGRect = .zero
}

extension View {
    /// Measures the part of this scroll view no bar covers, in global coordinates: the scroll view's own frame. Apply
    /// it to the scroll view itself, before its bars, and never to one that ignores the safe area.
    ///
    /// The frame already stops at the bars set with `safeAreaBar` and at the system's own (the status bar, the home
    /// indicator): the content scrolls under them, but the view is laid out between them, and its `safeAreaInsets`
    /// describe what lies outside it. Measured on the iPhone simulator, a scroll view between a 50-point top bar and an
    /// 80-point bottom bar had the frame y 112 to 760 and insets of 112 and 114. This used to take the insets off the
    /// frame a second time, so the band read 224 to 646, and the end of an action resting above the bottom bar was
    /// never seen: Approve stayed off after a scroll to the end (the readiness walk's `testD_Gate`). `ClearBandTests`
    /// lays the same build out and checks the band against the bars' own frames.
    func measuresClearBand(_ band: Binding<CGRect>) -> some View {
        onGeometryChange(for: CGRect.self) { $0.frame(in: .global) } action: { band.wrappedValue = $0 }
    }
}

/// The width of one cell of the action's monospaced face at the current text size, to count wrapped lines.
enum MonoCell {
    /// The exact action's font, the one `width` measures: Footnote in SF Mono on iPhone and iPad, and 13 pt on the
    /// Mac, where Footnote is 10 pt and DESIGN.md § 6 sets the exact action at 13.
    #if os(iOS)
    static let font = Font.footnote.monospaced()
    #else
    static let font = Font.system(size: 13, design: .monospaced)
    #endif

    static func width(_ size: DynamicTypeSize) -> CGFloat {
        #if os(iOS)
        let traits = UITraitCollection(preferredContentSizeCategory: UIContentSizeCategory(size))
        let point = UIFont.preferredFont(forTextStyle: .footnote, compatibleWith: traits).pointSize
        let mono = UIFont.monospacedSystemFont(ofSize: point, weight: .regular)
        return ("0" as NSString).size(withAttributes: [.font: mono]).width
        #else
        let mono = NSFont.monospacedSystemFont(ofSize: 13, weight: .regular)
        return ("0" as NSString).size(withAttributes: [.font: mono]).width
        #endif
    }
}

/// "Needs you", "Now": Headline, semibold, with an optional count in monospaced digits.
struct SectionLabel: View {
    let title: String
    var count: Int?

    var body: some View {
        HStack(spacing: 8) {
            Text(verbatim: title).font(.headline)
            if let count { Text(verbatim: "\(count)").font(.headline).monospacedDigit().foregroundStyle(Palette.ink2) }
        }
        .foregroundStyle(Palette.ink)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isHeader)
    }
}

/// A row of items that wraps onto further rows: the Your call chips.
struct FlowLayout: Layout {
    var spacing: CGFloat = 8

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let rows = arrange(width: proposal.width ?? .infinity, subviews: subviews)
        let width = rows.map { $0.width }.max() ?? 0
        let height = rows.reduce(0) { $0 + $1.height } + spacing * CGFloat(max(0, rows.count - 1))
        return CGSize(width: proposal.width ?? width, height: height)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var y = bounds.minY
        for row in arrange(width: bounds.width, subviews: subviews) {
            var x = bounds.minX
            for index in row.indices {
                let size = subviews[index].sizeThatFits(ProposedViewSize(width: bounds.width, height: nil))
                subviews[index].place(at: CGPoint(x: x, y: y), proposal: ProposedViewSize(width: min(size.width, bounds.width), height: size.height))
                x += min(size.width, bounds.width) + spacing
            }
            y += row.height + spacing
        }
    }

    private struct Row { var indices: [Int] = []; var width: CGFloat = 0; var height: CGFloat = 0 }

    private func arrange(width: CGFloat, subviews: Subviews) -> [Row] {
        var rows: [Row] = [Row()]
        for index in subviews.indices {
            let size = subviews[index].sizeThatFits(ProposedViewSize(width: width, height: nil))
            let w = min(size.width, width)
            if !rows[rows.count - 1].indices.isEmpty, rows[rows.count - 1].width + spacing + w > width {
                rows.append(Row())
            }
            let gap = rows[rows.count - 1].indices.isEmpty ? 0 : spacing
            rows[rows.count - 1].indices.append(index)
            rows[rows.count - 1].width += gap + w
            rows[rows.count - 1].height = max(rows[rows.count - 1].height, size.height)
        }
        return rows.filter { !$0.indices.isEmpty }
    }
}

/// The glyph colour for a card kind (DESIGN.md § 9's table).
extension CardLook {
    var glyphColor: Color {
        switch tone {
        case .wait: return Palette.wait
        case .fail: return Palette.fail
        case .plain: return glyph == "pause.circle" ? Palette.ink2 : Palette.ink
        }
    }

    var labelColor: Color {
        switch tone {
        case .fail: return Palette.fail
        case .wait: return Palette.wait
        case .plain: return labelInWait ? Palette.wait : Palette.ink
        }
    }
}
