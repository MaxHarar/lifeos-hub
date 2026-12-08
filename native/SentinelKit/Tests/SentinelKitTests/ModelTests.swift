import Foundation
import Testing
@testable import SentinelKit

/// The pieces the screens are built from (PLAN § 4 to § 8, ISC-40 to ISC-75, ISC-150 to ISC-178).
@Suite("Model: talking")
struct TalkTests {
    // Times are milliseconds, as TalkMachine.tapMS is.
    @Test("hold to talk: a hold past 350 ms records, release sends; a tap shows the hint")
    func hold() {
        var m = TalkMachine()
        #expect(m.press(at: 0) == .none)
        #expect(m.tick(at: 349) == .none)
        #expect(m.tick(at: 350) == .startRecording)
        #expect(m.release(at: 2_000) == .stopAndSend)
        #expect(m.phase == .idle)
        #expect(m.press(at: 10_000) == .none)
        #expect(m.release(at: 10_100) == .showHint)
        #expect(TalkMachine.hint == "Hold to talk, release to send")
    }

    @Test("sliding away past 44 points cancels; sliding back clears it; a call interrupts and discards")
    func cancel() {
        var m = TalkMachine()
        _ = m.press(at: 0)
        #expect(m.move(distance: 10, at: 400) == .startRecording)
        #expect(m.move(distance: 44, at: 900) == .none)
        #expect(m.move(distance: 50, at: 1_000) == .showCancelHint)
        #expect(m.move(distance: 10, at: 1_100) == .clearCancelHint)
        #expect(m.move(distance: 60, at: 1_200) == .showCancelHint)
        #expect(m.release(at: 1_300) == .stopAndDiscard)
        _ = m.press(at: 5_000)
        _ = m.tick(at: 6_000)
        #expect(m.interrupt() == .stopAndDiscard)
        #expect(m.phase == .idle)
        #expect(m.interrupt() == .none)
    }

    @Test("tap to talk: one tap starts, the next sends")
    func tapToTalk() {
        var m = TalkMachine(mode: .tapToTalk)
        #expect(m.press(at: 0) == .startRecording)
        #expect(m.release(at: 100) == .none)
        #expect(m.press(at: 3_000) == .stopAndSend)
    }

    @Test("under 1,200 bytes of sound is not speech")
    func tooShort() {
        #expect(TalkMachine.outcome(pcmBytes: 1_199) == .showHint)
        #expect(TalkMachine.outcome(pcmBytes: 1_200) == .stopAndSend)
    }

    @Test("WAV: a 44-byte header for 16 kHz mono 16-bit PCM, little-endian samples, a six-minute ceiling")
    func wav() {
        let pcm = WAVEncoder.pcm([0, 1, -1, 32767, -32768])
        #expect(pcm == Data([0, 0, 1, 0, 0xFF, 0xFF, 0xFF, 0x7F, 0x00, 0x80]))
        let wav = WAVEncoder.wav(pcm: pcm)
        #expect(wav.count == WAVEncoder.headerSize + pcm.count)
        func u32(_ at: Int) -> UInt32 { wav[at..<(at + 4)].enumerated().reduce(0) { $0 | UInt32($1.element) << (8 * $1.offset) } }
        func u16(_ at: Int) -> UInt16 { UInt16(wav[at]) | UInt16(wav[at + 1]) << 8 }
        #expect(String(decoding: wav[0..<4], as: UTF8.self) == "RIFF")
        #expect(u32(4) == UInt32(36 + pcm.count))
        #expect(String(decoding: wav[8..<16], as: UTF8.self) == "WAVEfmt ")
        #expect(u32(16) == 16 && u16(20) == 1 && u16(22) == 1)
        #expect(u32(24) == 16_000 && u32(28) == 32_000 && u16(32) == 2 && u16(34) == 16)
        #expect(String(decoding: wav[36..<40], as: UTF8.self) == "data")
        #expect(u32(40) == UInt32(pcm.count))
        #expect(WAVEncoder.maxPCMBytes == 11_520_000)
        #expect(WAVEncoder.maxPCMBytes + WAVEncoder.headerSize <= DoorClient.maxRecording)
    }
}

@Suite("Model: the live turn and the conversation")
struct TurnTests {
    static func turn(_ name: String) throws -> LiveTurn {
        var live = LiveTurn()
        for line in try Fixture.lines(name) { live.step(StreamEvent.decode(line: line)) }
        return live
    }

