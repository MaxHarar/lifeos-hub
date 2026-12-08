import Foundation

/// The glance board (PLAN § 4.5, DESIGN § 11, ISC-145, ISC-205), built only from what the door said: `/health`
/// (`busy`, `queued`, `last_message_at`), this device's live stream (`accepted`, `queued`, `activity`), `/feed`'s
/// `last_finished` and `held`, and the feed's counts. It invents nothing: no progress, no estimate. In Flight and
/// Today wait for the door's glance routes (ISA F7), so the board says only what is true now.
public struct GlanceModel: Sendable, Equatable {
    /// What this device knows of a turn it sent and is still following.
    public struct LiveSnapshot: Sendable, Equatable {
        public var phase: LiveTurn.Phase
        public var tool: String?
        public var ahead: Int
        public var awaitingApproval: Bool
        /// When the door accepted the turn, on the door's clock.
        public var acceptedAt: Date?

        public init(phase: LiveTurn.Phase, tool: String? = nil, ahead: Int = 0, awaitingApproval: Bool = false, acceptedAt: Date? = nil) {
            self.phase = phase
            self.tool = tool
            self.ahead = ahead
            self.awaitingApproval = awaitingApproval
            self.acceptedAt = acceptedAt
        }

        public init(_ turn: LiveTurn, awaitingApproval: Bool, acceptedAt: Date?) {
            self.init(phase: turn.phase, tool: turn.tool, ahead: turn.ahead, awaitingApproval: awaitingApproval, acceptedAt: acceptedAt)
        }

        public var running: Bool { phase != .done && phase != .failed }
    }

    /// The "Now" line.
    public struct Now: Sendable, Equatable {
        /// What the row draws before its words: the working ring while a turn runs, `hand.raised` in the wait colour
        /// while the turn waits for his approval, and nothing when idle or when the hub is out of reach.
        public enum Mark: Sendable, Equatable { case none, working, waiting }

        /// "Running a command", "Thinking", "Waiting for your approval", "Nothing running.", "Working when last
        /// seen, 2:01 AM".
        public let words: String
        public let mark: Mark
        /// "0:42": seconds since the door accepted the turn, on the door's clock.
        public let elapsed: String?
        public let elapsedSeconds: Int?
        /// "started 5:30 PM"
        public let started: String?

        /// A turn is in flight, as the door said on its last live answer: working, or waiting for him.
        public var running: Bool { mark != .none }

        /// The first part of the folded line: the words and the time while a turn is in flight, the words alone
        /// otherwise, and "Nothing running" without the idle line's full stop.
        public var folded: String {
            if running { return [words, elapsed].compactMap { $0 }.joined(separator: " ") }
            return words == GlanceModel.idleWords ? "Nothing running" : words
        }
    }

    public static let idleWords = "Nothing running."
    public static let waitingWords = "Waiting for your approval"

    public let needsCount: Int
    /// "Nothing needs you." when the live feed holds nothing; "Not known while offline. Last seen 5:31 PM." when the
    /// hub is out of reach and nothing is cached, because the app cannot know that nothing needs him; nil while
    /// something needs him or before the first read (AUDIT-DESIGN D7).
    public let quietLine: String?
    /// False while the hub is out of reach and nothing is cached: the one quiet line says what is known, and the board
    /// claims nothing about now.
    public let showsBoard: Bool
    /// "Last finished · 5:31 PM", or "Nothing has finished yet." Nil while the hub is out of reach.
    public let lastFinishedLine: String?
    /// The finished reply's first words, under the line above.
    public let lastFinishedTitle: String?
    public let now: Now
    /// "1 message waiting on the hub"
    public let queueLine: String?
    /// "Sentinel held back 2 cards this hour."
    public let heldLine: String?
    /// Sentinel cards the door held back in the last hour (`/feed` `held`, A11).
    public let held: Int

