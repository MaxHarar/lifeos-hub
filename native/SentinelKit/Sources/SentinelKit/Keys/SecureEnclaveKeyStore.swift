import CryptoKit
import Foundation
import LocalAuthentication
import Security

/// Device keys made in the Secure Enclave (PLAN § 6, ISC-181). Only an opaque blob leaves the Enclave; it is kept
/// as a keychain generic password under `KeyPolicy`, and only this device's Enclave can use it.
///
/// Built and policy-tested in this run; enrollment that calls it is cut (§ 17). Its keychain half needs the app's
/// signed keychain access, so it is exercised in the app on a device, not in `swift test`.
public struct SecureEnclaveKeyStore: KeyStore {
    public init() {}

    public static var isAvailable: Bool { SecureEnclave.isAvailable }

    public func create(_ purpose: KeyPurpose) throws(KeyStoreError) -> PublicKeyInfo {
        guard SecureEnclave.isAvailable else { throw .unavailable }
        let control = try KeyPolicy.accessControl(for: purpose)
        let key: SecureEnclave.P256.Signing.PrivateKey
        do { key = try SecureEnclave.P256.Signing.PrivateKey(compactRepresentable: false, accessControl: control) } catch { throw .unavailable }
        try? delete(purpose)
        let status = SecItemAdd(KeyPolicy.blobAttributes(purpose, blob: key.dataRepresentation) as CFDictionary, nil)
        guard status == errSecSuccess else { throw .keychain(status) }
        return PublicKeyInfo(purpose: purpose, x963: key.publicKey.x963Representation)
    }

    public func publicKey(_ purpose: KeyPurpose) throws(KeyStoreError) -> PublicKeyInfo? {
        guard let blob = try readBlob(purpose) else { return nil }
        // Reading the public half needs no check of the person.
        let key: SecureEnclave.P256.Signing.PrivateKey
        do { key = try SecureEnclave.P256.Signing.PrivateKey(dataRepresentation: blob) } catch { throw .unavailable }
        return PublicKeyInfo(purpose: purpose, x963: key.publicKey.x963Representation)
    }

    public func sign(_ message: Data, purpose: KeyPurpose, context: LAContext?) throws(KeyStoreError) -> Data {
        guard let blob = try readBlob(purpose) else { throw .notFound }
        let key: SecureEnclave.P256.Signing.PrivateKey
        do { key = try SecureEnclave.P256.Signing.PrivateKey(dataRepresentation: blob, authenticationContext: context) } catch { throw .unavailable }
        do { return try key.signature(for: message).derRepresentation } catch { throw .notAuthorized }
    }

    public func delete(_ purpose: KeyPurpose) throws(KeyStoreError) {
        let status = SecItemDelete(KeyPolicy.blobQuery(purpose) as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else { throw .keychain(status) }
    }

    private func readBlob(_ purpose: KeyPurpose) throws(KeyStoreError) -> Data? {
        var query = KeyPolicy.blobQuery(purpose)
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        if status == errSecItemNotFound { return nil }
        guard status == errSecSuccess, let data = item as? Data else { throw .keychain(status) }
        return data
    }
}
