import Foundation

/// Whether Approve may arm for a card (PLAN § 2.6, ISC-183, ISC-207). Deny never needs a seal.
public enum ApprovalSeal {
    public enum Refusal: Sendable, Equatable {
        /// Today's door sends no `input` (A2 not deployed), or it was over 6,000 characters.
        case noInput
        /// sha256(tool + "\n" + input) is not the card's hash.
        case hashMismatch
        /// The input does not read as JSON within the limits, or repeats a key.
        case unreadable
        /// The input reads, but is not in canonical form byte for byte.
        case notCanonical
        /// A tool's input is always an object.
        case notObject
        /// Keys the card does not show.
        case leavesOut([String])
    }

    public enum Verdict: Sendable, Equatable {
        case sealed(ActionHash)
        case refused(Refusal)
    }

    public static func check(_ card: ApprovalCard) -> Verdict {
        guard let input = card.input else { return .refused(.noInput) }
        guard ActionHash.compute(tool: card.tool, canonicalInput: input) == card.hash else { return .refused(.hashMismatch) }
        let value: JSONValue
        switch Canonical.verify(input) {
        case .success(let v): value = v
        case .failure(.unreadable): return .refused(.unreadable)
        case .failure(.notCanonical): return .refused(.notCanonical)
        }
        guard case .object(let object) = value else { return .refused(.notObject) }
        switch ApprovalCoverage.check(tool: card.tool, input: object, detail: card.detail) {
        case .covered: return .sealed(card.hash)
        case .leavesOut(let keys): return .refused(.leavesOut(keys))
        }
    }

    /// The words a card shows when it cannot be approved here. Fixed sentences only.
    public static func words(_ refusal: Refusal) -> String {
        switch refusal {
        case .noInput: return "This hub doesn't send the exact action yet, so it can't be approved here."
        case .leavesOut: return "This card leaves out part of the action, so it can't be approved here."
        case .hashMismatch, .unreadable, .notCanonical, .notObject:
            return "This card doesn't match the action it would run, so it can't be approved here."
        }
    }
}
