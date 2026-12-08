import Foundation

/// When a reply may be spoken aloud (security review R2, finding 2). Speak Replies fetches the reply's audio from the
/// hub before it plays, so the gate is asked twice: once before the fetch and once when the audio arrives. Leaving the
/// screen, the app losing active on the Mac, or a recording or mirroring of the screen starting in between voids the
/// ticket, even if he is back by the time the audio arrives: a reply is never spoken to a room he walked away from.
public struct SpeechGate: Sendable, Equatable {
    /// What a fetch carries until its audio arrives.
    public struct Ticket: Sendable, Equatable {
        let leaves: UInt64
    }

    /// The scene is active and, on the Mac, the app is the active app.
    public private(set) var onScreen = true
    /// The screen is recorded, mirrored or sent over AirPlay.
    public private(set) var captured = false
    /// How many times the screen was left or a capture began. A ticket is good only while this has not moved.
    private var leaves: UInt64 = 0

    public init() {}

    /// The scene became active (and the app the active app), or stopped being so.
    public mutating func screen(_ on: Bool) {
        if !on { leaves &+= 1 }
        onScreen = on
    }

    /// A capture of the screen began or ended.
    public mutating func capture(_ on: Bool) {
        if on { leaves &+= 1 }
        captured = on
    }

    /// A ticket to fetch a reply's audio, or nil when nothing may be spoken now.
    public func mayStart(sessionOpen: Bool) -> Ticket? {
        guard sessionOpen, onScreen, !captured else { return nil }
        return Ticket(leaves: leaves)
    }

    /// The audio arrived: it plays only if the session is open, he is on screen with nothing capturing it, and
    /// nothing has left the screen or begun a capture since the ticket was given.
    public func mayPlay(_ ticket: Ticket, sessionOpen: Bool) -> Bool {
        sessionOpen && onScreen && !captured && ticket.leaves == leaves
    }
}