    @Test("status words: waiting, up next, working, still working, stopped, failed")
    func words() throws {
        var live = LiveTurn()
        #expect(live.status() == "Sending")
        live.step(.accepted(id: 1, turn: 1, threadID: "t", clientID: "c"))
        #expect(live.status() == "Thinking")
        live.step(.queued(ahead: 2))
        #expect(live.status() == "Waiting behind 2")
        live.step(.queued(ahead: 0))
        #expect(live.status() == "Up next")
        live.step(.activity(tool: "Bash"))
        #expect(live.status() == "Working: Running a command")
        #expect(live.status(awaitingApproval: true) == "Waiting for your approval")
        live.step(.activity(tool: "mcp__x__y"))
        #expect(live.status() == "Working")
        #expect(live.lineStatus() == "Working")
        var writing = live
        writing.step(.delta("Hel"))
        #expect(writing.status() == "")
        #expect(writing.lineStatus() == "Writing")
        #expect(writing.lineStatus(awaitingApproval: true) == "Waiting for your approval")
        live.apply(.detached)
        #expect(live.status() == "Still working on the hub")
        #expect(try Self.turn("stream-stopped.ndjson").status() == "Stopped")
        var failed = LiveTurn()
        failed.apply(.failed(.offline))
        #expect(failed.status() == "Failed" && failed.failure == .offline)
    }

    @Test("a boundary starts the next message after one blank line; trailing space is trimmed")
    func boundary() {
        var live = LiveTurn()
        live.step(.delta("First."))
        live.step(.boundary)
        live.step(.boundary)
        live.step(.delta("Second. "))
        #expect(live.streamedText == "First.\n\nSecond.")
    }

    @Test("a recovered row replaces the streamed text exactly once; a recovered stop is a failure")
    func recovered() {
        var live = LiveTurn()
        live.step(.delta("partial"))
        let row = Row(id: 2, ts: Date(), role: .assistant, device: "hub", turn: 1, text: "Whole reply.")
        live.apply(.recovered(row))
        live.apply(.recovered(Row(id: 3, ts: Date(), role: .assistant, device: "hub", turn: 1, text: "Other.")))
        #expect(live.text == "Whole reply." && live.phase == .done && live.replyID == 2)
        var stopped = LiveTurn()
        stopped.apply(.recovered(Row(id: 12, ts: Date(), role: .system, device: "hub", turn: 11, text: "Stopped from iphone-fx01.", status: .stopped)))
        #expect(stopped.phase == .failed && stopped.status() == "Stopped")
    }

