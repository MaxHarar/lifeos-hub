import Foundation
import Testing
@testable import SentinelKit

/// Security review R2, finding 2: Speak Replies fetched a reply's audio and played it with no look at whether he was
/// still there. Leaving the screen stopped only audio already playing, so audio that arrived after he left, or after
/// a screen recording began, was spoken anyway.
@Suite("Voice: a reply is spoken only to a screen he is still on (security review R2, finding 2)")
struct SpeechGateTests {
    @Test("on screen, nothing capturing, session open: the reply is fetched and played")
    func plainPath() throws {
        let gate = SpeechGate()
        let ticket = try #require(gate.mayStart(sessionOpen: true))
        #expect(gate.mayPlay(ticket, sessionOpen: true))
    }

    @Test("nothing is fetched while away, while captured, or with no session")
    func noTicket() {
        var gate = SpeechGate()
        #expect(gate.mayStart(sessionOpen: false) == nil)
        gate.screen(false)
        #expect(gate.mayStart(sessionOpen: true) == nil)
        gate.screen(true)
        gate.capture(true)
        #expect(gate.mayStart(sessionOpen: true) == nil)
        gate.capture(false)
        #expect(gate.mayStart(sessionOpen: true) != nil)
    }

    @Test("he leaves while the hub makes the audio: it is not played, even if he is back when it arrives")
    func leftDuringFetch() throws {
        var gate = SpeechGate()
        let ticket = try #require(gate.mayStart(sessionOpen: true))
        gate.screen(false)
        #expect(!gate.mayPlay(ticket, sessionOpen: true))
        gate.screen(true)
        #expect(!gate.mayPlay(ticket, sessionOpen: true))
        // A new reply after he is back is spoken.
        let next = try #require(gate.mayStart(sessionOpen: true))
        #expect(gate.mayPlay(next, sessionOpen: true))
    }

    @Test("a recording of the screen begins while the audio is fetched: it is not played, even after it stops")
    func captureDuringFetch() throws {
        var gate = SpeechGate()
        let ticket = try #require(gate.mayStart(sessionOpen: true))
        gate.capture(true)
        #expect(!gate.mayPlay(ticket, sessionOpen: true))
        gate.capture(false)
        #expect(!gate.mayPlay(ticket, sessionOpen: true))
    }

    @Test("the session ends while the audio is fetched: it is not played")
    func sessionEndedDuringFetch() throws {
        let gate = SpeechGate()
        let ticket = try #require(gate.mayStart(sessionOpen: true))
        #expect(!gate.mayPlay(ticket, sessionOpen: false))
    }
}
