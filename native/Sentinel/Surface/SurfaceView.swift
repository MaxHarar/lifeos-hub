import SentinelKit
import SwiftUI

/// The one surface while the session is open (PLAN § 4.2, DESIGN.md § 16): the feed, the glance board and the task
/// he opened. One column below 900 pt or in compact width, two at 900 pt and wider in regular width (1100 at the
/// accessibility text sizes). Only his tap or his words move it.
struct SurfaceView: View {
    let session: AppSession
    @Environment(\.horizontalSizeClass) private var sizeClass
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.openURL) private var openURL
    @Environment(\.accessibilityVoiceOverEnabled) private var voiceOver
    @Environment(\.accessibilitySwitchControlEnabled) private var switchControl

    var body: some View {
        GeometryReader { geo in
            let columns = LayoutRule.columns(width: geo.size.width, regularWidth: sizeClass == .regular,
                                             accessibilityText: typeSize.isAccessibilitySize)
            Group {
                if columns == .two {
                    WideSurface(session: session, width: geo.size.width)
                } else {
                    PhoneSurface(session: session)
                }
            }
            .onChange(of: columns, initial: true) { _, c in session.wide = c == .two }
        }
        .background(Palette.ground.ignoresSafeArea())
        .foregroundStyle(Palette.ink)
        .tint(Palette.accentText)
        .onChange(of: voiceOver || switchControl, initial: true) { _, on in session.useTapMode(on) }
        .sheet(isPresented: Binding(get: { session.statusOpen }, set: { session.statusOpen = $0 })) {
            StatusSheet(session: session).coveredWhenInactive(session)
        }
        .sheet(isPresented: Binding(get: { session.browserNote != nil }, set: { if !$0 { session.browserNote = nil } })) {
            BrowserApproveNote(open: {
                if let url = session.browserNoteAccepted() { openURL(url) }
            }, cancel: { session.browserNote = nil })
            .coveredWhenInactive(session)
        }
        .sheet(isPresented: Binding(get: { session.linkToConfirm != nil }, set: { if !$0 { session.linkToConfirm = nil } })) {
            if let url = session.linkToConfirm {
                LinkConfirmSheet(url: url, open: {
                    session.linkToConfirm = nil
                    if LinkPolicy.allows(url.absoluteString) { openURL(url) }
                }, cancel: { session.linkToConfirm = nil })
                .coveredWhenInactive(session)
            }
        }
        .haptics(session.pulse, enabled: session.hapticsOn)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("surface")
    }
}

// MARK: - iPhone, and narrow iPad windows

/// One column: the feed under its top bar, and each task pushed over it, zooming out of the card it came from.
private struct PhoneSurface: View {
    let session: AppSession
    @Namespace private var zoom
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        let path = Binding<[AppModel.Task]>(
            get: {
                if case .task(let t)? = session.surface?.model.surface { return [t] }
                return []
            },
            set: { new in if new.isEmpty { session.back() } }
        )
        NavigationStack(path: path) {
            FeedScreen(session: session, zoom: zoom)
                .hidesNavigationBar()
                .navigationDestination(for: AppModel.Task.self) { task in
                    TaskScreen(session: session, task: task, wide: false)
                        .hidesNavigationBar()
                        .modifier(ZoomIn(task: task, zoom: zoom, enabled: !reduceMotion))
                }
        }
    }
}

/// The system zoom transition with the card (or the reply's row card) as its source (DESIGN.md § 13); a plain push
/// from the Conversation button, and none with Reduce Motion, where the system's own cross-fade applies.
private struct ZoomIn: ViewModifier {
    let task: AppModel.Task
    let zoom: Namespace.ID
    let enabled: Bool

    func body(content: Content) -> some View {
        #if os(iOS)
        if enabled, let id = ZoomID.of(task) {
            content.navigationTransition(.zoom(sourceID: id, in: zoom))
        } else {
            content
        }
        #else
        content
        #endif
    }
}

