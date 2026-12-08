import SentinelKit
import SwiftUI

@main
struct SentinelApp: App {
    #if os(iOS)
    @UIApplicationDelegateAdaptor(AppDelegateIOS.self) private var appDelegate
    #else
    @NSApplicationDelegateAdaptor(AppDelegateMac.self) private var appDelegate
    #endif
    @State private var session = AppSession(launchArguments: ProcessInfo.processInfo.arguments)

    var body: some Scene {
        WindowGroup {
            RootView(session: session)
        }
        .sentinelWindowRules()
        .commands { SentinelCommands(session: session) }
    }
}

/// The whole app: the lock, and once open, the one surface. While locked, only the lock screen exists in the view
/// tree (PLAN § 4.1, ISC-143). Whenever the scene is not active the cover replaces everything, before the system
/// takes its app-switcher snapshot; while the screen is recorded or mirrored, one sentence does (ISC-188). On the
/// Mac the cover also stands whenever another app is in front, because a Mac window's scene stays active then
/// (PLAN § 7; `WorkspaceSignals`).
struct RootView: View {
    let session: AppSession
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        ZStack {
            if session.lock.isOpen, session.surface != nil {
                SurfaceView(session: session)
            } else {
                LockView(lock: session.lock, unlock: session.unlockTapped)
            }
            switch CoverPolicy.cover(scene: CoverPolicy.Phase(scenePhase), appActive: session.appActive, captured: session.captured) {
            case .plain: CoverView()
            case .captured: CapturedView()
            case .none: EmptyView()
            }
        }
        #if os(iOS)
        .background { CaptureSignal { session.setCaptured($0) }.frame(width: 0, height: 0) }
        #endif
        .sentinelWindowContent(subtitle: session.appActive && session.lock.isOpen ? session.status : "")
        .onChange(of: scenePhase, initial: true) { _, phase in
            session.scenePhaseChanged(phase)
        }
    }
}
