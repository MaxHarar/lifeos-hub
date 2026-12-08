import CoreGraphics
import XCTest

/// Drives the Surface states of native PLAN § 16 against a local door and asks `native/tools/shots.ts` to capture
/// each one with `simctl io`, so every capture is the whole device screen under its § 16 name. The tool's control
/// port seeds the door as another device, enrols Face ID, and cuts the hub away for the offline states. With no door
/// or no control address the class fails before it launches anything (ISC-209).
final class ShotTests: XCTestCase {
    @MainActor
    func testPhone() async throws {
        continueAfterFailure = false
        let run = try ShotRun(prefix: "iphone")
        try await run.phone()
    }

    @MainActor
    func testPad() async throws {
        continueAfterFailure = false
        let run = try ShotRun(prefix: "ipad")
        try await run.pad()
    }
}

/// One device's walk through the states.
@MainActor
final class ShotRun {
    let app = XCUIApplication()
    let door: String
    let shots: String
    let prefix: String

    struct NoAddress: Error, CustomStringConvertible {
        let description: String
    }

    init(prefix: String) throws {
        let env = ProcessInfo.processInfo.environment
        let door = env["SENTINEL_DOOR"] ?? ""
        let shots = env["SENTINEL_SHOTS"] ?? ""
        guard door.hasPrefix("http://127.0.0.1:48"), shots.hasPrefix("http://127.0.0.1:48") else {
            XCTFail("No local door or shots address was given (TEST_RUNNER_SENTINEL_DOOR, TEST_RUNNER_SENTINEL_SHOTS); the app was not launched.")
            throw NoAddress(description: "no local door")
        }
        self.door = door
        self.shots = shots
        self.prefix = prefix
    }

    // MARK: The iPhone