    @Test("which rows end a turn: the reply, or a failure, interruption or stop; never an approval row")
    func endsTurnRule() {
        func row(_ role: Row.Role, _ status: RowStatus? = nil, turn: Int = 4) -> Row {
            Row(id: 1, ts: Date(), role: role, device: "hub", turn: turn, text: "x", status: status)
        }
        #expect(endsTurn(row(.assistant), turn: 4))
        #expect(!endsTurn(row(.assistant, turn: 5), turn: 4))
        #expect(!endsTurn(row(.assistant), turn: nil))
        for s in [RowStatus.error, .interrupted, .stopped] { #expect(endsTurn(row(.system, s), turn: 4)) }
        for s in [RowStatus.approval, .approved, .denied, .expired] { #expect(!endsTurn(row(.system, s), turn: 4)) }
        #expect(!endsTurn(row(.user), turn: 4))
    }

    @Test("row styles: mine, reply, event, and anything from Vigil is an alert")
    func rowStyles() {
        func row(_ role: Row.Role, _ device: String) -> Row { Row(id: 1, ts: Date(), role: role, device: device, turn: 1, text: "x") }
        #expect(RowStyle.of(row(.user, "iphone-ab12cd34")) == .mine)
        #expect(RowStyle.of(row(.assistant, "hub")) == .reply)
        #expect(RowStyle.of(row(.system, "hub")) == .event)
        #expect(RowStyle.of(row(.system, "vigil")) == .alert)
        #expect(RowStyle.of(row(.user, "VIGIL")) == .alert)
    }

    @Test("focus opens only for this device's own send, while active, within 30 s; otherwise a chip")
    func focus() {
        let f = Focus(target: .card, id: 9)
        #expect(FocusRule.decide(focus: f, sentClientID: "a", acceptedClientID: "a", appActive: true, sentAt: 0, doneAt: 30) == .open(f))
        #expect(FocusRule.decide(focus: f, sentClientID: "a", acceptedClientID: "a", appActive: true, sentAt: 0, doneAt: 31) == .chip(f))
        #expect(FocusRule.decide(focus: f, sentClientID: "a", acceptedClientID: "b", appActive: true, sentAt: 0, doneAt: 1) == .chip(f))
        #expect(FocusRule.decide(focus: f, sentClientID: nil, acceptedClientID: "a", appActive: true, sentAt: 0, doneAt: 1) == .chip(f))
        #expect(FocusRule.decide(focus: f, sentClientID: "a", acceptedClientID: "a", appActive: false, sentAt: 0, doneAt: 1) == .chip(f))
        #expect(FocusRule.decide(focus: f, sentClientID: "a", acceptedClientID: "a", appActive: true, sentAt: 5, doneAt: 1) == .chip(f))
        #expect(FocusRule.decide(focus: nil, sentClientID: "a", acceptedClientID: "a", appActive: true, sentAt: 0, doneAt: 1) == .nothing)
    }
}

@Suite("Session: lifetime, polling, capability and the lock")
struct SessionTests {
    @Test("iPhone: background past 60 s ends the session; the lock ends it at once; quitting ends it")
    func touch() {
        // Each step returns whether that event ended the session. (#expect cannot take a mutating call itself.)
        var life = SessionLifetime(platform: .touch)
        var ended: [Bool] = [life.handle(.background, at: 0)]
        life.opened(at: 0)
        ended += [life.handle(.background, at: 10), life.handle(.foreground, at: 69)]
        #expect(life.open)
        ended += [life.handle(.background, at: 100), life.handle(.tick, at: 159), life.handle(.tick, at: 160)]
        #expect(!life.open)
        #expect(ended == [false, false, false, false, false, true])
        life.opened(at: 200)
        let locked = life.handle(.deviceLocked, at: 201)
        life.opened(at: 300)
        let quit = life.handle(.quit, at: 301)
        life.opened(at: 400)
        let slept = life.handle(.screensSlept, at: 401)
        #expect(locked && quit)
        #expect(!slept, "an iPhone has no screen sleep event of its own")
    }

    @Test("Mac: leaving the app has the same grace; screen sleep and a switched user end it at once")
    func mac() {
        var life = SessionLifetime(platform: .mac)
        life.opened(at: 0)
        let away = [life.handle(.resignedActive, at: 1), life.handle(.resignedActive, at: 30)]
        let back = life.handle(.foreground, at: 61)
        #expect(away == [false, false])
        #expect(back, "the grace runs from the first time it left")
        life.opened(at: 100)
        let slept = life.handle(.screensSlept, at: 101)
        life.opened(at: 200)
        let switched = life.handle(.userSessionResigned, at: 201)
        life.opened(at: 300)
        let locked = life.handle(.deviceLocked, at: 301)
        #expect(slept && switched && !locked)
    }

    @Test("polling reads the feed and health while open and active, and the thread only while it is on screen")
    func polling() {
        typealias C = PollScheduler.Context
        #expect(PollScheduler.targets(C(appActive: true, sessionOpen: true, conversationOpen: false)) == [.feed, .health])
        #expect(PollScheduler.targets(C(appActive: true, sessionOpen: true, conversationOpen: true)) == [.feed, .health, .thread])
        #expect(PollScheduler.targets(C(appActive: false, sessionOpen: true, conversationOpen: true)).isEmpty)
        #expect(PollScheduler.targets(C(appActive: true, sessionOpen: false, conversationOpen: true)).isEmpty)
        #expect(PollScheduler.interval == .seconds(3))
    }

    @Test("capability: today's door is api 0 and catalog 1; a feature is on only when named")
    func capability() throws {
        let today = Capability(health: try Health(json: Fixture.json("health.json")))
        #expect(today.api == 0 && today.catalog == 1 && today.features.isEmpty && !today.questionsOn && !today.approveInApp)
        let a1 = try Health(json: JSON.parse(#"{"status":"ok","commit":"c","thread_id":"f25ee28e-78e5-4105-928c-f833cd37bebc","last_message_at":null,"memory_age_s":null,"voice":false,"busy":false,"queued":0,"api":1,"catalog":2,"features":["questions","device_approve","warp"]}"#))
        let cap = Capability(health: a1)
        #expect(cap.questionsOn && cap.approveInApp && !cap.has(.focus) && !cap.voice)
    }

    @Test("the lock: a debug build with no door never unlocks; a refusal waits for the person; a stop says why")
    func lock() {
        var none = AppLock(hasDoor: false)
        let noneOpens = [none.becameActive(), none.askAgain()]
        #expect(none.state == .locked(.noDoor) && noneOpens == [false, false])
        var lock = AppLock(hasDoor: true)
        #expect(lock.state == .locked(nil))
        let first = lock.becameActive()
        #expect(first && lock.state == .unlocking)
        lock.checkFailed()
        #expect(lock.state == .locked(.notUnlocked))
        let reopened = lock.becameActive()
        #expect(!reopened, "after a refusal the sheet does not reopen by itself")
        let asked = lock.askAgain()
        lock.checkPassed(doorReachable: false)
        let afterUnreachable = lock.becameActive()
        #expect(asked && lock.state == .locked(.unreachable) && !afterUnreachable)
        let askedAgain = lock.askAgain()
        lock.checkPassed(doorReachable: true)
        #expect(askedAgain && lock.isOpen)
        lock.checkFailed()
        #expect(lock.isOpen, "a late failure cannot close an open lock")
        lock.sessionEnded(.addressRefused)
        let afterStop = lock.becameActive()
        #expect(lock.state == .locked(.stopped(.addressRefused)) && !afterStop)
        lock.sessionEnded()
        #expect(lock.state == .locked(nil))
        let afterPlainEnd = lock.becameActive()
        #expect(afterPlainEnd)
        #expect(AppLock.noDoorWords == "Debug build: no door given.")
    }
}
