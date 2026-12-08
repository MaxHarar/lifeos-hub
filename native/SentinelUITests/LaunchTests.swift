import XCTest

/// The lock-first case (ISC-143): launched against a local door, the app shows the lock and nothing from the door.
/// The door's address comes from the harness through `TEST_RUNNER_SENTINEL_DOOR`; with none, the test fails before
/// it launches anything (ISC-209), so a UI test can never run the app against a door nobody chose.
final class LaunchTests: XCTestCase {
    static var door: String? {
        let value = ProcessInfo.processInfo.environment["SENTINEL_DOOR"] ?? ""
        return value.hasPrefix("http://127.0.0.1:48") ? value : nil
    }

    @MainActor
    func testLockFirst() throws {
        guard let door = Self.door else {
            XCTFail("No local door address was given (TEST_RUNNER_SENTINEL_DOOR); the app was not launched.")
            return
        }
        let app = XCUIApplication()
        app.launchArguments = ["-SentinelDoor", door]
        app.launch()

        XCTAssertTrue(app.staticTexts["Sentinel"].waitForExistence(timeout: 20), "The lock screen did not appear")
        XCTAssertTrue(app.staticTexts["lock.words"].exists || app.staticTexts["Locked"].exists, "The lock words are missing")
        XCTAssertFalse(app.descendants(matching: .any)["proof.view"].exists, "Door data was on screen while locked")

        let shot = XCTAttachment(screenshot: app.screenshot())
        shot.name = "core-lock"
        shot.lifetime = .keepAlways
        add(shot)
    }
}
