import XCTest

/// A Debug build given no door has none (PLAN § 13, ATTACK X5, ISC-209): the lock says so, offers no Unlock, and
/// nothing is sent. This class alone launches the app with no address, on purpose.
final class NoDoorTests: XCTestCase {
    @MainActor
    func testNoDoorMeansNoUnlock() throws {
        let app = XCUIApplication()
        app.launchArguments = []
        app.launch()

        XCTAssertTrue(app.staticTexts["Debug build: no door given."].waitForExistence(timeout: 20))
        XCTAssertFalse(app.buttons["lock.unlock"].exists, "Unlock was offered with no door")
        XCTAssertFalse(app.buttons["Unlock"].exists, "Unlock was offered with no door")
        XCTAssertFalse(app.descendants(matching: .any)["proof.view"].exists)

        let shot = XCTAttachment(screenshot: app.screenshot())
        shot.name = "core-debug-no-door"
        shot.lifetime = .keepAlways
        add(shot)
    }
}