    func phone() async throws {
        // Unlock: Face ID enrolled, and shots.ts posts a matching face every 1.5 s, which answers the sheet the app
        // opens by itself when it becomes active with no session (PLAN § 7). With no face enrolled the check falls
        // back to the device passcode (it is `.deviceOwnerAuthentication`), so P8 is taken after Lock Now instead.
        try await control("/face", ["on": "1"])
        launch()
        require(id("feed.screen"), 120, "the feed after unlock")
        audit("feed, light")

        // P2: something has finished and nothing needs him; the board is open.
        try await control("/ask", ["text": "Rewrite the brief for Monday", "watch": "1"])
        require(app.staticTexts["Nothing needs you."], 30, "the quiet line")
        require(starting("Last finished"), 30, "the last finished line")
        pause(1)
        try await snap("P2-quiet")

        // P1: a short approval answered where it is, with an alert below it; light, dark, and an accessibility size.
        try await control("/ask", ["text": "approve", "watch": "0"])
        try await control("/alert", ["title": "Garmin sync failed twice", "text": "The 9:00 and 10:00 pulls both timed out."])
        arrived(prefixed("approval.card."), 40, "the approval card")
        require(prefixed("card."), 20, "the alert card")
        pause(2.5)
        XCUIDevice.shared.appearance = .dark
        pause(1.5)
        try await snap("P1-feed-approval-dark")
        XCUIDevice.shared.appearance = .light
        pause(1.5)
        try await snap("P1-feed-approval-light")
        inkDrawn(inset(in: prefixed("approval.card.")), "the short card's rows")
        app.terminate()
        launch(["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXL"])
        require(prefixed("approval.card."), 90, "the approval card at AX3")
        pause(2.5)
        try await snap("P1-feed-approval-ax3")
        app.terminate()
        // The largest size there is (AX5), to show nothing is cut off or overlaps at the top of the range.
        launch(["-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL"])
        require(prefixed("approval.card."), 90, "the approval card at AX5")
        pause(2.5)
        try await snap("P1-feed-approval-ax5")
        app.terminate()
        launch()
        require(prefixed("approval.card."), 90, "the approval card after relaunch")
        pause(2)
        controlsMeetMinimum("the feed with an approval")

        // P11: the first Approve in a run of the app says once what will happen, in a part-height sheet (ISC-148).
        // Its buttons are at least 44 points on screen (ISC-154): the system draws such a sheet inset and scaled down,
        // and the round 3 readiness walk measured them at 164 by 42. Cancel leaves the card waiting.
        tap(id("approval.approve"), "Approve in Browser on the short card")
        require(id("browserNote.words"), 10, "the note's words")
        pause(1.5)
        try await snap("P11-browser-note")
        hitTarget(id("browserNote.open"), "Open Hub on the note")
        hitTarget(id("browserNote.cancel"), "Cancel on the note")
        controlsMeetMinimum("the Approve in Browser note")
        id("browserNote.cancel").tap()
        let noteGone = Date().addingTimeInterval(10)
        while id("browserNote.words").exists && Date() < noteGone { pause(0.25) }
        XCTAssertFalse(id("browserNote.words").exists, "Cancel closes the note")
        require(prefixed("approval.card."), 5, "the card still waiting after Cancel")
        pause(2)
        tap(id("approval.deny"), "Deny on the short card")
        requireDenied("the denied card's closed line")

        // T1: a question Sentinel raised, with three chips.
        try await control("/ask", ["text": "ask 3", "watch": "0"])
        arrived(prefixed("question.card."), 40, "the Your call card")
        pause(1.5)
        try await snap("T1-your-call")
        controlsMeetMinimum("Your call")
        let chips = app.descendants(matching: .any).matching(identifier: "question.chip")
        require(chips.element(boundBy: 1), 5, "the second chip")
        chips.element(boundBy: 1).tap()

        // P3: a 43-line action opened from its card, at its top and at its end.
        try await control("/ask", ["text": "approve tall", "watch": "0"])
        arrived(id("approval.readAll"), 90, "Read the Whole Action")
        pause(1)
        id("approval.readAll").tap()
        require(id("approval.task"), 20, "the approval task")
        pause(2.5)
        try await snap("P3-approval-long-top")
        let end = id("approval.end")
        for _ in 0..<14 where !(end.exists && end.isHittable) { id("approval.task").swipeUp(velocity: .slow) }
        id("approval.task").swipeUp(velocity: .slow)
        pause(3)
        try await snap("P3-approval-long-end")
        XCTAssertTrue(id("approval.approve").isEnabled, "Approve arms once the end of the action has been seen")
        controlsMeetMinimum("the approval task")
        tap(id("approval.deny"), "Deny in the task's bar")
        requireSettledInTask("the settled words")
        pause(1)
        id("bar.back").tap()

        // P3b: the same, scrolled the way a hurried thumb scrolls: fast swipes that stop once the end line is wholly
        // above the bar the buttons sit on, which is what he sees. Approve arms within 2 s of that (ISC-147); the
        // readiness walk's testD_Gate saw it stay off, because the clear band was cut twice by the bars.
        try await control("/ask", ["text": "approve tall", "watch": "0"])
        arrived(id("approval.readAll"), 90, "Read the Whole Action, a second time")
        pause(1)
        id("approval.readAll").tap()
        require(id("approval.task"), 20, "the second approval task")
        pause(2)
        let approve = id("approval.approve")
        require(approve, 10, "Approve in the task's bar")
        XCTAssertFalse(approve.isEnabled, "Approve waits at the top of a long action")
        // The bar's glass starts 10 points above the buttons (ApprovalTaskView's padding).
        func endAboveBar() -> Bool { end.exists && end.frame.maxY <= approve.frame.minY - 10 }
        for _ in 0..<24 where !endAboveBar() { id("approval.task").swipeUp(velocity: .default) }
        XCTAssertTrue(endAboveBar(), "the end line rests wholly above the bar")
        let armBy = Date().addingTimeInterval(2)
        while !approve.isEnabled && Date() < armBy { pause(0.1) }
        XCTAssertTrue(approve.isEnabled, "Approve arms within 2 s of the end line resting wholly above the bar after a fast scroll")
        try await snap("P3-approval-long-fast")
        tap(id("approval.deny"), "Deny in the task's bar, a second time")
        requireSettledInTask("the settled words, a second time")
        pause(1)
        id("bar.back").tap()

        // P9: an alert whose title carries a right-to-left override and an isolate. The feed shows each as a visible
        // token, so the title cannot read as something it does not say (security review R2, finding 5).
        try await control("/alert", ["title": "Invoice \u{202E}fdp.exe\u{202C} from billing",
                                     "text": "Paid \u{2066}twice\u{2069} today."])
        let hostile = app.descendants(matching: .any)
            .matching(NSPredicate(format: "label CONTAINS %@", "<U+202E>")).firstMatch
        arrived(hostile, 40, "the alert's title with its override drawn as a token")
        XCTAssertFalse(app.descendants(matching: .any)
            .matching(NSPredicate(format: "label CONTAINS %@", "\u{202E}")).firstMatch.exists,
                       "no label carries the override itself")
        pause(1.5)
        try await snap("P9-hostile-title")

        // P10: an action whose rows hold wide and joined characters. Each row is drawn whole, cut again with fewer
        // cells until it fits; nothing is shrunk or cut off (security review R2, finding 4). On this iPhone it takes
        // 13 rows, so the card shows its first 8 and says where they stop, and the whole of it is in the task. Round 3
        // found this card drawn clear, saying "0 more lines" (R3-3); the ink checks read the screen, since a view
        // drawn clear keeps its place in the element tree.
        try await control("/ask", ["text": "approve wide", "watch": "0"])
        let wideMore = id("approval.more")
        arrived(wideMore, 60, "where the wide card's first rows stop")
        XCTAssertEqual(wideMore.label, "Line 3 continues, then 1 more line")
        pause(2.5)
        inkDrawn(inset(in: prefixed("approval.card.")), "the wide card's first rows")
        try await snap("P10-approval-wide")
        tap(id("approval.readAll"), "Read the Whole Action on the wide card")
        require(id("approval.task"), 20, "the wide action's task")
        let wideRow = id("approval.task").descendants(matching: .any)
            .matching(NSPredicate(format: "label CONTAINS %@", "must-stay-visible")).firstMatch
        require(wideRow, 20, "the wide action's last row, in its task")
        let wideEnd = id("approval.end")
        for _ in 0..<8 where !(wideEnd.exists && wideEnd.isHittable) { id("approval.task").swipeUp(velocity: .slow) }
        pause(2)
        inkDrawn(inset(in: id("approval.task")), "the wide action's rows in its task")
        try await snap("P10-approval-wide-task")
        let wideApprove = id("approval.approve")
        let wideArmBy = Date().addingTimeInterval(8)
        while !wideApprove.isEnabled && Date() < wideArmBy { pause(0.1) }
        XCTAssertTrue(wideApprove.isEnabled, "Approve arms once the wide action's end has been seen, every row whole")
        tap(id("approval.deny"), "Deny in the wide action's task")
        requireSettledInTask("the wide action's settled words")
        pause(1)
        id("bar.back").tap()

        // P4: the conversation with a formatted reply and an alert row, Stop in the slot while a turn runs.
        require(id("bar.conversation"), 20, "the Conversation button")
        id("bar.conversation").tap()
        require(id("conversation"), 20, "the conversation")
        send("What's on for today?")
        require(starting("Sentinel, "), 40, "a reply")
        pause(2)

        // P12: a link in a reply opens nothing by itself; the link check is a part-height sheet like the note, with
        // the same 44 point rule for its buttons (ISC-180, ISC-154).
        send("link")
        // The reply's last paragraph is the link alone, so the paragraph's centre is the link whichever way the
        // system exposes it (a link element, or the paragraph's text).
        let asLink = app.links["Read the plan"]
        let asText = app.staticTexts["Read the plan"]
        let linkBy = Date().addingTimeInterval(40)
        while !asLink.exists && !asText.exists && Date() < linkBy { pause(0.5) }
        XCTAssertTrue(asLink.exists || asText.exists, "the reply's link")
        pause(1)
        (asLink.exists ? asLink : asText).tap()
        require(id("link.host"), 10, "the link check")
        pause(1.5)
        try await snap("P12-link-check")
        hitTarget(id("link.open"), "Open on the link check")
        hitTarget(id("link.cancel"), "Cancel on the link check")
        controlsMeetMinimum("the link check")
        id("link.cancel").tap()
        let checkGone = Date().addingTimeInterval(10)
        while id("link.host").exists && Date() < checkGone { pause(0.25) }
        XCTAssertFalse(id("link.host").exists, "Cancel closes the link check and opens nothing")
        controlsMeetMinimum("the conversation")
        send("slow 30")
        require(id("composer.stop"), 30, "Stop in the slot")
        pause(4)
        try await snap("P4-conversation")
        audit("conversation")
        controlsMeetMinimum("the conversation while a turn runs")
        id("composer.stop").tap()
        require(id("composer.talk"), 40, "Talk back in the slot after Stop")

        // T2: a reply whose focus missed the rule (it came back after 30 s) offers an Open chip.
        try await control("/ask", ["text": "think 34", "watch": "0"])
        pause(1)
        send("focus row")
        require(id("reply.openChip"), 120, "the Open chip")
        pause(1.5)
        try await snap("T2-open-chip")
        controlsMeetMinimum("the Open chip")

        // P5: the listening bar while Talk is held, captured by shots.ts during the hold.
        if id("composer.talk").waitForExistence(timeout: 20) {
            try await control("/snap", ["name": "\(prefix)-P5-talking", "delay": "1900", "async": "1"])
            id("composer.talk").press(forDuration: 3.6)
            pause(3)
        }

        // The cover: the app switcher's view of the app while it is not active.
        id("bar.back").tap()
        require(id("feed.screen"), 10, "the feed")
        pause(1)
        switcher()
        try await snap("cover")
        app.activate()
        require(id("feed.screen"), 90, "the feed after the switcher")

        // P8: Lock Now from the status sheet. The app stays active, so no sheet opens by itself: the lock waits, with
        // Unlock, until he asks. Unlock then opens a new session for P6.
        pause(1)
        tap(id("bar.ring"), "the ring")
        require(id("status.lockNow"), 20, "Lock Now in the status sheet")
        pause(1)
        controlsMeetMinimum("the status sheet")
        tap(id("status.lockNow"), "Lock Now")
        require(id("lock.unlock"), 30, "the lock with Unlock")
        pause(1.5)
        try await snap("P8-locked")
        audit("lock")
        controlsMeetMinimum("the lock")
        id("lock.unlock").tap()
        require(id("feed.screen"), 90, "the feed after Unlock")

        // P6: the hub out of reach with the feed kept.
        pause(2)
        try await control("/cut")
        require(id("feed.offline"), 60, "the offline card")
        pause(1.5)
        try await snap("P6-offline")
        controlsMeetMinimum("offline")
        finishHitTargets()
    }

