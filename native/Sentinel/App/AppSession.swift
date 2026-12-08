import Foundation
import LocalAuthentication
import Observation
import SentinelKit
import SwiftUI
#if os(macOS)
import AppKit
#endif

/// The session: the lock, the door client, and the door data held in memory while open (PLAN § 4, § 7, § 8).
/// Every piece of door data lives in `surface` and is released when the session ends. Max's unsent words
/// (`draft`) are his own, not door data, and survive a lock in memory only. Nothing here writes a file.
@Observable
final class AppSession {
    let endpoint: URL?
    private(set) var lock: AppLock
    private(set) var surface: SurfaceData?
    var draft = ""
    /// The question the box answers in words, after Reply in Words.
    private(set) var answering: QuestionCardModel?

    // MARK: Voice
    private(set) var voice: GlanceModel.VoiceState = .idle
    private(set) var talk: TalkMachine
    private(set) var listeningSince: Date?
    private(set) var cancelling = false
    private(set) var talkHint: String?

    // MARK: Settings: the only UserDefaults keys besides the device id (ISC-175)
    var tapToTalk: Bool {
        didSet {
            UserDefaults.standard.set(tapToTalk, forKey: Keys.tapToTalk)
            rebuildTalk()
        }
    }
    var speakReplies: Bool { didSet { UserDefaults.standard.set(speakReplies, forKey: Keys.speakReplies) } }
    var hapticsOn: Bool { didSet { UserDefaults.standard.set(hapticsOn, forKey: Keys.haptics) } }

    // MARK: Transient, in memory only
    private(set) var pulse: HapticPulse?
    private(set) var undo: Int?
    private(set) var captured = false
    /// Whether this app is the active one. Only the Mac changes it (`systemSignal`), since a Mac window's scene stays
    /// `.active` behind another app; on iPhone and iPad `scenePhase` alone carries it and this stays true.
    private(set) var appActive = true
    /// Set while the one-time note before Approve in Browser is on screen: the address it will open.
    var browserNote: URL?
    /// A link he tapped in a reply, waiting on its confirmation sheet; nothing opens until he says so (ISC-180).
    var linkToConfirm: URL?
    var statusOpen = false
    /// Deny calls in flight: their buttons wait and Deny shows progress.
    private(set) var deciding: Set<Int> = []
    /// VoiceOver or Switch Control is on: talking is by taps, whatever the setting says.
    private(set) var assistiveTap = false
    /// Reported by the views: whether the conversation is on screen, and whether two panes show.
    var conversationOnScreen = false { didSet { if conversationOnScreen && !oldValue { Task { await refresh(thread: true) } } } }
    var wide = false
    private(set) var lastAnswered: Date?

    private var client: DoorClient?
    private var lifetime: SessionLifetime
    private var pollTask: Task<Void, Never>?
    private var awayTicker: Task<Void, Never>?
    private var turnTask: Task<Void, Never>?
    private var undoTask: Task<Void, Never>?
    private var voiceTask: Task<Void, Never>?
    /// A reply's audio on its way from the hub, kept apart from talk so leaving the screen can always cancel it.
    private var speechTask: Task<Void, Never>?
    /// When a reply may be spoken: on screen, nothing capturing it, nothing left since its audio was asked for.
    private var speech = SpeechGate()
    private var holdTicker: Task<Void, Never>?
    private var hintTask: Task<Void, Never>?
    private var relay: SessionSignalRelay?
    private let recorder = Recorder()
    private let player = SpeechPlayer()
    private var recording = false
    private var browserNoteSeen = false
    private var failures = 0
    private var pulseSeq = 0
    private var secondsLeft: [Int: Int] = [:]
    private var settling: Set<Int> = []
    /// How many times the thread was read for each card that left the feed without this device closing it.
    private var outcomeLooks: [Int: Int] = [:]
    private let origin = ContinuousClock.now

    enum Keys {
        static let tapToTalk = "settings.tapToTalk"
        static let speakReplies = "settings.speakReplies"
        static let haptics = "settings.haptics"
    }

    init(launchArguments: [String]) {
        endpoint = DoorEndpoint.resolve(launchArguments: launchArguments)
        lock = AppLock(hasDoor: endpoint != nil)
        #if os(iOS)
        lifetime = SessionLifetime(platform: .touch)
        #else
        lifetime = SessionLifetime(platform: .mac)
        #endif
        let defaults = UserDefaults.standard
        let tap = defaults.bool(forKey: Keys.tapToTalk)
        tapToTalk = tap
        speakReplies = defaults.bool(forKey: Keys.speakReplies)
        hapticsOn = defaults.object(forKey: Keys.haptics) as? Bool ?? true
        talk = TalkMachine(mode: tap ? .tapToTalk : .hold)
        relay = SessionSignalRelay { [weak self] event in self?.systemSignal(event) }
    }

    // MARK: Lock

