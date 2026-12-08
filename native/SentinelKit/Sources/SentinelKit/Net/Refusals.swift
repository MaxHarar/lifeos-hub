import Foundation

/// Why a read or a send did not go through, as the person needs to hear it (the web's `Failure`, app/logic.ts,
/// plus the native app's own: the address guard, the certificate check, the queue and the decoder).
public enum DoorFailure: Error, Sendable, Equatable {
    /// No answer: the hub is out of reach.
    case offline
    /// The connection dropped before the door confirmed the message. Sending again cannot double it (ISC-100).
    case unconfirmed
    /// 403 or 421: the door refused this device.
    case refused
    /// 503 `identity_unavailable`: try again in a moment (ISC-101).
    case identity
    /// 429 `queue_full`: three messages already wait (ISC-96).
    case queueFull
    /// Any other refusal. Carries the door's own sentence when it sent one; shown with `Text(verbatim:)` only.
    case server(String?)
    /// The door answered with something this build cannot read, or too much of it.
    case unreadable
    /// The address guard judged the address the answer came from and refused it (PLAN § 5, ISC-185).
    case addressRefused
    /// The hub's certificate failed the system's check. Never retried any other way (ISC-186).
    case untrusted
    /// A change was asked for with no session open. The app locks; it never sends without one.
    case noSession
}

/// Turns what the transport and the door said into a `DoorFailure`, by the web's rules.
public enum Refusals {
    /// The web's `failureOf`, plus the queue: 503 `identity_unavailable` is "try again", never "refused".
    public static func failure(for refusal: DoorRefusal) -> DoorFailure {
        let status = refusal.status
        if status == 503 && refusal.code == "identity_unavailable" { return .identity }
        if status == 403 || status == 421 { return .refused }
        if status == 429 && refusal.code == "queue_full" { return .queueFull }
        return .server(refusal.message)
    }

    /// A transport error. `mayHaveArrived` is true for a send whose request could have reached the door:
    /// then only an error that proves nothing was delivered may say "not sent".
    public static func failure(for error: TransportError, mayHaveArrived: Bool) -> DoorFailure {
        switch error {
        case .url(let code):
            if trustCodes.contains(code) { return .untrusted }
            if neverConnected.contains(code) { return .offline }
            return mayHaveArrived ? .unconfirmed : .offline
        case .tooLarge, .notHTTP:
            return .unreadable
        case .cancelled:
            return mayHaveArrived ? .unconfirmed : .offline
        }
    }

    /// Errors from the system's certificate and TLS checks. Each fails closed.
    static let trustCodes: Set<URLError.Code> = [
        .serverCertificateUntrusted, .serverCertificateHasBadDate, .serverCertificateNotYetValid,
        .serverCertificateHasUnknownRoot, .clientCertificateRejected, .clientCertificateRequired,
        .secureConnectionFailed, .appTransportSecurityRequiresSecureConnection,
    ]

    /// Errors that prove the request never reached the door.
    static let neverConnected: Set<URLError.Code> = [
        .cannotFindHost, .cannotConnectToHost, .dnsLookupFailed, .notConnectedToInternet,
        .internationalRoamingOff, .dataNotAllowed, .callIsActive, .badURL, .unsupportedURL,
    ]
}

/// What the app says (the web's words, app/logic.ts, ISC-96 and ISC-101), and the native app's own.
public enum Notices {
    public static let reconnecting = "Reconnecting…"

    /// The poll lost the hub. It never says a message will go later: nothing is sent without his tap.
    public static func offline(boxHasText: Bool) -> String {
        boxHasText ? "Can't reach the hub. Your message is still in the box, not sent." : reconnecting
    }

    /// A send that did not go through. The words are always still in the box.
    public static func sendFailed(_ failure: DoorFailure) -> String {
        switch failure {
        case .offline: return "Not sent: the hub can't be reached. Your message is still in the box."
        case .unconfirmed: return "The connection dropped before the hub confirmed your message. It's still in the box; sending it again won't double it."
        case .refused: return "The hub refused this device. Open the app from a device signed in to your Tailscale account."
        case .identity: return "The hub couldn't confirm it's you just now. Try again in a moment."
        case .queueFull: return "The hub already has 3 messages waiting. Send this when one finishes."
        case .server(let detail?): return "Not sent: \(detail)"
        case .server(nil): return "Not sent: the hub didn't accept it. Your message is still in the box."
        case .unreadable: return "Not sent: the hub's answer couldn't be read. Your message is still in the box."
        case .addressRefused: return addressRefused
        case .untrusted: return untrusted
        case .noSession: return "Unlock Sentinel to send. Your message is still in the box."
        }
    }

    /// The background read of the hub failed. Same rule: nothing here promises a later send.
    public static func connection(_ failure: DoorFailure, boxHasText: Bool) -> String {
        switch failure {
        case .offline, .unconfirmed: return offline(boxHasText: boxHasText)
        case .server(let detail?): return "The hub had a problem: \(detail)"
        case .server(nil), .unreadable: return "The hub had a problem. Trying again."
        default: return sendFailed(failure)
        }
    }

    public static let addressRefused = "Sentinel stopped: the hub answered from an address outside your Tailscale network, so nothing was shown or sent."
    public static let untrusted = "Sentinel stopped: the hub's certificate didn't pass the system's check, so nothing was shown or sent."
}