    // MARK: The iPad

    func pad() async throws {
        #if os(iOS)
        XCUIDevice.shared.orientation = .landscapeLeft
        #endif
        try await control("/face", ["on": "1"])
        launch()
        require(id("surface"), 120, "the surface after unlock")

        // W1: the feed beside the conversation.
        try await control("/ask", ["text": "What should I focus on today?", "watch": "1"])
        try await control("/ask", ["text": "approve", "watch": "0"])
        arrived(prefixed("approval.card."), 40, "the approval card")
        require(starting("Sentinel, "), 40, "a reply in the conversation")
        pause(2.5)
        try await snap("W1-feed-conversation")
        XCUIDevice.shared.appearance = .dark
        pause(1.5)
        try await snap("W1-feed-conversation-dark")
        XCUIDevice.shared.appearance = .light
        pause(1)
        inkDrawn(inset(in: prefixed("approval.card.")), "the short card's rows")
        audit("feed and conversation")
        controlsMeetMinimum("the feed and the conversation")

        // W5: the note on the iPad, where the sheet is a form sheet (ISC-148, ISC-154).
        tap(id("approval.approve"), "Approve in Browser on the short card")
        require(id("browserNote.words"), 10, "the note's words")
        pause(1.5)
        try await snap("W5-browser-note")
        hitTarget(id("browserNote.open"), "Open Hub on the note")
        hitTarget(id("browserNote.cancel"), "Cancel on the note")
        id("browserNote.cancel").tap()
        let noteGone = Date().addingTimeInterval(10)
        while id("browserNote.words").exists && Date() < noteGone { pause(0.25) }
        XCTAssertFalse(id("browserNote.words").exists, "Cancel closes the note")
        pause(2)
        tap(id("approval.deny"), "Deny on the short card")
        requireDenied("the denied card's closed line")

        // W2: a long approval opened on the right.
        try await control("/ask", ["text": "approve tall", "watch": "0"])
        arrived(id("approval.readAll"), 90, "Read the Whole Action")
        pause(1)
        id("approval.readAll").tap()
        require(id("approval.task"), 20, "the approval task on the right")
        pause(2.5)
        try await snap("W2-approval-open")
        inkDrawn(inset(in: id("approval.task")), "the long action's rows on the right")
        controlsMeetMinimum("the approval task on the right")
        let end = id("approval.end")
        for _ in 0..<14 where !(end.exists && end.isHittable) { id("approval.task").swipeUp(velocity: .slow) }
        pause(2)
        tap(id("approval.deny"), "Deny in the task's bar")
        requireSettledInTask("the settled words")
        id("bar.back").tap()

        // W3: quiet, and talking.
        require(app.staticTexts["Nothing needs you."], 40, "the quiet line")
        controlsMeetMinimum("quiet")
        if id("composer.talk").waitForExistence(timeout: 20) {
            try await control("/snap", ["name": "\(prefix)-W3-quiet-talking", "delay": "1900", "async": "1"])
            id("composer.talk").press(forDuration: 3.6)
            pause(3)
        }

        // W4: offline while open, with words in the box.
        let field = id("composer.field")
        require(field, 20, "the box")
        field.tap()
        field.typeText("Move the long run to Sunday")
        try await control("/cut")
        require(id("feed.offline"), 60, "the offline card")
        pause(1.5)
        try await snap("W4-offline")
        controlsMeetMinimum("offline")
        finishHitTargets()
    }