/// The feed and the board, with the top bar and the composer.
private struct FeedScreen: View {
    let session: AppSession
    let zoom: Namespace.ID
    /// The part of the screen no bar covers: a short card's end marker counts as seen only inside it.
    @State private var band: CGRect = .zero
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        ScrollViewReader { proxy in
            ScrollView {
                FeedView(session: session, zoom: zoom, wide: false)
                    .readingColumn(regular: false)
                    .environment(\.clearBand, band)
            }
            .measuresClearBand($band)
            // The board is the feed's last element: once opened from its folded line it is scrolled up into view,
            // or it would open below the composer (AUDIT-DESIGN D11).
            .onChange(of: session.surface?.model.boardOpen ?? false) { _, open in
                guard open else { return }
                withAnimation(Motion.layout(reduceMotion)) { proxy.scrollTo(GlanceView.boardID, anchor: .bottom) }
            }
        }
        .scrollEdgeEffectStyle(.soft, for: [.top, .bottom])
        .background(Palette.ground.ignoresSafeArea())
        .safeAreaBar(edge: .top) { HomeBar(session: session, showsConversation: true) }
        .safeAreaBar(edge: .bottom) { Composer(session: session) }
        // A container keeps its children's own identifiers and order; without it SwiftUI hands this identifier to
        // every element inside (measured 2026-12-07: the ring, the Conversation button and the box all read
        // "feed.screen", and every card read "feed").
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("feed.screen")
    }
}

/// A task, in the phone's stack or the wide layout's trailing pane.
struct TaskScreen: View {
    let session: AppSession
    let task: AppModel.Task
    let wide: Bool

    var body: some View {
        switch task {
        case .conversation(let anchor):
            ConversationView(session: session, anchor: anchor, wide: wide)
        case .approval(let id):
            ApprovalTaskView(session: session, cardID: id, wide: wide)
        case .question(let id):
            QuestionTaskView(session: session, cardID: id, wide: wide)
        }
    }
}

// MARK: - Two panes

/// The leading column holds the feed and the open board on the ground, matte, not a glass sidebar; the trailing
/// pane holds the task, the conversation by default; a 1 px line divides them (DESIGN.md § 16, W1 to W4).
private struct WideSurface: View {
    let session: AppSession
    let width: CGFloat
    @Namespace private var zoom
    @State private var band: CGRect = .zero

    var body: some View {
        let task: AppModel.Task = {
            if case .task(let t)? = session.surface?.model.surface { return t }
            return .conversation(anchor: nil)
        }()
        HStack(spacing: 0) {
            ScrollView {
                FeedView(session: session, zoom: zoom, wide: true)
                    .padding(.horizontal, LayoutRule.margin(regularWidth: true))
                    .environment(\.clearBand, band)
            }
            .measuresClearBand($band)
            .scrollEdgeEffectStyle(.soft, for: .top)
            .safeAreaBar(edge: .top) { HomeBar(session: session, showsConversation: false) }
            .frame(width: LayoutRule.leadingWidth(total: width))
            Rectangle().fill(Palette.line).frame(width: 1).ignoresSafeArea()
            TaskScreen(session: session, task: task, wide: true)
                .id(task)
                .transition(.opacity)
                .frame(maxWidth: .infinity)
        }
        .animation(.easeInOut(duration: 0.2), value: task)
        .background(Palette.ground.ignoresSafeArea())
    }
}

// MARK: - Bars

/// The home top bar: the ring and "Sentinel" with the status phrase beneath (tapping it opens Status and settings),
/// and Conversation at the trailing edge. No Training button: there is no native Training screen (Q26).
struct HomeBar: View {
    let session: AppSession
    let showsConversation: Bool

    var body: some View {
        HStack(spacing: 12) {
            StatusButton(session: session)
            Spacer(minLength: 8)
            if showsConversation {
                Button {
                    session.openConversation()
                } label: {
                    Image(systemName: "bubble.left.and.bubble.right")
                        .font(.body.weight(.medium))
                        .frame(width: Metric.slotDrawn, height: Metric.slotDrawn)
                }
                .buttonStyle(.glass)
                .buttonBorderShape(.circle)
                .frame(minWidth: Metric.hit, minHeight: Metric.hit)
                .fixedGlyph("Conversation", systemImage: "bubble.left.and.bubble.right")
                .accessibilityLabel("Conversation")
                .accessibilityIdentifier("bar.conversation")
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 6)
        // The bar stops growing at xxxLarge; the ring and the Conversation button show the large content viewer
        // instead (AUDIT-DESIGN D14).
        .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
    }
}

/// The ring and "Sentinel", with the status beneath: "Status and settings", its value the status in words.
struct StatusButton: View {
    let session: AppSession
    /// 22 pt at the default size, growing with the headline beside it (AUDIT-DESIGN D14).
    @ScaledMetric(relativeTo: .headline) private var ringSize: CGFloat = 22

