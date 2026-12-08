import Foundation

/// What the app reads, and when (PLAN § 5, ISC-141, Q7): every 3 s while the app is active with a session open,
/// `/feed` and `/health`, and `/thread?since=` too while the conversation is open. Nothing while in the background
/// or locked.
public enum PollScheduler {
    public static let interval: Duration = .seconds(3)

    public enum Target: Sendable, Equatable, Hashable { case feed, health, thread }

    public struct Context: Sendable, Equatable {
        public var appActive: Bool
        public var sessionOpen: Bool
        public var conversationOpen: Bool

        public init(appActive: Bool, sessionOpen: Bool, conversationOpen: Bool) {
            self.appActive = appActive
            self.sessionOpen = sessionOpen
            self.conversationOpen = conversationOpen
        }
    }

    public static func targets(_ c: Context) -> [Target] {
        guard c.appActive, c.sessionOpen else { return [] }
        return c.conversationOpen ? [.feed, .health, .thread] : [.feed, .health]
    }

    /// Runs `read` for the current targets every `interval` until the task is cancelled. `context` is read before
    /// each round, so a lock or a trip to the background stops the reads on the next round at the latest; the app
    /// also cancels the task on those events.
    public static func run(interval: Duration = PollScheduler.interval,
                           context: @escaping @Sendable () async -> Context,
                           read: @escaping @Sendable ([Target]) async -> Void) async {
        while !Task.isCancelled {
            let targets = targets(await context())
            if !targets.isEmpty { await read(targets) }
            do { try await Task.sleep(for: interval) } catch { return }
        }
    }
}