    // MARK: Helpers

    func launch(_ extra: [String] = []) {
        app.launchArguments = ["-SentinelDoor", door] + extra
        app.launch()
    }

    func id(_ identifier: String) -> XCUIElement {
        app.descendants(matching: .any)[identifier]
    }

    func prefixed(_ start: String) -> XCUIElement {
        app.descendants(matching: .any).matching(NSPredicate(format: "identifier BEGINSWITH %@", start)).firstMatch
    }

    func starting(_ text: String) -> XCUIElement {
        app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH %@", text)).firstMatch
    }

    func require(_ element: XCUIElement, _ timeout: TimeInterval, _ what: String) {
        if !element.waitForExistence(timeout: timeout) {
            let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
            shot.name = "missing-\(what)"
            shot.lifetime = .keepAlways
            XCTContext.runActivity(named: "Missing: \(what)") { $0.add(shot) }
            XCTFail("Not on screen in \(Int(timeout)) s: \(what)\n\(app.debugDescription)")
        }
    }

    /// Taps once the control takes touches: Deny and Approve ignore them for 1.5 s after the card last moved.
    /// A card that arrives while he is on the feed waits behind "N new" until he taps it (R1), so this taps the pill
    /// whenever it shows and then looks for the card.
    func arrived(_ element: XCUIElement, _ timeout: TimeInterval, _ what: String) {
        let pill = id("feed.new")
        let deadline = Date().addingTimeInterval(timeout)
        while Date() < deadline, !element.exists {
            if pill.exists, pill.isHittable { pill.tap() }
            pause(0.5)
        }
        require(element, 2, what)
    }