    var body: some View {
        Button {
            // "Speaking · tap to stop": while a reply is spoken, the status stops it (DESIGN.md § 12).
            if session.voice == .speaking { session.stopSpeaking() } else { session.statusOpen = true }
        } label: {
            HStack(spacing: 10) {
                StatusRing(look: ringLook, size: ringSize)
                VStack(alignment: .leading, spacing: 1) {
                    Text(verbatim: "Sentinel").font(.headline).foregroundStyle(Palette.ink)
                    let status = session.status
                    if !status.isEmpty {
                        Text(verbatim: status)
                            .font(.footnote)
                            .foregroundStyle(Palette.ink2)
                            .lineLimit(1)
                            .accessibilityIdentifier("bar.status")
                    }
                }
            }
            .padding(.horizontal, 12)
            .frame(minHeight: Metric.hit)
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .glassEffect(.regular.interactive(), in: Capsule())
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(session.voice == .speaking ? "Stop speaking" : "Status and settings")
        .accessibilityValue(session.status.isEmpty ? "Connected" : session.status)
        .accessibilityAddTraits(.isButton)
        .accessibilityShowsLargeContentViewer {
            Label {
                Text(verbatim: session.status.isEmpty ? "Sentinel" : "Sentinel, \(session.status)")
            } icon: {
                Image(systemName: "circle")
            }
        }
        .accessibilityIdentifier("bar.ring")
    }

    private var ringLook: StatusRing.Look { StatusRing.Look(session.ring) }
}

/// "< Feed 1": the one way back. Escape does the same on a keyboard.
struct BackButton: View {
    let title: String
    let spoken: String
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 4) {
                Image(systemName: "chevron.backward").font(.body.weight(.semibold))
                Text(verbatim: title).font(.body)
            }
            .padding(.horizontal, 12)
            .frame(minHeight: Metric.hit)
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .glassEffect(.regular.interactive(), in: Capsule())
        .keyboardShortcut(.escape, modifiers: [])
        .accessibilityLabel(spoken)
        .accessibilityIdentifier("bar.back")
    }
}

extension AppSession {
    /// "Feed 1" and its spoken form "Feed, 1 waiting".
    var backTitle: (title: String, spoken: String) {
        let n = surface?.model.openCount ?? 0
        return (n > 0 ? "Feed \(n)" : "Feed", n > 0 ? "Feed, \(n) waiting" : "Feed")
    }
}

extension View {
    /// The surface draws its own bars on glass; the system's navigation bar stays hidden. The Mac's window rules
    /// come with Platforms (PLAN § 17, stage 3).
    @ViewBuilder
    func hidesNavigationBar() -> some View {
        #if os(iOS)
        toolbar(.hidden, for: .navigationBar)
        #else
        self
        #endif
    }

    /// The reading column: 16 pt margins on iPhone, 20 on iPad, never wider than 640 pt, centred.
    ///
    /// The outer frame takes exactly the width offered, whatever its content asks for, so a scroll view's content is
    /// never wider than the scroll view. A wider content gave a scroll to the bottom edge, which centres
    /// horizontally, an offset of half the excess: the conversation column slid 16 to 20 pt left after a reply and
    /// stayed there until he scrolled (AUDIT-DESIGN D4).
    func readingColumn(regular: Bool) -> some View {
        padding(.horizontal, LayoutRule.margin(regularWidth: regular))
            .frame(maxWidth: LayoutRule.readingColumn + 2 * LayoutRule.margin(regularWidth: regular))
            .frame(minWidth: 0, maxWidth: .infinity)
    }
}