    func unlockTapped() {
        if lock.askAgain() { Task { await runCheck() } }
    }

    /// The system's check, then the door. Both take time, and the lifetime machine counts every event in that time
    /// against this unlock: a device lock, a screen sleep, a user switch or a quit while either is in flight means the
    /// unlock no longer counts, and what `openSession` opened is released (security review R2, finding 1).
    private func runCheck() async {
        lifetime.unlockStarted()
        let context = LAContext()
        var error: NSError?
        guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &error) else {
            lifetime.ended()
            lock.checkFailed()
            return
        }
        do {
            _ = try await context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: "Open your Sentinel session")
        } catch {
            lifetime.ended()
            lock.checkFailed()
            return
        }
        let failure = await openSession()
        switch failure {
        case nil:
            guard lifetime.opened(at: now()) else {
                // Locked, asleep, switched, quit or away past the grace while the door answered: start again.
                endSession()
                return
            }
            lock.checkPassed(doorReachable: true)
            guard lock.isOpen else {
                endSession()
                return
            }
            startPolling()
            // He left while it opened: the 60 s rule runs from then, as it would for a session already open.
            if lifetime.awaySince != nil { startAwayTicker() }
        case .addressRefused?, .untrusted?:
            lock.checkPassed(doorReachable: true)
            endSession(failure)
        default:
            lifetime.ended()
            lock.checkPassed(doorReachable: false)
        }
    }

    /// Reaches the door: the address guard's look-up, `/health`, then today's static token from `/session`. The
    /// surface opens at once with placeholders; the first poll round reads the feed first (ISC-143, ISC-210).
    private func openSession() async -> DoorFailure? {
        guard let endpoint else { return .noSession }
        guard await TransportGuard.preflight(endpoint) else { return .addressRefused }
        let client = DoorClient(endpoint: endpoint, device: Self.deviceID(), transport: URLSessionTransport())
        do {
            let health = try await client.health()
            _ = try await client.openSession()
            self.client = client
            surface = SurfaceData(health: health, clock: client.clock)
            lastAnswered = Date()
            failures = 0
            return nil
        } catch {
            return error
        }
    }

    /// Lock Now, a session end of § 7, or a stop by the guard: the token, the feed, the rows, every turn, the
    /// recording, the spoken audio and a link from a reply still waiting on its sheet are released. His draft stays,
    /// in memory.
    func endSession(_ why: DoorFailure? = nil) {
        for task in [pollTask, turnTask, awayTicker, undoTask, voiceTask, speechTask, holdTicker, hintTask] { task?.cancel() }
        pollTask = nil; turnTask = nil; awayTicker = nil; undoTask = nil; voiceTask = nil; speechTask = nil; holdTicker = nil
        hintTask = nil
        if recording { recorder.cancel(); recording = false }
        player.stop()
        AudioSessionIOS.end()
        _ = talk.interrupt()
        voice = .idle
        listeningSince = nil
        cancelling = false
        talkHint = nil
        client?.endSession()
        client = nil
        surface = nil
        answering = nil
        undo = nil
        browserNote = nil
        // A reply's link is door data: kept, it outlived the lock and its sheet came back on the next unlock
        // (security review R3, S11).
        linkToConfirm = nil
        statusOpen = false
        secondsLeft = [:]
        settling = []
        outcomeLooks = [:]
        lifetime.ended()
        lock.sessionEnded(why)
    }

    // MARK: Lifetime

    func scenePhaseChanged(_ phase: ScenePhase) {
        switch phase {
        case .active:
            #if os(macOS)
            // On the Mac a visible window is `.active` even behind another app: the app's own activity decides, and
            // when it is not the active app, regaining active (`systemSignal`) opens the sheet instead.
            appActive = NSApplication.shared.isActive
            guard appActive else { return }
            #endif
            awayTicker?.cancel(); awayTicker = nil
            speech.screen(true)
            lifetimeEvent(.foreground)
            if lock.becameActive() { Task { await runCheck() } }
        case .background:
            leaveScreen()
            #if os(iOS)
            lifetimeEvent(.background)
            #else
            lifetimeEvent(.resignedActive)
            #endif
            startAwayTicker()
        default:
            leaveScreen()
            #if os(macOS)
            lifetimeEvent(.resignedActive)
            startAwayTicker()
            #endif
        }
    }

    /// The app left the screen: a recording in progress is thrown away and nothing is sent; a spoken reply stops, and
    /// a reply's audio still on its way is cancelled whatever `voice` says (security review R2, finding 2).
    private func leaveScreen() {
        speech.screen(false)
        silence()
    }

    /// Stops all sound in or out: talk is thrown away unsent, a spoken reply stops, a reply's audio on its way is
    /// cancelled. Leaving the screen does this, and so does a capture starting while the app stays on screen.
    private func silence() {
        speechTask?.cancel(); speechTask = nil
        if talk.interrupt() == .stopAndDiscard || recording { finishRecording(send: false) }
        if voice == .speaking { stopSpeaking() }
    }

    func lifetimeEvent(_ event: SessionLifetime.Event) {
        if lifetime.handle(event, at: now()) { endSession() }
    }

    /// One of the system's own notifications, from `SessionSignalRelay`. On the Mac, resigning and regaining active
    /// also raise and lower the cover, pause and resume the 60 s clock's ticker, and, when the app comes back with
    /// no session, open the system's sheet as a launch does (PLAN § 7, ISC-161).
    func systemSignal(_ event: SessionLifetime.Event) {
        #if os(macOS)
        switch event {
        case .resignedActive:
            appActive = false
            leaveScreen()
            lifetimeEvent(.resignedActive)
            startAwayTicker()
            return
        case .foreground:
            appActive = true
            speech.screen(true)
            awayTicker?.cancel(); awayTicker = nil
            lifetimeEvent(.foreground)
            if lock.becameActive() { Task { await runCheck() } }
            return
        default:
            break
        }
        #endif
        lifetimeEvent(event)
    }

    func setCaptured(_ value: Bool) {
        captured = value
        speech.capture(value)
        // A capture does not take the app off the screen: when it ends with the app still in front, replies may be
        // spoken again without waiting for the app to leave and come back.
        if value { silence() }
    }

    /// While away, the clock is checked every few seconds so the 60 s rule ends a session that is still running
    /// (the Mac). A suspended iPhone app runs nothing; its first event on return ends the session instead.
    private func startAwayTicker() {
        guard awayTicker == nil, lifetime.open else { return }
        awayTicker = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(5))
                guard let self, !Task.isCancelled else { return }
                self.lifetimeEvent(.tick)
            }
        }
    }

    private func now() -> TimeInterval {
        let d = ContinuousClock.now - origin
        return Double(d.components.seconds) + Double(d.components.attoseconds) / 1e18
    }

    // MARK: What the views read

    var capability: Capability? { surface.map { Capability(health: $0.health) } }

    /// The door's clock for a device time: countdowns and elapsed times run on it (ISC-140).
    func doorNow(_ deviceNow: Date = Date()) -> Date {
        surface?.clock.doorNow(deviceNow: deviceNow) ?? deviceNow
    }

    var liveSnapshot: GlanceModel.LiveSnapshot? {
        guard let t = surface?.turn, t.live.phase != .done, t.live.phase != .failed else { return nil }
        return GlanceModel.LiveSnapshot(t.live, awaitingApproval: t.awaitingApproval, acceptedAt: t.acceptedAt)
    }

    func glance(at deviceNow: Date = Date()) -> GlanceModel? {
        guard let s = surface else { return nil }
        return GlanceModel(health: s.health, feed: s.feed, live: liveSnapshot, doorNow: doorNow(deviceNow))
    }

    /// The status phrase under "Sentinel" (ISC-102); empty when connected and idle. It agrees with the ring.
    var status: String {
        guard let s = surface else { return "" }
        return GlanceModel.status(connection: s.connection, live: liveSnapshot, voice: voice,
                                  approvalsWaiting: s.feed.approvalsWaiting, busy: s.health.busy)
    }

    /// The ring's one state (AUDIT-DESIGN D3). The surface exists only with an open session, so without one the ring
    /// is the locked ring.
    var ring: GlanceModel.Ring {
        guard let s = surface else { return .locked }
        return GlanceModel.ring(locked: false, connection: s.connection, live: liveSnapshot, busy: s.health.busy,
                                approvalsWaiting: s.feed.approvalsWaiting, voice: voice)
    }

    var turnRunning: Bool { liveSnapshot != nil }

    /// The feed is the door's answer from this round: approvals can be decided.
    var feedLive: Bool { surface?.feed.isLive ?? false }

    /// The hub as the Status sheet names it: its host.
    var hubName: String { endpoint?.host() ?? "No hub" }

    /// Today's door has one Approve route: the hub's page, where the passkey approves (ISC-148).
    var approveLabel: String { ApproveRoute.browserLabel }
    var approveReadyWords: String { ApproveRoute.browserReady }
    var approveHint: String { ApproveRoute.browserHint }

    /// Approvals waiting, from the live feed only.
    var approvalsWaiting: [FeedItem] {
        guard let s = surface, s.feed.isLive else { return [] }
        return s.model.entries.compactMap {
            if case .card(let item) = $0, item.kind == .approval, item.approval != nil { return item }
            return nil
        }
    }

    // MARK: Reads

    private func startPolling() {
        pollTask?.cancel()
        pollTask = Task { [weak self] in
            await PollScheduler.run(context: { @MainActor [weak self] in
                guard let self else { return PollScheduler.Context(appActive: false, sessionOpen: false, conversationOpen: false) }
                return PollScheduler.Context(appActive: self.lifetime.awaySince == nil, sessionOpen: self.lock.isOpen,
                                             conversationOpen: self.conversationOnScreen)
            }, read: { @MainActor [weak self] targets in
                await self?.refresh(thread: targets.contains(.thread))
            })
        }
    }

    /// Try Again on the offline card.
    func retry() {
        Task { await refresh(thread: conversationOnScreen) }
    }

    /// One round: the feed first (it is what he looks at), then health, then the thread when it is on screen.
    func refresh(thread: Bool) async {
        guard let client, surface != nil else { return }
        do {
            let questionsOn = capability?.questionsOn ?? false
            let feed = try await client.feed(questionsOn: questionsOn)
            received(feed)
            let health = try await client.health()
            surface?.health = health
            surface?.clock = client.clock
            if thread { try await readThread(client) }
            try await learnOutcomes(client)
            surface?.connection = .online
            surface?.notice = nil
            failures = 0
            lastAnswered = Date()
        } catch {
            readFailed(error)
        }
    }

    private func readFailed(_ error: DoorFailure) {
        if error == .addressRefused || error == .untrusted { endSession(error); return }
        guard surface != nil else { return }
        failures += 1
        surface?.feed.readFailed()
        surface?.connection = failures >= 2 ? .offline : .connecting
        surface?.notice = Notices.connection(error, boxHasText: !draft.isEmpty)
    }

    private func received(_ feed: Feed) {
        guard var s = surface else { return }
        s.feed.received(feed, at: Date())
        let onScreen = wide || s.model.surface == .feed
        let arrived = s.model.received(feed.items, feedOnScreen: onScreen)
        surface = s
        if lifetime.awaySince == nil {
            for item in arrived {
                guard let tool = item.approval?.tool else { continue }
                pulse(.approvalArrived)
                announce(ApprovalNaming.arrival(tool: tool))
            }
        }
        announceOneMinute(feed)
    }

    /// One VoiceOver announcement per approval at one minute left, by its fixed name (DESIGN.md § 9).
    private func announceOneMinute(_ feed: Feed) {
        let at = doorNow()
        var next: [Int: Int] = [:]
        for item in feed.items {
            guard let card = item.approval else { continue }
            let left = Countdown.seconds(until: card.expires, doorNow: at)
            if let before = secondsLeft[item.id], Countdown.crossedOneMinute(previous: before, now: left) {
                announce("\(ApprovalNaming.fixedName(tool: card.tool)): 1 minute left.")
            }
            next[item.id] = left
        }
        secondsLeft = next
    }

    /// New rows since the last one held, or the newest page the first time.
    private func readThread(_ client: DoorClient) async throws(DoorFailure) {
        let read: DoorClient.ThreadRead = surface?.threadLast.map { .since($0) } ?? .tail(SurfaceData.firstRows)
        let page = try await client.thread(read)
        surface?.merge(page)
        noteRecoveredTurn()
    }

    /// Older rows, for "Show Earlier" and for a card whose row is older than what is held.
    func loadEarlier() {
        guard let client, let first = surface?.rows.first?.id else { return }
        Task {
            do throws(DoorFailure) {
                let page = try await client.thread(.before(first, limit: SurfaceData.firstRows))
                surface?.prepend(page)
            } catch {
                readFailed(error)
            }
        }
    }

    /// An approval that left the feed without this device closing it: its thread row says who settled it (R11). The
    /// card can leave the feed a moment before its row is in the thread, so the thread is read again on the next few
    /// refreshes until the row is there (AUDIT-DESIGN D8), and then never again for that card.
    private func learnOutcomes(_ client: DoorClient) async throws(DoorFailure) {
        guard let s = surface else { return }
        let pending = s.model.closed.values.filter {
            $0.closing == .cleared && $0.item.kind == .approval && outcomeLooks[$0.item.id, default: 0] < Self.outcomeReads
        }
        guard !pending.isEmpty else { return }
        let page = try await client.thread(.tail(40))
        for closed in pending {
            outcomeLooks[closed.item.id, default: 0] += 1
            let row = page.rows.last { $0.turn == closed.item.turn && $0.ts >= closed.item.ts && Self.decided($0.status) }
            guard let row, let closing = Self.closing(row) else { continue }
            outcomeLooks[closed.item.id] = Self.outcomeReads
            surface?.model.learned(closed.item.id, closing, note: DeviceName.eventText(row))
            if let tool = closed.item.approval?.tool { announce("\(ApprovalNaming.fixedName(tool: tool)): \(closing.words()).") }
        }
    }

    /// Reads of the thread for one card's outcome: five refreshes, about 15 seconds.
    private static let outcomeReads = 5

    private static func decided(_ status: RowStatus?) -> Bool {
        status == .approved || status == .denied || status == .expired
    }

    private static func closing(_ row: Row) -> AppModel.Closing? {
        switch row.status {
        case .approved?: return .approved(row.ts, on: row.device)
        case .denied?: return .denied(row.ts, on: row.device)
        case .expired?: return .expired(row.ts)
        default: return nil
        }
    }

    // MARK: Moving the surface (his tap only)

    func open(_ item: FeedItem) {
        surface?.model.open(item)
        if case .task(.conversation(let anchor?))? = surface?.model.surface { reveal(row: anchor) }
    }

    func openConversation() { surface?.model.openConversation() }

    func back() {
        surface?.model.back()
        if answering != nil, case .task(.question)? = surface?.model.surface {} else { answering = nil }
    }

    func toggleBoard() { surface?.model.toggleBoard() }

    func revealNew() { surface?.model.reveal() }

    /// The row a card names may be older than the rows held: read back far enough to show it.
    private func reveal(row id: Int) {
        guard let client, let s = surface, let first = s.rows.first?.id, id < first else { return }
        Task {
            if let page = try? await client.thread(.before(first, limit: 500)) { surface?.prepend(page) }
        }
    }

    /// The Open chip under a reply whose focus did not meet the rule: his tap opens it, if it is still there.
    func followChip() {
        guard let chip = surface?.chip else { return }
        surface?.chip = nil
        if surface?.model.follow(chip.focus) == false {
            surface?.sendNotice = "That's no longer open."
        }
    }

    // MARK: Cards

    /// Dismiss: the card leaves at once and Undo is offered for 4 s; the hub is told only when Undo has passed,
    /// as on the web (`UNDO_MS`). A settle the hub does not take brings the card back.
    func dismiss(_ item: FeedItem) {
        guard CardLook.of(item.kind).dismissable else { return }
        if let pending = undo, pending != item.id { commit(pending) }
        surface?.model.close(item.id, .dismissed)
        undo = item.id
        announce("Dismissed. Undo is available for 4 seconds.")
        undoTask?.cancel()
        undoTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(4))
            guard !Task.isCancelled else { return }
            self?.commit(item.id)
        }
    }

    func undoDismiss() {
        guard let id = undo else { return }
        undoTask?.cancel()
        undoTask = nil
        undo = nil
        surface?.model.undoDismiss(id)
    }

    private func commit(_ id: Int) {
        if undo == id { undo = nil }
        guard let client else { return }
        Task {
            do {
                try await client.settle(item: id, action: .dismiss)
                await refresh(thread: false)
            } catch {
                surface?.model.undoDismiss(id)
            }
        }
    }

    /// A card's row has been on screen in the conversation: the card has been seen, as on the web (ISC-94).
    func rowSeen(_ rowID: Int) {
        guard let client, let s = surface, s.feed.isLive else { return }
        let items = s.model.entries.compactMap { entry -> FeedItem? in
            if case .card(let item) = entry, item.rowID == rowID, item.kind != .approval, item.kind != .question { return item }
            return nil
        }
        for item in items where !settling.contains(item.id) {
            settling.insert(item.id)
            Task {
                try? await client.settle(item: item.id, action: .open)
                await refresh(thread: false)
                settling.remove(item.id)
            }
        }
    }

    // MARK: Approvals

    /// Deny needs no check (door.ts:477-491): one tap, after the card's inert time.
    func deny(_ item: FeedItem) {
        guard let card = item.approval, let client, surface?.feed.isLive == true, !deciding.contains(item.id) else { return }
        surface?.decisionNotice[item.id] = nil
        deciding.insert(item.id)
        pulse(.denied)
        Task {
            defer { deciding.remove(item.id) }
            do throws(DoorFailure) {
                try await client.deny(card)
                // Read the clock first: an argument of an optional-chained mutation is evaluated while `surface` is
                // already being modified, so reading it there is an exclusivity violation (it crashed Deny, 2026-12-07).
                let deniedAt = doorNow()
                surface?.model.close(item.id, .denied(deniedAt))
                announce("Denied: \(ApprovalNaming.fixedName(tool: card.tool)).")
                await refresh(thread: conversationOnScreen)
            } catch {
                if error == .addressRefused || error == .untrusted { endSession(error); return }
                surface?.decisionNotice[item.id] = Self.denyFailed(error)
                pulse(.failed)
            }
        }
    }

    static func denyFailed(_ failure: DoorFailure) -> String {
        switch failure {
        case .offline, .unconfirmed: return "Not denied: the hub can't be reached. The card is still waiting."
        case .server(let detail?): return "Not denied: \(detail)"
        default: return "Not denied: the hub didn't take it. The card is still waiting."
        }
    }

    /// Approve on today's door (ISC-148): the hub's page in the browser, where the passkey approves. The first
    /// tap in a run of the app shows the note; the address opens only from the note's own button.
    func approveTapped() -> URL? {
        guard let endpoint, let capability, feedLive else { return nil }
        // This build has no in-app route (PLAN § 17 cuts it), so a door that offers one is approved in the browser too.
        let url: URL
        switch ApproveRoute.decide(capability: capability, endpoint: endpoint) {
        case .browser(let page): url = page
        case .inApp: url = ApproveRoute.hubPage(endpoint)
        }
        guard browserNoteSeen else {
            browserNote = url
            return nil
        }
        return url
    }

    func browserNoteAccepted() -> URL? {
        browserNoteSeen = true
        defer { browserNote = nil }
        return browserNote
    }

    // MARK: Sending

    /// Send is off while the hub is out of reach; what he wrote stays in the box (AUDIT-DESIGN D10).
    var canSend: Bool {
        surface != nil && surface?.connection != .offline && !turnRunning && !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    /// Send what is in the box: a message, or his words for the question Reply in Words addressed.
    func send() {
        let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard surface != nil, !turnRunning, !text.isEmpty else { return }
        if let q = answering {
            guard let message = q.reply(text) else { return }
            start(message, sentText: draft, question: q.id, chosen: nil)
        } else {
            start(OutgoingMessage(text: text), sentText: draft, question: nil, chosen: nil)
        }
        if surface?.model.surface == .feed || surface?.model.surface == nil { surface?.model.openConversation() }
    }

    func replyInWords(_ q: QuestionCardModel) {
        answering = q
    }

    func stopAnswering() {
        answering = nil
    }

    /// A chip on a Your call card: the option's value goes, never its label as his words (A11).
    func choose(_ q: QuestionCardModel, value: String) {
        guard !turnRunning, let message = q.choose(value) else { return }
        start(message, sentText: nil, question: q.id, chosen: q.label(for: value))
    }

    private func start(_ message: OutgoingMessage, sentText: String?, question: Int?, chosen: String?) {
        guard let client else { return }
        surface?.turn = TurnState(clientID: message.clientID, sentAt: now(), text: message.text, question: question, chosen: chosen)
        surface?.sendNotice = nil
        surface?.chip = nil
        turnTask?.cancel()
        turnTask = Task { [weak self] in
            for await update in client.send(message) {
                guard let self, self.surface?.turn?.clientID == message.clientID else { return }
                self.apply(update, sentText: sentText)
            }
            await self?.turnEnded(message.clientID)
        }
    }

    private func apply(_ update: TurnUpdate, sentText: String?) {
        guard var t = surface?.turn else { return }
        t.live.apply(update)
        switch update {
        case .event(.accepted):
            t.acceptedAt = doorNow()
            if let sentText, draft == sentText { draft = "" }
            if let q = t.question {
                surface?.model.close(q, t.chosen.map(AppModel.Closing.chosen) ?? .answered)
                answering = nil
            }
        case .event(.approval):
            t.awaitingApproval = true
            Task { await refresh(thread: false) }
        case .event(.approvalClosed(let id, let outcome)):
            t.awaitingApproval = false
            if let item = surface?.model.item(approvalID: id), let closing = Self.closing(outcome, at: doorNow()) {
                surface?.model.close(item.id, closing)
                if let tool = item.approval?.tool { announce("\(ApprovalNaming.fixedName(tool: tool)): \(closing.words()).") }
                if case .approved = closing { pulse(.approved) }
            }
        case .event(.done(_, _, _, _, let focus)):
            decideFocus(focus, turn: t)
        case .recovered(let row):
            if row.role == .assistant { decideFocus(row.focus, turn: t) }
        case .failed(let f):
            if f == .addressRefused || f == .untrusted { surface?.turn = t; endSession(f); return }
            surface?.sendNotice = Notices.sendFailed(f)
            pulse(.failed)
        default:
            break
        }
        surface?.turn = t
    }

    private static func closing(_ outcome: ApprovalOutcome, at time: Date) -> AppModel.Closing? {
        switch outcome {
        case .approved: return .approved(time)
        case .denied: return .denied(time)
        case .expired: return .expired(time)
        case .other: return nil
        }
    }

    /// A reply's `focus` moves the surface only by the rule (ISC-202); otherwise it becomes an Open chip.
    private func decideFocus(_ focus: Focus?, turn: TurnState) {
        let decision = FocusRule.decide(focus: focus, sentClientID: turn.clientID, acceptedClientID: turn.live.acceptedClientID,
                                        appActive: lifetime.awaySince == nil && !captured, sentAt: turn.sentAt, doneAt: now())
        switch decision {
        case .open(let f):
            if surface?.model.follow(f) == false { surface?.chip = Chip(focus: f, replyRowID: turn.live.replyID) }
        case .chip(let f):
            surface?.chip = Chip(focus: f, replyRowID: turn.live.replyID)
        case .nothing:
            break
        }
    }

    /// The stream ended: the stored rows replace what was streamed, then the live turn is let go.
    private func turnEnded(_ clientID: String) async {
        guard surface?.turn?.clientID == clientID else { return }
        await refresh(thread: true)
        guard let t = surface?.turn, t.clientID == clientID else { return }
        let speakID = t.live.phase == .done ? t.live.replyID : nil
        if t.live.phase == .done || t.live.phase == .failed {
            // Keep the failed words on screen until the next send; a finished turn is now in the rows.
            if t.live.phase == .done || t.live.rowID != nil { surface?.turn = nil }
        }
        turnTask = nil
        if let speakID, speakReplies, capability?.voice == true { speak(rowID: speakID) }
    }

    /// A detached turn followed through the thread: once its reply row is held, the turn is over.
    private func noteRecoveredTurn() {
        guard let t = surface?.turn, t.live.phase == .detached, let turn = t.live.turn else { return }
        if let row = surface?.rows.last(where: { $0.turn == turn && $0.role != .user && $0.status != .approval && !Self.decided($0.status) }) {
            apply(.recovered(row), sentText: nil)
        }
    }

    func stop() {
        guard let client, turnRunning else { return }
        pulse(.stopped)
        Task {
            do throws(DoorFailure) {
                try await client.stop()
            } catch {
                if error == .addressRefused || error == .untrusted { endSession(error); return }
                surface?.sendNotice = "Couldn't stop it: \(Notices.connection(error, boxHasText: false))"
            }
        }
    }

    // MARK: Talk (PLAN § 10, DESIGN.md § 12)

    private func ms() -> Double { now() * 1000 }

    var tapMode: Bool { tapToTalk || assistiveTap }

    /// Called by the surface when VoiceOver or Switch Control turns on or off.
    func useTapMode(_ assistive: Bool) {
        assistiveTap = assistive
        rebuildTalk()
    }

    /// A new mode starts idle: a recording under way is thrown away, nothing is sent.
    private func rebuildTalk() {
        let mode: TalkMachine.Mode = tapMode ? .tapToTalk : .hold
        guard talk.mode != mode else { return }
        holdTicker?.cancel()
        if talk.interrupt() == .stopAndDiscard || recording { finishRecording(send: false) }
        talk = TalkMachine(mode: mode)
    }

    func talkDown() {
        handle(talk.press(at: ms()))
        guard case .pressing = talk.phase else { return }
        holdTicker?.cancel()
        holdTicker = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .milliseconds(40))
                guard let self, !Task.isCancelled, case .pressing = self.talk.phase else { return }
                self.handle(self.talk.tick(at: self.ms()))
            }
        }
    }

    func talkMoved(distance: Double) {
        handle(talk.move(distance: distance, at: ms()))
    }

    func talkUp() {
        holdTicker?.cancel()
        holdTicker = nil
        handle(talk.release(at: ms()))
    }

    /// Tap to Talk's Cancel, and Escape: the recording is thrown away.
    func talkCancel() {
        holdTicker?.cancel()
        if talk.interrupt() == .stopAndDiscard || recording { finishRecording(send: false) }
    }

    private func handle(_ effect: TalkMachine.Effect) {
        switch effect {
        case .none: break
        case .showHint: showHint(TalkMachine.hint)
        case .startRecording: Task { await startRecording() }
        case .stopAndSend: finishRecording(send: true)
        case .stopAndDiscard: finishRecording(send: false)
        case .showCancelHint: cancelling = true
        case .clearCancelHint: cancelling = false
        }
    }

    private func showHint(_ words: String) {
        talkHint = words
        hintTask?.cancel()
        hintTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(3))
            guard !Task.isCancelled else { return }
            self?.talkHint = nil
        }
    }

    private func startRecording() async {
        if voice == .speaking { stopSpeaking() }
        guard await AudioSessionIOS.microphoneAllowed() else {
            _ = talk.interrupt()
            showHint("Sentinel can't hear you: the microphone is off for it in Settings.")
            return
        }
        // The press may have ended while the system asked about the microphone.
        guard case .recording = talk.phase, !recording else { return }
        do {
            try AudioSessionIOS.beginRecording()
            try recorder.start()
        } catch {
            _ = talk.interrupt()
            AudioSessionIOS.end()
            showHint("The microphone couldn't start. Try again.")
            pulse(.failed)
            return
        }
        recording = true
        voice = .listening
        listeningSince = Date()
        pulse(.listening)
    }

    private func finishRecording(send: Bool) {
        let wav: Data? = recording ? recorder.stop() : nil
        recording = false
        AudioSessionIOS.end()
        listeningSince = nil
        cancelling = false
        if voice == .listening { voice = .idle }
        guard send, let wav else { return }
        guard TalkMachine.outcome(pcmBytes: wav.count - WAVEncoder.headerSize) == .stopAndSend else {
            showHint(TalkMachine.tooShort)
            return
        }
        guard let client else { return }
        pulse(.sent)
        voice = .transcribing
        voiceTask = Task {
            do throws(DoorFailure) {
                let text = try await client.transcribe(wav: wav).trimmingCharacters(in: .whitespacesAndNewlines)
                voice = .idle
                guard !text.isEmpty else { showHint(TalkMachine.tooShort); return }
                draft = text
                self.send()
            } catch {
                voice = .idle
                if error == .addressRefused || error == .untrusted { endSession(error); return }
                showHint("Couldn't reach the hub to hear that. Try again.")
                pulse(.failed)
            }
        }
    }

    /// Speak replies: the reply's audio from the hub, played from memory; "Speaking · tap to stop".
    /// Asked once before the audio is fetched and again when it arrives (`SpeechGate`): he may have left, or a
    /// recording of the screen begun, while the hub made it (security review R2, finding 2).
    private func speak(rowID: Int) {
        guard let client, voice == .idle, let ticket = speech.mayStart(sessionOpen: lock.isOpen) else { return }
        speechTask?.cancel()
        speechTask = Task {
            do {
                let audio = try await client.speak(rowID: rowID)
                guard !Task.isCancelled, speech.mayPlay(ticket, sessionOpen: lock.isOpen) else { return }
                try AudioSessionIOS.beginPlayback()
                try player.load(audio)
                guard player.play() else { AudioSessionIOS.end(); return }
                voice = .speaking
                while !Task.isCancelled, player.isPlaying {
                    try? await Task.sleep(for: .milliseconds(250))
                }
                if voice == .speaking { stopSpeaking() }
            } catch {
                if voice == .speaking { stopSpeaking() }
            }
        }
    }

    func stopSpeaking() {
        player.stop()
        AudioSessionIOS.end()
        if voice == .speaking { voice = .idle }
    }

    // MARK: Feedback

    private func pulse(_ moment: HapticMoment) {
        pulseSeq += 1
        pulse = HapticPulse(moment: moment, seq: pulseSeq)
    }

    private func announce(_ words: String) {
        AccessibilityNotification.Announcement(words).post()
    }

    // MARK: Device id

    /// `iphone-`, `ipad-` or `mac-` and four base-36 characters, kept in UserDefaults (not secret, S7).
    static func deviceID() -> String {
        let key = "device.id"
        if let saved = UserDefaults.standard.string(forKey: key), DeviceID.isValid(saved) { return saved }
        #if os(iOS)
        let id = DeviceID.make(UIDevice.current.userInterfaceIdiom == .pad ? .ipad : .iphone)
        #else
        let id = DeviceID.make(.mac)
        #endif
        UserDefaults.standard.set(id, forKey: key)
        return id
    }
}