    /// Once he has answered in the task, it shows the card's closed line ("Denied 4:38 AM"), with words below it only
    /// when another device settled it or nothing better is known (AUDIT-DESIGN D8). The closed line is looked for inside
    /// the task, since the feed behind it holds closed lines of its own.
    func requireSettledInTask(_ what: String) {
        requireDenied(in: id("approval.task"), what)
    }

    /// A Deny just tapped lands: the card's closed line (or, in a task, the settled words) appears. The wait allows
    /// the request its own 30 s timeout and a margin, since this Mac runs the walk under heavy load; if the app says
    /// the Deny failed, the walk fails with the app's words rather than with a missing element. Each wait is printed,
    /// so a slow door shows in the log.
    func requireDenied(in container: XCUIElement? = nil, _ what: String) {
        let scope = container.map { $0.descendants(matching: .any) } ?? app.descendants(matching: .any)
        let closed = scope.matching(NSPredicate(format: "identifier BEGINSWITH %@", "card.closed.")).firstMatch
        let settled = id("approval.settled")
        let notice = id("approval.notice")
        let started = Date()
        let deadline = started.addingTimeInterval(35)
        while Date() < deadline, !closed.exists, !(container != nil && settled.exists), !notice.exists { pause(0.25) }
        let waited = String(format: "%.1f", Date().timeIntervalSince(started))
        if notice.exists && !closed.exists {
            XCTFail("\(what): the app said \"\(notice.label)\" after \(waited) s")
            return
        }
        let landed = closed.exists || (container != nil && settled.exists)
        print("DENY \(prefix) \(what): \(landed ? "landed" : "not landed") after \(waited) s")
        require(closed.exists || container == nil ? closed : settled, 1, what)
    }