    public init(health: Health?, feed: FeedState, live: LiveSnapshot?, doorNow: Date,
                timeZone: TimeZone = .current, locale: Locale = .current) {
        let items = feed.items
        needsCount = items.count
        let lastSeen: Date? = if case .stale(_, let since) = feed { since } else { nil }
        switch (feed.isLive, lastSeen, items.isEmpty) {
        case (true, _, true): quietLine = "Nothing needs you."
        case (_, let seen?, true): quietLine = "Not known while offline. Last seen \(ClockText.time(seen, timeZone: timeZone, locale: locale))."
        default: quietLine = nil
        }
        showsBoard = !(lastSeen != nil && items.isEmpty)

        if let f = feed.feed {
            if lastSeen != nil {
                lastFinishedLine = nil
                lastFinishedTitle = nil
            } else if let last = f.lastFinished {
                lastFinishedLine = "Last finished · \(ClockText.time(last.ts, timeZone: timeZone, locale: locale))"
                lastFinishedTitle = last.title.isEmpty ? nil : Self.cutAtWord(last.title)
            } else {
                lastFinishedLine = "Nothing has finished yet."
                lastFinishedTitle = nil
            }
            held = max(0, f.held ?? 0)
            heldLine = held > 0 ? "Sentinel held back \(held) card\(held == 1 ? "" : "s") this hour." : nil
        } else {
            lastFinishedLine = nil
            lastFinishedTitle = nil
            heldLine = nil
            held = 0
        }

        now = Self.nowLine(health: health, live: live, approvalsWaiting: feed.approvalsWaiting, lastSeen: lastSeen,
                           doorNow: doorNow, timeZone: timeZone, locale: locale)

        let queued = health?.queued ?? 0
        queueLine = queued > 0 ? "\(queued) message\(queued == 1 ? "" : "s") waiting on the hub" : nil
    }

    /// The door's excerpt cut at the last space before 80 characters, then "…". The door cuts at 140 wherever that
    /// falls, mid-word ("word20 wo…", AUDIT-DESIGN D17), so a word a cut falls in is dropped; a title with no space
    /// is cut where it is.
    public static func cutAtWord(_ title: String, max: Int = 80) -> String {
        let ends = CharacterSet.whitespacesAndNewlines.union(.punctuationCharacters)
        var text = title.trimmingCharacters(in: .whitespacesAndNewlines)
        let cutByDoor = text.hasSuffix("…")
        if cutByDoor { text.removeLast() }
        if text.count <= max {
            guard cutByDoor else { return text }
            if let space = text.lastIndex(where: \.isWhitespace) { text = String(text[..<space]) }
            return text.trimmingCharacters(in: ends) + "…"
        }
        var head = String(text.prefix(max))
        if !text[text.index(text.startIndex, offsetBy: max)].isWhitespace, let space = head.lastIndex(where: \.isWhitespace) {
            head = String(head[..<space])
        }
        return head.trimmingCharacters(in: ends) + "…"
    }

    /// The Now line (AUDIT-DESIGN D3). A turn that has raised an approval is waiting for him, whether this device
    /// follows its stream or only the feed shows the card: the door raises an approval only while the turn that asked
    /// waits on it. While the hub is out of reach the line says what was true when it last answered, and when, and
    /// draws no ring: nothing on screen claims work is moving now.
    static func nowLine(health: Health?, live: LiveSnapshot?, approvalsWaiting: Int, lastSeen: Date?, doorNow: Date,
                        timeZone: TimeZone, locale: Locale) -> Now {
        if let lastSeen {
            let busy = (live?.running ?? false) || (health?.busy ?? false)
            let at = ClockText.time(lastSeen, timeZone: timeZone, locale: locale)
            return Now(words: "\(busy ? "Working" : "Nothing running") when last seen, \(at)", mark: .none, elapsed: nil,
                       elapsedSeconds: nil, started: nil)
        }
        func since(_ start: Date) -> (String, Int, String) {
            let s = max(0, Int(doorNow.timeIntervalSince(start)))
            return (Countdown.clock(seconds: s), s, "started \(ClockText.time(start, timeZone: timeZone, locale: locale))")
        }
        let waiting = approvalsWaiting > 0 || (live?.awaitingApproval ?? false)
        if let live, live.running {
            let timing = live.acceptedAt.map(since)
            return Now(words: waiting ? waitingWords : words(live), mark: waiting ? .waiting : .working, elapsed: timing?.0,
                       elapsedSeconds: timing?.1, started: timing?.2)
        }
        if let health, health.busy {
            // The running turn is the newest message only when nothing waits behind it.
            let timing = health.queued == 0 ? health.lastMessageAt.map(since) : nil
            return Now(words: waiting ? waitingWords : "Working", mark: waiting ? .waiting : .working, elapsed: timing?.0,
                       elapsedSeconds: timing?.1, started: timing?.2)
        }
        if waiting {
            return Now(words: waitingWords, mark: .waiting, elapsed: nil, elapsedSeconds: nil, started: nil)
        }
        return Now(words: idleWords, mark: .none, elapsed: nil, elapsedSeconds: nil, started: nil)
    }

