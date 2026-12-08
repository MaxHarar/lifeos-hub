import Foundation
import LocalAuthentication

public enum KeyStoreError: Error, Sendable, Equatable {
    case unavailable
    case accessControl
    case notFound
    case keychain(OSStatus)
    /// The person did not pass the check, or no check could be shown.
    case notAuthorized
    case signing
}

/// A device key's public half: the 65-byte X9.63 point, as the door stores it (PLAN § 6).
public struct PublicKeyInfo: Sendable, Equatable {
    public let purpose: KeyPurpose
    public let x963: Data

    public init(purpose: KeyPurpose, x963: Data) {
        self.purpose = purpose
        self.x963 = x963
    }
}

/// Where the device keys live. The library holds this protocol and the Secure Enclave store only; the software
/// store used by tests is compiled into the test target alone, so no build of the app can hold a software key
/// (PLAN § 3, ATTACK X12, ISC-214).
public protocol KeyStore: Sendable {
    func create(_ purpose: KeyPurpose) throws(KeyStoreError) -> PublicKeyInfo
    func publicKey(_ purpose: KeyPurpose) throws(KeyStoreError) -> PublicKeyInfo?
    /// A DER ECDSA P-256 SHA-256 signature. `context` carries the one check that authorizes it.
    func sign(_ message: Data, purpose: KeyPurpose, context: LAContext?) throws(KeyStoreError) -> Data
    func delete(_ purpose: KeyPurpose) throws(KeyStoreError)
}