    func tap(_ element: XCUIElement, _ what: String) {
        require(element, 20, what)
        let deadline = Date().addingTimeInterval(10)
        while !element.isEnabled && Date() < deadline { pause(0.25) }
        element.tap()
    }

    func send(_ text: String) {
        let field = id("composer.field")
        require(field, 20, "the box")
        field.tap()
        field.typeText(text)
        require(id("composer.send"), 10, "Send")
        id("composer.send").tap()
    }

    func pause(_ seconds: TimeInterval) {
        RunLoop.current.run(until: Date().addingTimeInterval(seconds))
    }

    /// Controls found under 44 by 44 points so far in this run; `finishHitTargets()` fails the run on any (ISC-154).
    var small: [String] = []

    /// One control's frame on screen, as the system draws it, is at least 44 by 44 points (ISC-154).
    func hitTarget(_ element: XCUIElement, _ what: String) {
        require(element, 10, what)
        let f = element.frame
        print("HIT \(prefix) \(what): \(Int(f.width.rounded())) by \(Int(f.height.rounded()))")
        if f.width < 43.5 || f.height < 43.5 { small.append("\(what) is \(Int(f.width.rounded())) by \(Int(f.height.rounded()))") }
    }

    /// The inset of the exact action inside a card or a task.
    func inset(in container: XCUIElement) -> XCUIElement {
        container.descendants(matching: .any).matching(identifier: "approval.action").firstMatch
    }

