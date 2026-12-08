import XCTest

/// Core's end-to-end proof (PLAN § 18 N1, in part): against a local door, the lock comes first; the simulator's Face ID,
/// matched by the harness from the command line, opens the session; the hub, feed and thread show through the package's
/// decoders; a hostile test message streams its reply as text; the stored rows replace the stream; Lock ends it all.
/// Run it with `bun native/tools/harness.ts ui ProofTests --match`.
final class ProofTests: XCTestCase {
    @MainActor
    func testUnlockReadSendAndLock() throws {
        guard let door = LaunchTests.door else {
            XCTFail("No local door address was given (TEST_RUNNER_SENTINEL_DOOR); the app was not launched.")
            return
        }
        let app = XCUIApplication()
        app.launchArguments = ["-SentinelDoor", door]
        app.launch()
        XCTAssertTrue(app.staticTexts["Sentinel"].waitForExistence(timeout: 20), "The lock screen did not appear")

        let proof = app.descendants(matching: .any)["proof.view"]
        XCTAssertTrue(proof.waitForExistence(timeout: 90), "The session did not open")
        XCTAssertTrue(app.staticTexts["ok"].waitForExistence(timeout: 10), "The hub's status is missing")
        attach(app, "core-proof-open")

        let send = app.buttons["proof.send"]
        XCTAssertTrue(send.waitForExistence(timeout: 10))
        send.tap()

        // The local door answers "**Heard.** You said `…`." with the first 80 characters of the message.
        let heard = app.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "Heard.")).firstMatch
        XCTAssertTrue(heard.waitForExistence(timeout: 60), "No reply arrived")
        let mine = app.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "<script>alert(1)</script>")).firstMatch
        XCTAssertTrue(mine.waitForExistence(timeout: 30), "The sent row did not come back from the thread as text")
        let token = app.staticTexts.containing(NSPredicate(format: "label CONTAINS %@", "<U+202E>")).firstMatch
        XCTAssertTrue(token.exists, "The right-to-left override was not shown as a token")
        attach(app, "core-proof-reply")

        app.buttons["proof.lock"].tap()
        XCTAssertTrue(app.staticTexts["Sentinel"].waitForExistence(timeout: 10))
        XCTAssertFalse(proof.waitForExistence(timeout: 2), "Door data stayed on screen after Lock")
        attach(app, "core-relocked")
    }

    @MainActor
    private func attach(_ app: XCUIApplication, _ name: String) {
        let shot = XCTAttachment(screenshot: app.screenshot())
        shot.name = name
        shot.lifetime = .keepAlways
        add(shot)
    }
}
