import Foundation
import Testing
@testable import SentinelKit

@Suite("Surface: Approve on today's door (ISC-148)")
struct ApproveRouteTests {
    static let hub = URL(string: "https://hub.example.ts.net:8443")!

    @Test("today's door names no device_approve: Approve opens the hub in the browser, and the app sends nothing")
    func browser() throws {
        let health = try Health(json: Fixture.json("health.json"))
        let route = ApproveRoute.decide(capability: Capability(health: health), endpoint: Self.hub)
        #expect(route == .browser(URL(string: "https://hub.example.ts.net:8443/")!))
        let local = ApproveRoute.decide(capability: Capability(health: health), endpoint: URL(string: "http://127.0.0.1:4812/feed?x=1#y")!)
        #expect(local == .browser(URL(string: "http://127.0.0.1:4812/")!))
        #expect(ApproveRoute.browserLabel == "Approve in Browser")
        #expect(ApproveRoute.browserNote == "Your hub opens in your browser. Approve the action there; nothing runs until you do.")
    }

    @Test("the app's words about approving never say passkey or promise a later build (AUDIT-DESIGN D2)")
    func words() {
        for words in [ApproveRoute.browserLabel, ApproveRoute.browserNote, ApproveRoute.browserReady, ApproveRoute.browserHint,
                      ApproveRoute.browserStatus] {
            let lower = words.lowercased()
            #expect(!lower.contains("passkey"), "\(words)")
            #expect(!lower.contains(" yet"), "\(words)")
            #expect(!words.isEmpty)
        }
        // The line under the buttons says what Approve does without repeating its label.
        #expect(!ApproveRoute.browserReady.contains(ApproveRoute.browserLabel))
    }

    @Test("a door that names device_approve gets the in-app route, which this run does not build")
    func inApp() {
        let health = Health(status: "ok", commit: "x", threadID: "t", lastMessageAt: nil, memoryAgeS: nil, voice: false, busy: false,
                            queued: 0, api: 1, catalog: 1, features: ["device_approve"])
        #expect(ApproveRoute.decide(capability: Capability(health: health), endpoint: Self.hub) == .inApp)
    }
}