    /// The element's text is on screen: a picture of its frame, less 8 points at each edge for its border, holds ink
    /// and not only its ground (R3-3). The element tree cannot tell, since a view drawn clear keeps its frame and its
    /// labels. Ink is any pixel more than 60 levels of luminance from the picture's commonest level, which is its
    /// ground, in light and dark alike.
    func inkDrawn(_ element: XCUIElement, _ what: String) {
        require(element, 10, what)
        let shot = element.screenshot()
        #if os(iOS)
        let picture = shot.image.cgImage
        #else
        let picture = shot.image.cgImage(forProposedRect: nil, context: nil, hints: nil)
        #endif
        guard let picture, element.frame.width > 16, element.frame.height > 16 else {
            XCTFail("\(what): no picture of its frame")
            return
        }
        let scale = Double(picture.width) / Double(element.frame.width)
        let margin = Int((8 * scale).rounded())
        let width = picture.width - 2 * margin
        let height = picture.height - 2 * margin
        guard width > 0, height > 0,
              let inner = picture.cropping(to: CGRect(x: margin, y: margin, width: width, height: height)) else {
            XCTFail("\(what): its frame is too small to read")
            return
        }
        var pixels = [UInt8](repeating: 0, count: width * height * 4)
        let painted = pixels.withUnsafeMutableBytes { buffer -> Bool in
            guard let context = CGContext(data: buffer.baseAddress, width: width, height: height, bitsPerComponent: 8,
                                          bytesPerRow: width * 4, space: CGColorSpaceCreateDeviceRGB(),
                                          bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return false }
            context.draw(inner, in: CGRect(x: 0, y: 0, width: width, height: height))
            return true
        }
        guard painted else {
            XCTFail("\(what): its picture could not be read")
            return
        }
        var levels = [Int](repeating: 0, count: 256)
        for i in stride(from: 0, to: pixels.count, by: 4) {
            levels[(299 * Int(pixels[i]) + 587 * Int(pixels[i + 1]) + 114 * Int(pixels[i + 2])) / 1000] += 1
        }
        let ground = levels.indices.max { levels[$0] < levels[$1] } ?? 0
        let ink = levels.indices.filter { abs($0 - ground) > 60 }.reduce(0) { $0 + levels[$1] }
        let share = Double(ink) / Double(width * height)
        print("INK \(prefix) \(what): \(String(format: "%.3f", share)) of \(width) by \(height) px")
        XCTAssertGreaterThan(share, 0.01, "\(what): nothing drawn in its frame, \(String(format: "%.3f", share)) of it ink")
    }

    /// Every button, switch, toggle and slider of the app on screen is at least 44 by 44 points (ISC-154), read from one
    /// snapshot of the element tree. Not counted, as the system's own: the keyboard and its keys, and a sheet's
    /// grabber (the system draws it, and its size is not the app's to set). Links inside reply text are words, not
    /// controls. Text fields are measured by the capsule around them.
    func controlsMeetMinimum(_ screen: String) {
        guard let root = try? app.snapshot() else {
            small.append("\(screen): the app's element tree could not be read")
            return
        }
        let window = app.windows.firstMatch.frame
        let kinds: [XCUIElement.ElementType: String] = [.button: "button", .switch: "switch", .toggle: "toggle", .slider: "slider"]
        var checked = 0
        var skipped: [String] = []
        var stack: [XCUIElementSnapshot] = [root]
        while let node = stack.popLast() {
            if node.elementType == .keyboard { continue }
            stack.append(contentsOf: node.children)
            guard let kind = kinds[node.elementType] else { continue }
            let f = node.frame
            guard !f.isEmpty, window.isEmpty || window.intersects(f) else { continue }
            if node.identifier.isEmpty && node.label.lowercased().contains("grabber") {
                skipped.append("'\(node.label)' \(Int(f.width.rounded())) by \(Int(f.height.rounded()))")
                continue
            }
            checked += 1
            if f.width < 43.5 || f.height < 43.5 {
                small.append("\(screen): \(kind) '\(node.identifier)' '\(node.label)' is \(Int(f.width.rounded())) by \(Int(f.height.rounded()))")
            }
        }
        let note = skipped.isEmpty ? "" : "; the system's own, not counted: \(skipped.joined(separator: ", "))"
        print("HIT \(prefix) \(screen): \(checked) control(s) measured\(note)")
    }

