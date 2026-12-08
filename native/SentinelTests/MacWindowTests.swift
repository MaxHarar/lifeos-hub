import Foundation
import Testing
#if os(macOS)
import AppKit
#endif
@testable import Sentinel

/// The Mac window, read from inside the running app (ISC-158): the size it opened at and the minimum AppKit holds a
/// resize to. A drag cannot go below the window's `contentMinSize` or `minSize`, so the larger of the two, as a content
/// size, is the smallest the window can be made. The harness's `mac-window` also launches the Release app fresh and
/// reads its window's size from the window server.
@MainActor
struct MacWindowTests {
    #if os(macOS)
    /// The app's one titled window, once SwiftUI has made it.
    private func mainWindow() async -> NSWindow? {
        for _ in 0..<100 {
            if let window = NSApp.windows.first(where: { $0.isVisible && $0.styleMask.contains(.titled) }) { return window }
            try? await Task.sleep(for: .milliseconds(50))
        }
        return nil
    }

    @Test func theWindowOpensAt1100By760() async throws {
        let window = try #require(await mainWindow())
        let content = window.contentRect(forFrameRect: window.frame).size
        #expect(content.width == WindowRules.opening.width && content.height == WindowRules.opening.height,
                "content size \(content)")
    }

    @Test func theWindowCannotBeMadeSmallerThan420By560() async throws {
        let window = try #require(await mainWindow())
        let fromMinSize = window.contentRect(forFrameRect: NSRect(origin: .zero, size: window.minSize)).size
        let smallest = NSSize(width: max(window.contentMinSize.width, fromMinSize.width),
                              height: max(window.contentMinSize.height, fromMinSize.height))
        #expect(smallest.width == WindowRules.minimum.width && smallest.height == WindowRules.minimum.height,
                "contentMinSize \(window.contentMinSize), minSize \(window.minSize)")
    }

    @Test func oneWindowOnly() async throws {
        _ = try #require(await mainWindow())
        #expect(NSWindow.allowsAutomaticWindowTabbing == false)
        #expect(NSApp.windows.filter { $0.isVisible && $0.styleMask.contains(.titled) }.count == 1)
    }
    #endif
}
