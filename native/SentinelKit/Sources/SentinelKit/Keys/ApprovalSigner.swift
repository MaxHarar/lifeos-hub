import Foundation
import LocalAuthentication

/// Signs one approval with the approval key (A5's message; the door's side of A5 is cut from this run).
///
/// The message is five lines joined by a newline with none after the last: `sentinel-approve-v1`, the door name,
/// the card's approval id, its hash, and the door's challenge. It signs only a sealed card, and only the hash the
/// seal checked.
public struct ApprovalSigner: Sendable {
    public enum Failure: Error, Sendable, Equatable {
        case notSealed(ApprovalSeal.Refusal)
        case badChallenge
        case badDoorName
        case key(KeyStoreError)
    }

    public static let version = "sentinel-approve-v1"

    let store: any KeyStore
    let doorName: String

    public init(store: any KeyStore, doorName: String) {
        self.store = store
        self.doorName = doorName
    }

    /// The exact bytes signed.
    public static func message(doorName: String, card: ApprovalCard, challenge: String) -> Data {
        Data([version, doorName, String(card.id), card.hash.hex, challenge].joined(separator: "\n").utf8)
    }

    /// A challenge is the door's random bytes in base64url: 16 to 128 characters of A to Z, a to z, 0 to 9, - and _.
    public static func isChallenge(_ s: String) -> Bool {
        let u = s.unicodeScalars
        return (16...128).contains(u.count) && u.allSatisfy {
            ("A"..."Z").contains($0) || ("a"..."z").contains($0) || ("0"..."9").contains($0) || $0 == "-" || $0 == "_"
        }
    }

    /// A door name is `host:port` in lowercase ASCII, as `DoorEndpoint.doorName` gives it.
    static func isDoorName(_ s: String) -> Bool {
        let u = s.unicodeScalars
        return (3...260).contains(u.count) && u.allSatisfy {
            ("a"..."z").contains($0) || ("0"..."9").contains($0) || $0 == "." || $0 == "-" || $0 == ":"
        }
    }

    public func sign(_ card: ApprovalCard, challenge: String, context: LAContext?) throws(Failure) -> Data {
        guard Self.isDoorName(doorName) else { throw .badDoorName }
        guard Self.isChallenge(challenge) else { throw .badChallenge }
        if case .refused(let why) = ApprovalSeal.check(card) { throw .notSealed(why) }
        do {
            return try store.sign(Self.message(doorName: doorName, card: card, challenge: challenge), purpose: .approve, context: context)
        } catch {
            throw .key(error)
        }
    }
}