    func finishHitTargets() {
        for line in small { print("HIT \(prefix) under 44: \(line)") }
        XCTAssertTrue(small.isEmpty, "controls under 44 points on screen: \(small.joined(separator: "; "))")
    }

    /// Xcode's accessibility audit of what is on screen (labels, Dynamic Type, contrast, hit regions, traits). Every
    /// issue is printed to the run's log as an `AUDIT` line for the record and none fails the run: the audit reads
    /// the system's own glass and status bar too, so its findings are read by a person, not counted by a script.
    func audit(_ screen: String) {
        // Dynamic Type, clipped text and traits are audit types of iOS only; without this the UI test target does not
        // build for the Mac, and the Mac window test (`harness.ts mac-window`) never runs.
        #if os(iOS)
        let names: [(XCUIAccessibilityAuditType, String)] = [
            (.contrast, "contrast"), (.elementDetection, "element detection"), (.hitRegion, "hit region"),
            (.sufficientElementDescription, "description"), (.dynamicType, "dynamic type"), (.textClipped, "text clipped"),
            (.trait, "trait"),
        ]
        #else
        let names: [(XCUIAccessibilityAuditType, String)] = [
            (.contrast, "contrast"), (.elementDetection, "element detection"), (.hitRegion, "hit region"),
            (.sufficientElementDescription, "description"),
        ]
        #endif
        // The audit refuses a target while the system's Face ID sheet is still leaving ("Invalid target app"), so a
        // refused audit is tried once more after the app is brought to the front; a count is printed only for an
        // audit that ran.
        for attempt in 1...2 {
            var issues = 0
            do {
                try app.performAccessibilityAudit(for: .all) { issue in
                    issues += 1
                    let kind = names.first { issue.auditType.contains($0.0) }?.1 ?? "other"
                    let element = issue.element.map { "'\($0.identifier)' '\($0.label)'" } ?? "no element"
                    print("AUDIT \(self.prefix) \(screen): \(kind): \(issue.compactDescription) [\(element)]")
                    return true
                }
                print("AUDIT \(prefix) \(screen): \(issues) issue(s)")
                return
            } catch {
                print("AUDIT \(prefix) \(screen): the audit did not run (attempt \(attempt)): \(error)")
                pause(2)
                app.activate()
                pause(1)
            }
        }
    }

    /// Swipes up from the bottom edge and holds, which opens the app switcher while the app stays in it.
    func switcher() {
        let bottom = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.998))
        let middle = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.62))
        bottom.press(forDuration: 0.05, thenDragTo: middle, withVelocity: .slow, thenHoldForDuration: 1.2)
        pause(2)
    }

    func snap(_ state: String) async throws {
        try await control("/snap", ["name": "\(prefix)-\(state)"])
    }

    @discardableResult
    func control(_ path: String, _ query: [String: String] = [:]) async throws -> String {
        guard var parts = URLComponents(string: shots + path) else { throw NoAddress(description: "bad control address") }
        parts.queryItems = query.sorted { $0.key < $1.key }.map { URLQueryItem(name: $0.key, value: $0.value) }
        guard let url = parts.url else { throw NoAddress(description: "bad control address") }
        var request = URLRequest(url: url)
        request.timeoutInterval = 150
        let (data, response) = try await URLSession.shared.data(for: request)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        let body = String(decoding: data, as: UTF8.self)
        if status != 200 { XCTFail("shots.ts \(path) answered \(status): \(body)") }
        return body
    }
}
