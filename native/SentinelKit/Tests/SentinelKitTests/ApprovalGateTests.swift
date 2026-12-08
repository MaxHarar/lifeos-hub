import Foundation
import Testing
@testable import SentinelKit

@Suite("Surface: the approval gate (ISC-147)")
struct ApprovalGateTests {
    @Test("Approve waits for the end line and 1.5 s of stillness; both, never one")
    func gate() {
        var g = ApprovalGate(appearedAt: 10)
        #expect(!g.buttonsLive(at: 11.4))
        #expect(g.buttonsLive(at: 11.5))
        #expect(!g.canApprove(at: 30))
        #expect(g.gateLine == .readToEnd)
        g.endVisibility(fullyVisible: false)
        #expect(!g.canApprove(at: 30))
        g.moved(at: 30)
        g.endVisibility(fullyVisible: true)
        #expect(g.gateLine == .ready)
        #expect(!g.canApprove(at: 31.4))
        #expect(g.canApprove(at: 31.5))
        #expect(g.liveAt(after: 31) == 31.5)
        #expect(g.liveAt(after: 32) == nil)
    }

    @Test("a move or resize resets both conditions: the still period starts again and the end must be seen again")
    func moves() {
        var g = ApprovalGate(appearedAt: 0)
        g.endVisibility(fullyVisible: true)
        #expect(g.canApprove(at: 2))
        g.moved(at: 5)
        // ISC-147: both conditions reset whenever the card moves.
        #expect(!g.endSeen)
        #expect(g.gateLine == .readToEnd)
        #expect(!g.canApprove(at: 30))
        // The view checks the end again at once; an end still on screen is seen again, then 1.5 s of stillness.
        g.endVisibility(fullyVisible: true)
        #expect(!g.canApprove(at: 6.4))
        #expect(g.canApprove(at: 6.5))
        // Scrolling the end away is not a move: the end stays seen.
        g.endVisibility(fullyVisible: false)
        #expect(g.canApprove(at: 7))
        // A move reported late, with an older time, never shortens the wait.
        g.moved(at: 20)
        g.endVisibility(fullyVisible: true)
        g.moved(at: 19)
        g.endVisibility(fullyVisible: true)
        #expect(!g.canApprove(at: 21.4))
        #expect(g.canApprove(at: 21.5))
    }

    @Test("the countdown ticking is not a move: a card held still arms on time through 10:00 to 9:59")
    func countdownIsNotAMove() {
        var g = ApprovalGate(appearedAt: 100)
        g.endVisibility(fullyVisible: true)
        // The view reports moves from the card's frame only; ticks change text, so nothing is reported.
        let expires = Date(timeIntervalSince1970: 1_000_600)
        var texts: [String] = []
        for tick in 0...2 {
            texts.append(Countdown.text(until: expires, doorNow: Date(timeIntervalSince1970: 1_000_000 + Double(tick))))
        }
        #expect(texts == ["10:00 left", "9:59 left", "9:58 left"])
        #expect(g.canApprove(at: 101.5))
    }

    @Test("VoiceOver focus on the end marker counts as seeing the end")
    func voiceOver() {
        var g = ApprovalGate(appearedAt: 0)
        g.voiceOverReachedEnd()
        #expect(g.canApprove(at: 1.5))
        #expect(ApprovalGate.readToEndWords == "Scroll to the end of the action to approve.")
    }

    @Test("countdown words: m:ss left, Closing at zero, spoken in words, one announcement at one minute")
    func countdown() {
        let expires = Date(timeIntervalSince1970: 1_000_000)
        #expect(Countdown.text(until: expires, doorNow: expires.addingTimeInterval(-596)) == "9:56 left")
        #expect(Countdown.text(until: expires, doorNow: expires) == "Closing")
        #expect(Countdown.text(until: expires, doorNow: expires.addingTimeInterval(30)) == "Closing")
        #expect(Countdown.spoken(until: expires, doorNow: expires.addingTimeInterval(-596)) == "9 minutes 56 seconds left")
        #expect(Countdown.spoken(until: expires, doorNow: expires.addingTimeInterval(-60)) == "1 minute left")
        #expect(Countdown.crossedOneMinute(previous: 61, now: 60))
        #expect(!Countdown.crossedOneMinute(previous: 60, now: 59))
        #expect(Countdown.clock(seconds: 42) == "0:42")
        #expect(Countdown.clock(seconds: 600) == "10:00")
        #expect(Countdown.clock(seconds: -5) == "0:00")
    }
}