    /// The fixed activity words (the web's, ISC-102) for a turn this device follows.
    static func words(_ live: LiveSnapshot) -> String {
        if live.awaitingApproval { return waitingWords }
        switch live.phase {
        case .sending: return "Sending"
        case .queued: return live.ahead > 0 ? "Waiting behind \(live.ahead)" : "Up next"
        case .thinking: return "Thinking"
        case .working:
            if let t = live.tool, let w = LiveTurn.toolWords[t] { return w }
            return "Working"
        case .writing: return "Writing"
        case .detached: return "Still working on the hub"
        case .done, .failed: return "Nothing running."
        }
    }

    /// The board folded into one line at the end of the feed (iPhone, while something needs him).
    public var foldedLine: String {
        var parts = [now.folded]
        if let q = queueLine { parts.append(q) }
        if held > 0 { parts.append("\(held) held back") }
        return parts.joined(separator: ", ")
    }

    /// The status phrase under "Sentinel" (DESIGN § 15, ISC-102). Connected and idle: no word.
    public enum Connection: Sendable, Equatable { case connecting, online, offline }
    public enum VoiceState: Sendable, Equatable { case idle, listening, transcribing, speaking }

    /// The phrase agrees with the ring (`ring`): a turn waiting on an approval in the feed says so even when this
    /// device did not send it, and a turn the hub reports busy says "Working" (AUDIT-DESIGN D3).
    public static func status(connection: Connection, live: LiveSnapshot?, voice: VoiceState, approvalsWaiting: Int = 0,
                              busy: Bool = false) -> String {
        switch voice {
        case .listening: return "Listening"
        case .transcribing: return "Transcribing"
        case .speaking: return "Speaking · tap to stop"
        case .idle: break
        }
        switch connection {
        case .connecting: return "Connecting"
        case .offline: return "Offline"
        case .online: break
        }
        if approvalsWaiting > 0 || (live?.running == true && live?.awaitingApproval == true) { return waitingWords }
        guard let live, live.running else { return busy ? "Working" : "" }
        switch live.phase {
        case .working:
            if let t = live.tool, let w = LiveTurn.toolWords[t] { return "Working: \(w)" }
            return "Working"
        case .writing: return "Writing"
        default: return words(live)
        }
    }
}

extension GlanceModel {
    /// The ring at the top left: the hub's state before a single word (DESIGN.md line 23). Still and a blue dot: all
    /// quiet. A travelling arc: work in flight. An amber dot: something waits for him. A broken ring: the hub is out
    /// of reach. The ring alone, without its dot: locked (DESIGN.md M2). Listening is the talk ring.
    public enum Ring: Sendable, Equatable { case locked, offline, waiting, working, listening, quiet }

    /// One answer, in priority order: locked, offline, waiting, working, listening, quiet (AUDIT-DESIGN D3). An
    /// approval in the live feed means the turn that raised it waits on him, whichever device sent it; a turn the hub
    /// reports busy is work in flight even when this device is not following its stream.
    public static func ring(locked: Bool, connection: Connection, live: LiveSnapshot?, busy: Bool, approvalsWaiting: Int,
                            voice: VoiceState) -> Ring {
        if locked { return .locked }
        if connection == .offline { return .offline }
        if approvalsWaiting > 0 || (live?.running == true && live?.awaitingApproval == true) { return .waiting }
        if live?.running == true || busy || voice == .transcribing || voice == .speaking { return .working }
        if voice == .listening { return .listening }
        return .quiet
    }
}
