import CryptoKit
import Foundation

/// sha256 of a tool name, a newline and the canonical input (door/approvals.ts `actionHash`).
/// Exactly 64 lowercase hexadecimal characters, or it does not exist.
public struct ActionHash: Sendable, Hashable, CustomStringConvertible {
    public let hex: String

    public init?(hex: String) {
        let u = hex.utf8
        guard u.count == 64, u.allSatisfy({ ($0 >= 0x30 && $0 <= 0x39) || ($0 >= 0x61 && $0 <= 0x66) }) else { return nil }
        self.hex = hex
    }

    /// The hash the app computes itself, from the tool and the canonical input text (PLAN § 2.6).
    public static func compute(tool: String, canonicalInput: String) -> ActionHash {
        let digest = SHA256.hash(data: Data((tool + "\n" + canonicalInput).utf8))
        let hex = digest.map { String(format: "%02x", $0) }.joined()
        return ActionHash(hex: hex)!
    }

    public var description: String { hex }
}
