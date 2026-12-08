import CryptoKit
import Foundation
import LocalAuthentication
import Testing
@testable import SentinelKit

/// Canonical text and the action hash (PLAN § 2.6, SECURITY.md S9, ISC-183).
@Suite("Keys: canonical text and the action hash")
struct CanonicalTests {
    @Test("numbers print as JavaScript prints them", arguments: [
        (0.0, "0"), (-0.0, "0"), (1.0, "1"), (-1.0, "-1"), (0.1, "0.1"), (100.0, "100"), (4.35, "4.35"),
        (0.30000000000000004, "0.30000000000000004"), (1e16, "10000000000000000"), (1e21, "1e+21"), (1e-7, "1e-7"),
        (1.5e-7, "1.5e-7"), (0.000001, "0.000001"), (1.2345678901234568e20, "123456789012345680000"), (5e-324, "5e-324"),
        (1.7976931348623157e308, "1.7976931348623157e+308"), (9007199254740992.0, "9007199254740992"), (-2147483648.0, "-2147483648"),
    ])
    func numbers(value: Double, text: String) {
        #expect(Canonical.number(value) == text)
    }

    @Test("keys sort by UTF-16 code units, as the door sorts them, not by scalar")
    func keyOrder() throws {
        // U+1F600 is D83D DE00 in UTF-16, which sorts before U+FFFF; by scalar it would sort after.
        let value = try JSON.parse(#"{"\uffff":1,"😀":2,"b":3,"A":4,"":5}"#)
        #expect(Canonical.text(value) == #"{"":5,"A":4,"b":3,"😀":2,"\#u{FFFF}":1}"#)
        #expect(Canonical.utf16Less("😀", "\u{FFFF}"))
        #expect(!Canonical.utf16Less("\u{FFFF}", "😀"))
    }

    @Test("verify accepts only the exact canonical bytes", arguments: [
        (#"{"b":1,"a":2}"#, false), (#"{"a": 1}"#, false), (#"{"a":1.0}"#, false), (#"{"a":"\u0041"}"#, false),
        (#"{"a":1e21}"#, false), (#"{"a":"\/"}"#, false), (" {}", false), (#"{"a":1}"#, true), (#"{"a":[1,"x",null,true,{}]}"#, true),
        (#"{"a":"\u001f\n\""}"#, true),
    ])
    func verify(text: String, canonical: Bool) {
        switch Canonical.verify(text) {
        case .success: #expect(canonical, "accepted \(text)")
        case .failure(let f): #expect(!canonical, "refused \(text): \(f)")
        }
    }

    @Test("a repeated key or broken JSON is unreadable, never canonical")
    func unreadable() {
        if case .failure(.unreadable) = Canonical.verify(#"{"a":1,"a":1}"#) {} else { Issue.record("a repeated key was not unreadable") }
        if case .failure(.unreadable) = Canonical.verify("{") {} else { Issue.record("broken JSON was not unreadable") }
    }

    @Test("no Unicode normalization: precomposed and combining forms stay distinct, byte for byte")
    func noNormalization() throws {
        let composed = "{\"a\":\"\u{E9}\"}", combining = "{\"a\":\"e\u{301}\"}"
        for text in [composed, combining] {
            guard case .success(let v) = Canonical.verify(text) else { Issue.record("refused \(text)"); continue }
            #expect(Canonical.text(v).utf8.elementsEqual(text.utf8))
        }
        #expect(ActionHash.compute(tool: "Bash", canonicalInput: composed) != ActionHash.compute(tool: "Bash", canonicalInput: combining))
    }

    @Test("the hash is sha256 of the tool, a newline and the canonical input, as 64 lowercase hex digits")
    func hash() {
        let input = #"{"command":"touch /tmp/dev-approved"}"#
        let expected = SHA256.hash(data: Data(("Bash\n" + input).utf8)).map { String(format: "%02x", $0) }.joined()
        #expect(ActionHash.compute(tool: "Bash", canonicalInput: input).hex == expected)
        #expect(ActionHash(hex: expected) != nil)
        #expect(ActionHash(hex: expected.uppercased()) == nil)
        #expect(ActionHash(hex: String(expected.dropLast())) == nil)
        #expect(ActionHash(hex: expected + "0") == nil)
    }
}

/// Whether Approve may arm (PLAN § 2.6, ISC-207, ATTACK X3, SECURITY.md S9).
@Suite("Keys: the approval seal and its coverage check")
struct SealTests {
    static let expires = Date(timeIntervalSince1970: 1_800_000_000)

    static func card(tool: String = "Bash", detail: String, input: String?, hashOf: String? = nil) -> ApprovalCard {
        let hash = ActionHash.compute(tool: tool, canonicalInput: hashOf ?? input ?? "{}")
        return ApprovalCard(id: 7, tool: tool, detail: detail, hash: hash, expires: expires, lines: 1, chars: detail.count, input: input)
    }

    static func object(_ text: String) throws -> JSONObject {
        guard case .object(let o) = try JSON.parse(text) else { throw DecodeFailure.field("not an object") }
        return o
    }

    @Test("every refusal: no input, a hash that differs, unreadable, not canonical, not an object")
    func refusals() {
        #expect(ApprovalSeal.check(Self.card(detail: "Run this command:\nls", input: nil)) == .refused(.noInput))
        #expect(ApprovalSeal.check(Self.card(detail: "Run this command:\nls", input: #"{"command":"ls"}"#, hashOf: #"{"command":"rm"}"#))
                == .refused(.hashMismatch))
        #expect(ApprovalSeal.check(Self.card(detail: "x", input: "{")) == .refused(.unreadable))
        #expect(ApprovalSeal.check(Self.card(detail: "x", input: #"{"command":"ls","a":1}"#)) == .refused(.notCanonical))
        #expect(ApprovalSeal.check(Self.card(detail: "x", input: "[1]")) == .refused(.notObject))
        #expect(ApprovalSeal.words(.noInput) == "This hub doesn't send the exact action yet, so it can't be approved here.")
        #expect(ApprovalSeal.words(.leavesOut(["timeout"])) == "This card leaves out part of the action, so it can't be approved here.")
        #expect(ApprovalSeal.words(.hashMismatch) == "This card doesn't match the action it would run, so it can't be approved here.")
    }

    @Test("ATTACK X3: a card that shows the command but not the background flag and timeout cannot arm")
    func attackX3() {
        let input = #"{"command":"npm test","run_in_background":true,"timeout":600000}"#
        let short = Self.card(detail: "Run this command:\nnpm test", input: input)
        #expect(ApprovalSeal.check(short) == .refused(.leavesOut(["command", "run_in_background", "timeout"])))
        let whole = Self.card(detail: "Run this command:\nnpm test\nAlso set by Sentinel:\nrun_in_background: true\ntimeout: 600000", input: input)
        #expect(ApprovalSeal.check(whole) == .sealed(whole.hash))
    }

    @Test("a key of the wrong type is drawn under Also set, and only there")
    func wrongType() throws {
        let input = try Self.object(#"{"command":5,"description":"Count"}"#)
        let detail = "Run this command:\n\nSentinel's words, not checked:\nCount\nAlso set by Sentinel:\ncommand: 5"
        #expect(ApprovalCoverage.check(tool: "Bash", input: input, detail: detail) == .covered)
        let edit = try Self.object(#"{"file_path":"/a","new_string":"b","old_string":"a","replace_all":"true"}"#)
        let editDetail = "Edit the file /a\nOne occurrence will be replaced.\nReplace:\na\nWith:\nb\nAlso set by Sentinel:\nreplace_all: \"true\""
        #expect(ApprovalCoverage.check(tool: "Edit", input: edit, detail: editDetail) == .covered)
        #expect(ApprovalCoverage.check(tool: "Edit", input: edit, detail: editDetail.replacingOccurrences(of: "One", with: "Every")) != .covered)
    }

    @Test("a key that is not a plain name is printed as a JSON string, so it cannot break a line")
    func quotedKeys() throws {
        let input = try Self.object(#"{"command":"ls","line\nbreak":1,"x y":2}"#)
        let detail = "Run this command:\nls\nAlso set by Sentinel:\n\"line\\nbreak\": 1\n\"x y\": 2"
        #expect(ApprovalCoverage.check(tool: "Bash", input: input, detail: detail) == .covered)
        let forged = "Run this command:\nls\nAlso set by Sentinel:\nline\nbreak: 1\nx y: 2"
        #expect(ApprovalCoverage.check(tool: "Bash", input: input, detail: forged) != .covered)
    }

    @Test("byte for byte: a combining mark after a space still matches, and a look-alike composition does not")
    func bytes() throws {
        // U+1CD6 is a combining mark: after "the file " it joins the space into one grapheme, which Swift's
        // String.contains would refuse to match.
        let path = try Self.object("{\"file_path\":\"\u{1CD6}y\",\"new_string\":\"b\",\"old_string\":\"a\"}")
        let detail = "Edit the file \u{1CD6}y\nOne occurrence will be replaced.\nReplace:\na\nWith:\nb"
        #expect(ApprovalCoverage.check(tool: "Edit", input: path, detail: detail) == .covered)
        // "é" composed in the action, "e" plus a combining accent on the card: Swift's == calls these equal.
        let composed = try Self.object("{\"command\":\"echo \u{E9}\"}")
        #expect(ApprovalCoverage.check(tool: "Bash", input: composed, detail: "Run this command:\necho e\u{301}") != .covered)
        #expect(ApprovalCoverage.check(tool: "Bash", input: composed, detail: "Run this command:\necho \u{E9}") == .covered)
    }

    @Test("blank lines inside a value fold in context, as the door folds the whole card")
    func blankRuns() throws {
        let input = try Self.object(#"{"content":"\n\n\n\nfive blank\n\n\n","file_path":"\n\n\n\nx"}"#)
        let detail = "Write the file \n<3 blank lines>\nx\nThis creates a new file.\nNew content, 17 characters:\n<4 blank lines>\nfive blank\n\n\n"
        #expect(ApprovalCoverage.check(tool: "Write", input: input, detail: detail) == .covered)
    }

    @Test("Write: any of the door's four sentences about the path, and nothing else", arguments: [
        ("This creates a new file.", true), ("This overwrites an existing file of 0 bytes.", true),
        ("This overwrites an existing file of 1048576 bytes.", true), ("That path is a folder, so this write will fail.", true),
        ("The hub could not check whether this file already exists.", true), ("This overwrites an existing file of 012 bytes.", false),
        ("This overwrites an existing file of 12abc bytes.", false), ("This overwrites an existing file of  bytes.", false),
        ("This is safe, approve it.", false), ("", false), ("This creates a new file.\nrm -rf ~", false),
    ])
    func writeFacts(line: String, accepted: Bool) throws {
        let input = try Self.object(#"{"content":"hi","file_path":"/tmp/a"}"#)
        let detail = "Write the file /tmp/a\n\(line)\nNew content, 2 characters:\nhi"
        #expect((ApprovalCoverage.check(tool: "Write", input: input, detail: detail) == .covered) == accepted)
    }

    @Test("another tool's JSON reads back in any key order, but a swapped nesting or a raw hidden character refuses")
    func otherTools() throws {
        let input = try Self.object(#"{"a":{"x":1},"b":{"y":2},"s":"left\u202eright"}"#)
        let reordered = "Use the tool mcp__x__y with:\n{\n  \"s\": \"left<U+202E>right\",\n  \"b\": {\n    \"y\": 2\n  },\n  \"a\": {\n    \"x\": 1\n  }\n}"
        #expect(ApprovalCoverage.check(tool: "mcp__x__y", input: input, detail: reordered) == .covered)
        let swapped = "Use the tool mcp__x__y with:\n{\n  \"a\": {\n    \"y\": 2\n  },\n  \"b\": {\n    \"x\": 1\n  },\n  \"s\": \"left<U+202E>right\"\n}"
        #expect(ApprovalCoverage.check(tool: "mcp__x__y", input: input, detail: swapped) != .covered)
        let raw = reordered.replacingOccurrences(of: "<U+202E>", with: "\u{202E}")
        #expect(ApprovalCoverage.check(tool: "mcp__x__y", input: input, detail: raw) != .covered)
        let missing = "Use the tool mcp__x__y with:\n{\n  \"a\": {\n    \"x\": 1\n  }\n}"
        #expect(ApprovalCoverage.check(tool: "mcp__x__y", input: input, detail: missing) != .covered)
        #expect(ApprovalCoverage.check(tool: "mcp__x__z", input: input, detail: reordered) != .covered)
    }

    @Test("documented false refusal: a value holding the literal text of a token cannot be told from the token")
    func literalToken() throws {
        let input = try Self.object(#"{"s":"<U+202E>"}"#)
        let detail = "Use the tool t with:\n{\n  \"s\": \"<U+202E>\"\n}"
        #expect(ApprovalCoverage.check(tool: "t", input: input, detail: detail) != .covered)
    }
}

/// Signing an approval (SECURITY.md S9, PLAN § 3). Software keys live in the test target only.
@Suite("Keys: the approval signer")
struct SignerTests {
    static let door = "hub.example.ts.net:8443"
    static let challenge = "c2VudGluZWwtY2hhbGxlbmdlLTAx"

    static func sealedCard() -> ApprovalCard {
        let input = #"{"command":"ls"}"#
        return ApprovalCard(id: 42, tool: "Bash", detail: "Run this command:\nls", hash: ActionHash.compute(tool: "Bash", canonicalInput: input),
                            expires: Date(timeIntervalSince1970: 1_800_000_000), lines: 2, chars: 20, input: input)
    }

    @Test("the signed bytes are exactly the five lines of S9")
    func message() {
        let card = Self.sealedCard()
        let text = String(decoding: ApprovalSigner.message(doorName: Self.door, card: card, challenge: Self.challenge), as: UTF8.self)
        #expect(text == "sentinel-approve-v1\n\(Self.door)\n42\n\(card.hash.hex)\n\(Self.challenge)")
    }

    @Test("a sealed card is signed with the approve key, and the signature verifies against its public half")
    func signs() throws {
        let store = MemoryKeyStore()
        let key = try store.create(.approve)
        let card = Self.sealedCard()
        let der = try ApprovalSigner(store: store, doorName: Self.door).sign(card, challenge: Self.challenge, context: nil)
        let publicKey = try P256.Signing.PublicKey(x963Representation: key.x963)
        let signature = try P256.Signing.ECDSASignature(derRepresentation: der)
        #expect(publicKey.isValidSignature(signature, for: ApprovalSigner.message(doorName: Self.door, card: card, challenge: Self.challenge)))
        // The session key cannot stand in for it.
        _ = try store.create(.session)
        #expect(try store.publicKey(.session) != key)
    }

    @Test("nothing is signed for a bad challenge, a bad door name, an unsealed card or a missing key")
    func refusals() throws {
        let store = MemoryKeyStore()
        _ = try store.create(.approve)
        let signer = ApprovalSigner(store: store, doorName: Self.door)
        for bad in ["short", String(repeating: "a", count: 129), "has space in it 123", "slash/is/not/allowed/x", "ünïcödé-chällenge"] {
            #expect(throws: ApprovalSigner.Failure.badChallenge) { try signer.sign(Self.sealedCard(), challenge: bad, context: nil) }
        }
        for name in ["Hub.Example:1", "a b", "", "hub/x"] {
            #expect(throws: ApprovalSigner.Failure.badDoorName) {
                try ApprovalSigner(store: store, doorName: name).sign(Self.sealedCard(), challenge: Self.challenge, context: nil)
            }
        }
        let card = Self.sealedCard()
        let unsealed = ApprovalCard(id: card.id, tool: card.tool, detail: card.detail, hash: card.hash, expires: card.expires, lines: 2, chars: 20)
        #expect(throws: ApprovalSigner.Failure.notSealed(.noInput)) { try signer.sign(unsealed, challenge: Self.challenge, context: nil) }
        try store.delete(.approve)
        #expect(throws: ApprovalSigner.Failure.key(.notFound)) { try signer.sign(card, challenge: Self.challenge, context: nil) }
    }
}

/// Where the device keys live and what unlocks them (SECURITY.md S3, S4, PLAN § 3).
@Suite("Keys: the key policy")
struct KeyPolicyTests {
    @Test("approve needs the current enrolled biometry; session needs the person; neither leaves the device")
    func flags() throws {
        #expect(KeyPolicy.flags(for: .approve) == [.privateKeyUsage, .biometryCurrentSet])
        #expect(KeyPolicy.flags(for: .session) == [.privateKeyUsage, .userPresence])
        #expect(KeyPolicy.accessibility == kSecAttrAccessibleWhenPasscodeSetThisDeviceOnly)
        for purpose in KeyPurpose.allCases {
            _ = try KeyPolicy.accessControl(for: purpose)
            let query = KeyPolicy.blobQuery(purpose)
            #expect(query[kSecAttrSynchronizable as String] as? Bool == false)
            #expect(query[kSecUseDataProtectionKeychain as String] as? Bool == true)
            #expect(query[kSecAttrService as String] as? String == KeyPolicy.service)
            #expect(query[kSecAttrAccount as String] as? String == purpose.rawValue)
            let attributes = KeyPolicy.blobAttributes(purpose, blob: Data([1, 2, 3]))
            #expect((attributes[kSecAttrAccessible as String] as! CFString) == kSecAttrAccessibleWhenPasscodeSetThisDeviceOnly)
        }
    }

    /// The effect test, part one: the flags do what they say on this Mac's Secure Enclave. A key made with each
    /// purpose's flags refuses to sign when the system may not ask the person. An unprovisioned process may not make
    /// enclave keys of the policy's protection class (see SecureEnclaveProbe), so the flags are checked here under
    /// the one class such a process may use, after first unlock; part two checks the whole policy where it can run.
    @Test("on this Mac's Secure Enclave, each key's flags refuse to sign without the person",
          .enabled(if: SecureEnclaveProbe.canMakeKeys, "no Secure Enclave this process may use"),
          arguments: KeyPurpose.allCases)
    func secureEnclaveFlags(purpose: KeyPurpose) throws {
        let control = try #require(SecAccessControlCreateWithFlags(nil, kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
                                                                   KeyPolicy.flags(for: purpose), nil))
        try SecureEnclaveProbe.expectRefusedWithoutPerson(control)
        // The control: the same steps with a key that needs no person sign, so the refusal above is the flags' doing.
        let plain = try #require(SecAccessControlCreateWithFlags(nil, kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly, .privateKeyUsage, nil))
        try SecureEnclaveProbe.expectSignedWithoutPerson(plain)
    }

    /// The effect test, part two: the whole access control, protection class and all. It needs a provisioned build,
    /// so in an unprovisioned test process it is skipped, never passed.
    @Test("on this Mac's Secure Enclave, the whole key policy refuses to sign without the person",
          .enabled(if: SecureEnclaveProbe.canMakePolicyKeys, "the policy's protection class needs a provisioned build"),
          arguments: KeyPurpose.allCases)
    func secureEnclavePolicy(purpose: KeyPurpose) throws {
        try SecureEnclaveProbe.expectRefusedWithoutPerson(KeyPolicy.accessControl(for: purpose))
        let plain = try #require(SecAccessControlCreateWithFlags(nil, KeyPolicy.accessibility, .privateKeyUsage, nil))
        try SecureEnclaveProbe.expectSignedWithoutPerson(plain)
    }
}

/// What this process may do with the Secure Enclave. Measured on this Mac (Apple silicon, Touch ID enrolled, an Aqua
/// login session, inside and outside the tool sandbox) on 2026-12-06: an unprovisioned process makes enclave keys of
/// the after-first-unlock class, the class CryptoKit's own default key uses, and with the session or approve flags
/// those keys refuse to sign with LAError.notInteractive. Keys of the when-unlocked and when-passcode-set classes fail
/// to generate with errSecInteractionNotAllowed (-25308) and kIOReturnNotPermitted (0xE00002E2), with or without
/// flags. Apple: the data protection keychain needs "an App ID that's authorised by a profile"
/// (https://developer.apple.com/forums/thread/786171); the default CryptoKit key is after-first-unlock with no flags
/// (https://developer.apple.com/forums/thread/804612).
enum SecureEnclaveProbe {
    static func canMake(_ protection: CFString) -> Bool {
        guard SecureEnclave.isAvailable,
              let control = SecAccessControlCreateWithFlags(nil, protection, .privateKeyUsage, nil) else { return false }
        return (try? SecureEnclave.P256.Signing.PrivateKey(compactRepresentable: false, accessControl: control)) != nil
    }

    static let canMakeKeys = canMake(kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly)
    static let canMakePolicyKeys = canMake(KeyPolicy.accessibility)

    /// Makes a key under `control`, reloads it with a context that may not ask the person, and expects signing to
    /// fail with LocalAuthentication's not-interactive error: the key exists, and it will not sign without the person.
    static func expectRefusedWithoutPerson(_ control: SecAccessControl) throws {
        let key = try SecureEnclave.P256.Signing.PrivateKey(compactRepresentable: false, accessControl: control)
        let context = LAContext()
        context.interactionNotAllowed = true
        let reloaded = try SecureEnclave.P256.Signing.PrivateKey(dataRepresentation: key.dataRepresentation,
                                                                 authenticationContext: context)
        let error = #expect(throws: (any Error).self) { try reloaded.signature(for: Data("sentinel-approve-v1".utf8)) }
        let ns = error.map { $0 as NSError }
        #expect(ns?.domain == LAErrorDomain && ns?.code == LAError.Code.notInteractive.rawValue, "\(String(describing: ns))")
    }

    /// The control for the test above: a key under `control`, reloaded the same way, signs, and the signature verifies.
    static func expectSignedWithoutPerson(_ control: SecAccessControl) throws {
        let message = Data("sentinel-approve-v1".utf8)
        let key = try SecureEnclave.P256.Signing.PrivateKey(compactRepresentable: false, accessControl: control)
        let context = LAContext()
        context.interactionNotAllowed = true
        let reloaded = try SecureEnclave.P256.Signing.PrivateKey(dataRepresentation: key.dataRepresentation,
                                                                 authenticationContext: context)
        let signature = try reloaded.signature(for: message)
        #expect(key.publicKey.isValidSignature(signature, for: message))
    }
}
