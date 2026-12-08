import Foundation
import Testing
@testable import SentinelKit

@Suite("Surface: the glance board (ISC-145, ISC-205)")
struct GlanceModelTests {
    static func health(busy: Bool = false, queued: Int = 0, last: Date? = nil) -> Health {
        Health(status: "ok", commit: "dev", threadID: "t", lastMessageAt: last, memoryAgeS: nil, voice: true, busy: busy, queued: queued)
    }

    static func glance(health: Health?, feed: FeedState, live: GlanceModel.LiveSnapshot? = nil, now: Date = Cards.t0) -> GlanceModel {
        GlanceModel(health: health, feed: feed, live: live, doorNow: now, timeZone: Cards.eastern, locale: Cards.us)
    }

    @Test("idle and empty: nothing invented, only what is true")
    func idle() {
        let g = Self.glance(health: Self.health(), feed: .live(Cards.feed([]), at: Cards.t0))
        #expect(g.quietLine == "Nothing needs you.")
        #expect(g.lastFinishedLine == "Nothing has finished yet.")
        #expect(g.now.words == "Nothing running.")
        #expect(!g.now.running)
        #expect(g.now.elapsed == nil && g.now.started == nil)
        #expect(g.queueLine == nil && g.heldLine == nil)
        #expect(g.foldedLine == "Nothing running")
    }

    @Test("before the first read there is no quiet line and no last finished line")
    func placeholder() {
        let g = Self.glance(health: nil, feed: .placeholder)
        #expect(g.quietLine == nil && g.lastFinishedLine == nil)
        #expect(g.needsCount == 0)
    }

