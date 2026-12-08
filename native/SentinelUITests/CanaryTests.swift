import XCTest

/// The canary run of native PLAN § 15 (ISC-175, ISC-176), driven by `native/tools/container-canary.ts` and
/// `native/tools/log-canary.ts` against a local door. The app sends a message holding a random word; the door's
/// scripted runner echoes it, so the word is in the user row and the reply. A second message from another device,
/// whose stream is dropped at once, comes back as a reply card whose title carries the word. One talk round runs if
/// the microphone is granted. The app then goes to the background, so the system saves its app-switcher snapshot.
/// The tools then search the container and the log. With no door, no control address or no word the class fails
/// before it launches anything (ISC-209).
final class CanaryTests: XCTestCase {
    @MainActor
    func testCanary() async throws {
        continueAfterFailure = false
        let word = ProcessInfo.processInfo.environment["SENTINEL_CANARY"] ?? ""
        guard word.count >= 12, word.allSatisfy({ $0.isASCII && ($0.isLowercase || $0.isNumber) }) else {
            XCTFail("No canary word was given (TEST_RUNNER_SENTINEL_CANARY); the app was not launched.")
            return
        }
        let run = try ShotRun(prefix: "canary")
        try await run.canary(word: word)
    }
}

extension ShotRun {
    func canary(word: String) async throws {
        try await control("/face", ["on": "1"])
        launch()
        require(id("feed.screen"), 120, "the feed after unlock")

        // The app sends the word.
        if id("bar.conversation").waitForExistence(timeout: 5) { id("bar.conversation").tap() }
        require(id("conversation"), 20, "the conversation")
        send("canary \(word)")
        require(containing(word), 60, "the reply carrying the word")
        pause(2)

        // One talk round, if the microphone is granted. The door's voice stub always hears "dev heard this", so the
        // container check for audio is that no audio file exists, not a word.
        if id("composer.talk").waitForExistence(timeout: 10) {
            id("composer.talk").press(forDuration: 3.0)
            pause(5)
        }

        // A second message from another device, its stream dropped: the reply waits in the feed as a card.
        try await control("/ask", ["text": "canary card \(word)", "watch": "0"])
        if id("bar.back").waitForExistence(timeout: 5) { id("bar.back").tap() }
        require(id("feed.screen"), 20, "the feed")
        require(containing("card \(word)"), 90, "the card carrying the word")
        pause(2)

        // Home: the app leaves, its cover goes up at .inactive, and the system saves the switcher snapshot.
        #if os(iOS)
        XCUIDevice.shared.press(.home)
        #endif
        pause(6)
    }

    func containing(_ text: String) -> XCUIElement {
        app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", text)).firstMatch
    }
}
