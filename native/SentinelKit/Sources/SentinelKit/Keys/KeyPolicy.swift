import Foundation
import LocalAuthentication
import Security

/// The two device keys (PLAN § 6; enrollment itself is cut from this run, the policy is built and tested now).
public enum KeyPurpose: String, Sendable, CaseIterable {
    /// Opens a session. `.userPresence`: Face ID, Touch ID or the passcode.
    case session
    /// Signs one approval. `.biometryCurrentSet`: biometry only, and void if the enrolled faces or fingers change.
    case approve
}

/// The attributes the key factory builds (ISC-181). Pure, so the test reads exactly what production uses.
public enum KeyPolicy {
    /// Never leaves this device, never in a backup, gone if the passcode is removed.
    public static var accessibility: CFString { kSecAttrAccessibleWhenPasscodeSetThisDeviceOnly }

    public static func flags(for purpose: KeyPurpose) -> SecAccessControlCreateFlags {
        switch purpose {
        case .session: return [.privateKeyUsage, .userPresence]
        case .approve: return [.privateKeyUsage, .biometryCurrentSet]
        }
    }

    public static func accessControl(for purpose: KeyPurpose) throws(KeyStoreError) -> SecAccessControl {
        var error: Unmanaged<CFError>?
        guard let control = SecAccessControlCreateWithFlags(nil, accessibility, flags(for: purpose), &error) else {
            error?.release()
            throw .accessControl
        }
        return control
    }

    /// The keychain service the key blobs live under.
    public static let service = "com.maxharar.sentinel.keys"

    /// The query that names one blob: a generic password, never synchronizable, in the data protection keychain
    /// on the Mac (on iOS that keychain is the only one).
    public static func blobQuery(_ purpose: KeyPurpose) -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: purpose.rawValue,
            kSecAttrSynchronizable as String: kCFBooleanFalse as Any,
            kSecUseDataProtectionKeychain as String: kCFBooleanTrue as Any,
        ]
    }

    /// What is added for a new blob: the query, the accessibility, and the blob.
    public static func blobAttributes(_ purpose: KeyPurpose, blob: Data) -> [String: Any] {
        var attributes = blobQuery(purpose)
        attributes[kSecAttrAccessible as String] = accessibility
        attributes[kSecValueData as String] = blob
        return attributes
    }
}

/// One check of the person for one approval (PLAN § 7, ISC-157, ISC-182): a fresh context each time, no reuse of
/// an earlier unlock, biometry only, no passcode fallback button, and a reason built from fixed words only.
public enum ApprovalPresence {
    public static let policy: LAPolicy = .deviceOwnerAuthenticationWithBiometrics

    /// A new context. Never cached: one context checks one approval.
    public static func makeContext() -> LAContext {
        let context = LAContext()
        context.touchIDAuthenticationAllowableReuseDuration = 0
        context.localizedFallbackTitle = ""
        return context
    }

    /// "Approve: Run a command". The tool's fixed name, never text from the door.
    public static func reason(tool: String) -> String {
        "Approve: " + ApprovalNames.action(tool: tool)
    }
}

/// Fixed words for a tool, away from the card (the web's `TOOL_WORDS`, as imperatives).
public enum ApprovalNames {
    public static func action(tool: String) -> String {
        switch tool {
        case "Bash": return "Run a command"
        case "Read": return "Read a file"
        case "Edit", "MultiEdit", "Write", "NotebookEdit": return "Edit a file"
        case "WebSearch": return "Search the web"
        case "WebFetch": return "Read a page"
        default: return "Use a tool"
        }
    }
}
