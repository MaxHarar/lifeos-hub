import Foundation
import SwiftUI
import Testing
#if os(iOS)
import UIKit
#else
import AppKit
#endif
@testable import Sentinel

/// The clear band is the part of a scroll view no bar covers; the approval gate counts the end of an action as seen
/// only when it lies wholly inside it (ISC-147). Laid out here for real, in a window, with a bar on each edge the way
/// the approval task and the feed have them, and read back against the bars' own frames.
///
/// The readiness walk's `testD_Gate` saw Approve stay off with the end of the action wholly on screen. In the approval
/// task on the iPhone the band read y 236 to 670, with the end of the action resting at 695 to 716 and the bottom bar's
/// buttons at 782: the scroll view's frame already stops at the bars, and the band took the bars off a second time. An
/// end at rest above the bottom bar was never seen; only a drag that pulled it past the bottom of the action armed
/// Approve. Run before the fix, these tests failed by exactly the bars' heights (112 at the top, 114 at the bottom).
@MainActor
struct ClearBandTests {
    /// What the probe reports once it has been laid out.
    @MainActor final class Report {
        var band: CGRect = .zero
        var top: CGRect = .zero
        var bottom: CGRect = .zero
        var scroll: CGRect = .zero
        var insets = EdgeInsets()
        var complete: Bool { !band.isEmpty && !top.isEmpty && !bottom.isEmpty }
        var completeWithoutBottomBar: Bool { !band.isEmpty && !top.isEmpty }
    }

    /// A scroll view built like the approval task: the band measured on the scroll view itself, before its bars.
    struct Probe: View {
        let report: Report
        var bottomBar = true
        @State private var band: CGRect = .zero

        var body: some View {
            ScrollView {
                VStack(spacing: 0) {
                    ForEach(0..<80, id: \.self) { Text(verbatim: "row \($0)").frame(height: 30) }
                }
                .frame(maxWidth: .infinity)
            }
            .measuresClearBand($band)
            .onGeometryChange(for: CGRect.self) { $0.frame(in: .global) } action: { report.scroll = $0 }
            .onGeometryChange(for: EdgeInsets.self) { $0.safeAreaInsets } action: { report.insets = $0 }
            .onChange(of: band, initial: true) { _, band in report.band = band }
            .safeAreaBar(edge: .top) {
                Color.red.frame(height: 50)
                    .onGeometryChange(for: CGRect.self) { $0.frame(in: .global) } action: { report.top = $0 }
            }
            .safeAreaBar(edge: .bottom) {
                if bottomBar {
                    Color.blue.frame(height: 80)
                        .onGeometryChange(for: CGRect.self) { $0.frame(in: .global) } action: { report.bottom = $0 }
                }
            }
        }
    }

    /// Lays the probe out in a window of its own and waits up to 5 s for every measurement.
    private func layOut(bottomBar: Bool = true, _ probe: (Report) -> Probe) async throws -> (Report, CGRect) {
        let report = Report()
        #if os(iOS)
        let scene = try #require(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
        let window = UIWindow(windowScene: scene)
        window.frame = scene.coordinateSpace.bounds
        window.rootViewController = UIHostingController(rootView: probe(report))
        window.isHidden = false
        defer { window.isHidden = true }
        let bounds = window.bounds
        #else
        // Borderless, so it is never taken for the app's one titled window (MacWindowTests).
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 640, height: 520), styleMask: [.borderless],
                              backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = NSHostingView(rootView: probe(report))
        window.orderFront(nil)
        defer { window.orderOut(nil) }
        let bounds = CGRect(origin: .zero, size: window.contentLayoutRect.size)
        #endif
        for _ in 0..<100 where !(bottomBar ? report.complete : report.completeWithoutBottomBar) {
            try await Task.sleep(for: .milliseconds(50))
        }
        return (report, bounds)
    }

    private func describe(_ r: Report) -> String {
        "band \(r.band), top bar \(r.top), bottom bar \(r.bottom), scroll view frame \(r.scroll), its safe area insets \(r.insets)"
    }

    @Test func theBandRunsFromTheTopBarToTheBottomBar() async throws {
        let (r, bounds) = try await layOut { Probe(report: $0) }
        #expect(r.complete, "not every measurement arrived: \(describe(r))")
        #expect(abs(r.band.minY - r.top.maxY) < 0.5, "the band starts where the top bar ends: \(describe(r))")
        #expect(abs(r.band.maxY - r.bottom.minY) < 0.5, "the band ends where the bottom bar starts: \(describe(r))")
        #expect(r.band.minX >= bounds.minX - 0.5 && r.band.maxX <= bounds.maxX + 0.5, "the band lies inside the window: \(describe(r))")
        #expect(r.band.width > bounds.width / 2, "the band spans the scroll view's width: \(describe(r))")
    }

    @Test func anEndAtRestAboveTheBottomBarIsInsideTheBandAndOneUnderItIsNot() async throws {
        let (r, _) = try await layOut { Probe(report: $0) }
        #expect(r.complete, "not every measurement arrived: \(describe(r))")
        // An end marker 22 points tall resting 10 points above the bottom bar, as the task leaves it after a scroll to
        // the end; then the same marker sunk 6 points under the bar.
        let resting = CGRect(x: r.band.minX + 28, y: r.bottom.minY - 32, width: 200, height: 22)
        let underBar = resting.offsetBy(dx: 0, dy: 16)
        #expect(r.band.contains(resting), "an end wholly above the bar counts as seen: \(describe(r))")
        #expect(!r.band.contains(underBar), "an end partly under the bar never counts as seen: \(describe(r))")
        // And under the top bar, the same.
        let underTop = CGRect(x: r.band.minX + 28, y: r.top.maxY - 6, width: 200, height: 22)
        #expect(!r.band.contains(underTop), "an end partly under the top bar never counts as seen: \(describe(r))")
    }

    @Test func withNoBottomBarTheBandRunsToTheBottomOfTheSafeArea() async throws {
        let (r, bounds) = try await layOut(bottomBar: false) { Probe(report: $0, bottomBar: false) }
        #expect(!r.band.isEmpty && !r.top.isEmpty, "not every measurement arrived: \(describe(r))")
        #expect(abs(r.band.minY - r.top.maxY) < 0.5, "the band starts where the top bar ends: \(describe(r))")
        // Nothing is drawn over the bottom, so the band reaches the window's safe area there (the home indicator on
        // an iPhone, the window's edge on the Mac), and no further.
        #expect(r.band.maxY <= bounds.maxY + 0.5 && r.band.maxY > bounds.maxY - 60, "the band reaches the bottom: \(describe(r))")
    }
}