/// Door data held while the session is open. Nothing here is written anywhere.
struct SurfaceData {
    /// The first thread read, and each "Show Earlier" page.
    static let firstRows = 60

    var health: Health
    var clock: ClockOffset
    var feed: FeedState = .placeholder
    var model = AppModel()
    var rows: [Row] = []
    /// The newest row id seen, decodable or not: the next read asks for what came after it.
    var threadLast: Int?
    var threadLoaded = false
    var connection: GlanceModel.Connection = .online
    var notice: String?
    var turn: TurnState?
    var chip: Chip?
    var sendNotice: String?
    var decisionNotice: [Int: String] = [:]

    init(health: Health, clock: ClockOffset) {
        self.health = health
        self.clock = clock
    }

    mutating func merge(_ page: ThreadPage) {
        threadLoaded = true
        let known = Set(rows.map(\.id))
        rows.append(contentsOf: page.rows.filter { !known.contains($0.id) })
        rows.sort { $0.id < $1.id }
        if let last = page.lastID { threadLast = max(threadLast ?? 0, last) }
    }

    mutating func prepend(_ page: ThreadPage) {
        let known = Set(rows.map(\.id))
        rows.insert(contentsOf: page.rows.filter { !known.contains($0.id) }, at: 0)
        rows.sort { $0.id < $1.id }
        if threadLast == nil, let last = page.lastID { threadLast = last }
    }
}

/// The turn this device started and is following.
struct TurnState {
    var live = LiveTurn()
    let clientID: String
    /// Monotonic seconds at the send: the focus rule's clock (ISC-202).
    let sentAt: TimeInterval
    /// His words as sent, shown in place until the thread returns his row.
    let text: String
    /// The question this turn answers, and the option's label when a chip was chosen.
    let question: Int?
    let chosen: String?
    /// The door's clock when it accepted the message: the elapsed time counts from here.
    var acceptedAt: Date?
    /// A card for this turn is open: "Waiting for your approval".
    var awaitingApproval = false

    init(clientID: String, sentAt: TimeInterval, text: String, question: Int?, chosen: String?) {
        self.clientID = clientID
        self.sentAt = sentAt
        self.text = text
        self.question = question
        self.chosen = chosen
    }
}

/// A reply's offer of a task that did not meet the focus rule: an Open chip under the reply (R12).
struct Chip: Equatable {
    let focus: Focus
    let replyRowID: Int?
}