    @Test("last finished: a clock time and the reply's first words")
    func lastFinished() {
        let last = try! LastFinished(json: JSON.parse(Data(#"{"row_id":9,"ts":"2025-12-06T22:31:00.000Z","title":"Rewrote the brief"}"#.utf8)))
        let g = Self.glance(health: Self.health(), feed: .live(Cards.feed([], last: last), at: Cards.t0))
        #expect(g.lastFinishedLine == "Last finished · 5:31\u{00A0}PM")
        #expect(g.lastFinishedTitle == "Rewrote the brief")
    }

    @Test("a running turn: the tool's fixed words and the time since the door accepted it, on the door's clock")
    func running() {
        let accepted = Cards.t0
        let live = GlanceModel.LiveSnapshot(phase: .working, tool: "Bash", acceptedAt: accepted)
        let g = Self.glance(health: Self.health(busy: true), feed: .live(Cards.feed([Cards.card(.reply, id: 1)]), at: Cards.t0),
                            live: live, now: accepted.addingTimeInterval(42))
        #expect(g.now.words == "Running a command")
        #expect(g.now.elapsed == "0:42")
        #expect(g.now.started == "started 5:31\u{00A0}PM")
        #expect(g.quietLine == nil)
        #expect(g.foldedLine == "Running a command 0:42")
        // Each activity event changes the words at once: the board is rebuilt from the turn, nothing is cached.
        let reading = GlanceModel.LiveSnapshot(phase: .working, tool: "Read", acceptedAt: accepted)
        #expect(Self.glance(health: nil, feed: .placeholder, live: reading).now.words == "Reading a file")
        let unknownTool = GlanceModel.LiveSnapshot(phase: .working, tool: "mcp__x__y", acceptedAt: accepted)
        #expect(Self.glance(health: nil, feed: .placeholder, live: unknownTool).now.words == "Working")
        let waiting = GlanceModel.LiveSnapshot(phase: .working, tool: "Bash", awaitingApproval: true, acceptedAt: accepted)
        #expect(Self.glance(health: nil, feed: .placeholder, live: waiting).now.words == "Waiting for your approval")
        let queued = GlanceModel.LiveSnapshot(phase: .queued, ahead: 1)
        #expect(Self.glance(health: nil, feed: .placeholder, live: queued).now.words == "Waiting behind 1")
        #expect(Self.glance(health: nil, feed: .placeholder, live: queued).now.elapsed == nil)
    }

    @Test("busy with a turn from elsewhere: a time only when the running turn is surely the newest message")
    func busyElsewhere() {
        let last = Cards.t0
        let alone = Self.glance(health: Self.health(busy: true, queued: 0, last: last), feed: .placeholder, now: last.addingTimeInterval(75))
        #expect(alone.now.words == "Working")
        #expect(alone.now.elapsed == "1:15")
        let behind = Self.glance(health: Self.health(busy: true, queued: 2, last: last), feed: .placeholder, now: last.addingTimeInterval(75))
        #expect(behind.now.elapsed == nil)
        #expect(behind.queueLine == "2 messages waiting on the hub")
    }

    @Test("held cards: one line, singular and plural, only when the door held some back")
    func held() {
        let two = Self.glance(health: Self.health(), feed: .live(Cards.feed([Cards.card(.reply, id: 1)], held: 2), at: Cards.t0))
        #expect(two.heldLine == "Sentinel held back 2 cards this hour.")
        #expect(two.foldedLine == "Nothing running, 2 held back")
        let one = Self.glance(health: Self.health(), feed: .live(Cards.feed([], held: 1), at: Cards.t0))
        #expect(one.heldLine == "Sentinel held back 1 card this hour.")
        let none = Self.glance(health: Self.health(), feed: .live(Cards.feed([], held: 0), at: Cards.t0))
        #expect(none.heldLine == nil)
    }

    @Test("the status phrase: voice first, then the connection, then the turn; idle says nothing")
    func status() {
        let working = GlanceModel.LiveSnapshot(phase: .working, tool: "Bash")
        #expect(GlanceModel.status(connection: .online, live: working, voice: .idle) == "Working: Running a command")
        #expect(GlanceModel.status(connection: .online, live: nil, voice: .idle) == "")
        #expect(GlanceModel.status(connection: .offline, live: working, voice: .idle) == "Offline")
        #expect(GlanceModel.status(connection: .connecting, live: nil, voice: .idle) == "Connecting")
        #expect(GlanceModel.status(connection: .online, live: working, voice: .listening) == "Listening")
        #expect(GlanceModel.status(connection: .online, live: nil, voice: .speaking) == "Speaking · tap to stop")
        #expect(GlanceModel.status(connection: .online, live: GlanceModel.LiveSnapshot(phase: .thinking), voice: .idle) == "Thinking")
        #expect(GlanceModel.status(connection: .online, live: GlanceModel.LiveSnapshot(phase: .done), voice: .idle) == "")
        // A turn from another device: the hub's busy flag and an approval in the feed speak for it (AUDIT-DESIGN D3).
        #expect(GlanceModel.status(connection: .online, live: nil, voice: .idle, busy: true) == "Working")
        #expect(GlanceModel.status(connection: .online, live: nil, voice: .idle, approvalsWaiting: 1, busy: true) == "Waiting for your approval")
        #expect(GlanceModel.status(connection: .offline, live: nil, voice: .idle, approvalsWaiting: 1, busy: true) == "Offline")
    }

    @Test("the ring: one answer in priority order, locked, offline, waiting, working, listening, quiet (AUDIT-DESIGN D3)")
    func ring() {
        let working = GlanceModel.LiveSnapshot(phase: .working, tool: "Bash")
        let waiting = GlanceModel.LiveSnapshot(phase: .working, tool: "Bash", awaitingApproval: true)
        func ring(locked: Bool = false, _ connection: GlanceModel.Connection = .online, live: GlanceModel.LiveSnapshot? = nil,
                  busy: Bool = false, approvals: Int = 0, voice: GlanceModel.VoiceState = .idle) -> GlanceModel.Ring {
            GlanceModel.ring(locked: locked, connection: connection, live: live, busy: busy, approvalsWaiting: approvals, voice: voice)
        }
        #expect(ring() == .quiet)
        #expect(ring(locked: true, .offline, live: waiting, busy: true, approvals: 2, voice: .listening) == .locked)
        #expect(ring(.offline, live: waiting, busy: true, approvals: 2) == .offline)
        // The audit's capture: an approval waits, the turn was sent from elsewhere; the ring was the quiet ring.
        #expect(ring(busy: true, approvals: 1) == .waiting)
        #expect(ring(live: waiting) == .waiting)
        #expect(ring(live: working, approvals: 1, voice: .listening) == .waiting)
        #expect(ring(live: working) == .working)
        #expect(ring(busy: true) == .working)
        #expect(ring(busy: true, voice: .listening) == .working)
        #expect(ring(voice: .speaking) == .working)
        #expect(ring(voice: .transcribing) == .working)
        #expect(ring(voice: .listening) == .listening)
        #expect(ring(.connecting) == .quiet)
        // A finished turn that once waited is not waiting.
        #expect(ring(live: GlanceModel.LiveSnapshot(phase: .done, awaitingApproval: true)) == .quiet)
    }

    @Test("a turn waiting on an approval: the hand and its words, with the turn's time, whoever sent it (AUDIT-DESIGN D3)")
    func waitingNow() {
        let last = Cards.t0
        let feed = FeedState.live(Cards.feed([Cards.approval(id: 4)]), at: last)
        let elsewhere = Self.glance(health: Self.health(busy: true, last: last), feed: feed, now: last.addingTimeInterval(392))
        #expect(elsewhere.now.words == "Waiting for your approval")
        #expect(elsewhere.now.mark == .waiting)
        #expect(elsewhere.now.elapsed == "6:32")
        #expect(elsewhere.foldedLine == "Waiting for your approval 6:32")
        let mine = Self.glance(health: Self.health(busy: true), feed: feed,
                               live: GlanceModel.LiveSnapshot(phase: .working, tool: "Bash", acceptedAt: last), now: last.addingTimeInterval(3))
        #expect(mine.now.words == "Waiting for your approval")
        #expect(mine.now.mark == .waiting)
        #expect(mine.now.elapsed == "0:03")
        // A working turn with no approval keeps the working ring.
        let plain = Self.glance(health: Self.health(busy: true), feed: .live(Cards.feed([]), at: last),
                                live: GlanceModel.LiveSnapshot(phase: .working, tool: "Bash", acceptedAt: last))
        #expect(plain.now.mark == .working)
    }

    @Test("out of reach: the Now line says what was true when the hub last answered, and when, and draws no ring")
    func lastSeen() {
        let since = Cards.t0
        let stale = FeedState.stale(Cards.feed([Cards.card(.reply, id: 1)]), since: since)
        let busy = Self.glance(health: Self.health(busy: true, last: since), feed: stale, now: since.addingTimeInterval(600))
        #expect(busy.now.words == "Working when last seen, 5:31\u{00A0}PM")
        #expect(busy.now.mark == .none)
        #expect(!busy.now.running)
        #expect(busy.now.elapsed == nil && busy.now.started == nil)
        #expect(busy.foldedLine.hasPrefix("Working when last seen, 5:31\u{00A0}PM"))
        let idle = Self.glance(health: Self.health(), feed: stale)
        #expect(idle.now.words == "Nothing running when last seen, 5:31\u{00A0}PM")
    }

    @Test("the last finished title is cut at a word, never mid-word (AUDIT-DESIGN D17)")
    func cutAtWord() {
        let words = (1...30).map { "word\($0)" }.joined(separator: " ")
        let door = String(words.prefix(139)) + "…"
        let cut = GlanceModel.cutAtWord(door)
        #expect(cut.count <= 81 && cut.hasSuffix("…"))
        // What is kept is the start of the reply and ends where a word ends.
        let kept = String(cut.dropLast())
        #expect(words.hasPrefix(kept))
        #expect(words[words.index(words.startIndex, offsetBy: kept.count)] == " ")
        #expect(GlanceModel.cutAtWord("Rewrote the brief") == "Rewrote the brief")
        #expect(GlanceModel.cutAtWord(String(repeating: "x", count: 100)) == String(repeating: "x", count: 80) + "…")
        #expect(GlanceModel.cutAtWord("Short, cut by the door…").hasSuffix("cut by the…"))
    }

    @Test("offline, nothing is claimed that the app cannot know, and nothing is said twice (AUDIT-DESIGN D7)")
    func offlineQuiet() {
        let since = Cards.t0
        // Nothing cached: one line, no board, no "Nothing needs you." and no last finished.
        let last = try! LastFinished(json: JSON.parse(Data(#"{"row_id":9,"ts":"2025-12-06T22:31:00.000Z","title":"Rewrote the brief"}"#.utf8)))
        let empty = Self.glance(health: Self.health(), feed: .stale(Cards.feed([], last: last), since: since))
        #expect(empty.quietLine == "Not known while offline. Last seen 5:31\u{00A0}PM.")
        #expect(!empty.showsBoard)
        #expect(empty.lastFinishedLine == nil && empty.lastFinishedTitle == nil)
        // A cached approval is not drawn offline, so it counts as nothing cached.
        let onlyApproval = Self.glance(health: Self.health(), feed: .stale(Cards.feed([Cards.approval(id: 2)]), since: since))
        #expect(onlyApproval.quietLine == "Not known while offline. Last seen 5:31\u{00A0}PM." && !onlyApproval.showsBoard)
        // Cards cached: they stay, under the stale line, with the board's last-seen line; no quiet line.
        let cached = Self.glance(health: Self.health(), feed: .stale(Cards.feed([Cards.card(.reply, id: 1)]), since: since))
        #expect(cached.quietLine == nil && cached.showsBoard)
        // Live: the board is shown; "Nothing needs you." only when the live feed is empty.
        let live = Self.glance(health: Self.health(), feed: .live(Cards.feed([]), at: since))
        #expect(live.quietLine == "Nothing needs you." && live.showsBoard)
        #expect(Self.glance(health: nil, feed: .placeholder).showsBoard)
    }
}
