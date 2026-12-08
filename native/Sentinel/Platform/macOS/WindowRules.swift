import SentinelKit
import SwiftUI

/// The Mac window (DESIGN § 16, ISC-158): one window, 1100 by 760 points at first launch and never smaller than
/// 420 by 560, a unified toolbar titled "Sentinel" with the status phrase as its subtitle, and no state restoration,
/// so a relaunch never brings back anything from a session that has ended.
enum WindowRules {
    static let opening = CGSize(width: 1100, height: 760)
    static let minimum = CGSize(width: 420, height: 560)
}

extension Scene {
    /// The scene's half of the rules: the opening size, resizing bounded by the content's minimum frame
    /// (`.contentMinSize`), the unified toolbar and restoration off (`restorationBehavior(_:)`, macOS 15 and later).
    /// The iPhone and iPad take the scene as it is.
    func sentinelWindowRules() -> some Scene {
        #if os(macOS)
        return self
            .defaultSize(WindowRules.opening)
            .windowResizability(.contentMinSize)
            .windowToolbarStyle(.unified(showsTitle: true))
            .restorationBehavior(.disabled)
        #else
        return self
        #endif
    }
}

extension View {
    /// The content's half of the rules on the Mac: its minimum frame, which `.contentMinSize` turns into the window's,
    /// and the toolbar's title and subtitle. The subtitle is the status phrase only while the app is active with a
    /// session open; otherwise it is empty, because the title bar stays visible while the cover is up.
    func sentinelWindowContent(subtitle: String) -> some View {
        #if os(macOS)
        return modifier(WindowMinimum())
            .navigationTitle(Text(verbatim: "Sentinel"))
            .navigationSubtitle(Text(verbatim: subtitle))
        #else
        return self
        #endif
    }
}

#if os(macOS)
/// The window's content runs under the unified toolbar, so the window's height is the view's plus the toolbar's
/// (measured 2026-12-07: a 560 pt minimum view gave a 592 pt minimum window). The view's minimum height is therefore
/// 560 less the toolbar's inset, read from the layout rather than assumed, and the window stops at 420 by 560.
private struct WindowMinimum: ViewModifier {
    @State private var toolbarInset: CGFloat = 0

    func body(content: Content) -> some View {
        content
            .frame(minWidth: WindowRules.minimum.width, minHeight: max(0, WindowRules.minimum.height - toolbarInset))
            .onGeometryChange(for: CGFloat.self) { $0.safeAreaInsets.top } action: { toolbarInset = $0 }
    }
}
#endif

/// The menu commands (DESIGN § 16): no New Window, since the app has one; Conversation > Stop on Command-Period, the
/// shortcut Apple lists for cancelling an operation, and Lock Now. On iPad the same items appear in the keyboard
/// shortcut overlay.
struct SentinelCommands: Commands {
    let session: AppSession

    var body: some Commands {
        CommandGroup(replacing: .newItem) {}
        CommandMenu(Text(verbatim: "Conversation")) {
            Button {
                session.stop()
            } label: {
                Text(verbatim: "Stop")
            }
            .keyboardShortcut(".", modifiers: .command)
            .disabled(!session.turnRunning)
            Divider()
            Button {
                session.endSession()
            } label: {
                Text(verbatim: "Lock Now")
            }
            .disabled(!session.lock.isOpen)
        }
    }
}
