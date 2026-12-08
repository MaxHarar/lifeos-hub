import Foundation

/// `GET /health` (door/door.ts `health()`). A1 adds `api`, `catalog`, `features` and `now`.
public struct Health: Sendable, Equatable {
    public let status: String
    public let commit: String
    public let threadID: String
    public let lastMessageAt: Date?
    public let memoryAgeS: Int?
    public let voice: Bool
    public let busy: Bool
    public let queued: Int
    /// The route and event shape version. Absent today, read as 0: "the 2026-12-06 door" (PLAN § 2.1).
    public let api: Int?
    /// Which card kinds the door may send. Absent means 1.
    public let catalog: Int?
    /// Named abilities. A feature is on only when it is named here (ISC-164).
    public let features: [String]?
    /// The door's clock. The `Date` header stands in until A1 (Q25).
    public let now: Date?

    public init(json: JSONValue) throws(DecodeFailure) {
        let f = try Fields(json, "health")
        status = try f.prose("status", maxScalars: 32, allowEmpty: false)
        commit = try f.string("commit", maxScalars: 64)
        threadID = try ThreadID.validate(try f.string("thread_id", maxScalars: 64, allowEmpty: false), field: "thread_id")
        lastMessageAt = try f.optionalDate("last_message_at")
        memoryAgeS = try f.optionalInt("memory_age_s")
        voice = try f.bool("voice")
        busy = try f.bool("busy")
        queued = try f.int("queued", max: 10_000)
        api = try f.optionalInt("api", max: 1_000)
        catalog = try f.optionalInt("catalog", max: 1_000)
        features = try f.optionalStrings("features", maxCount: 64, maxScalars: 64)
        now = try f.optionalDate("now")
    }

    public init(status: String, commit: String, threadID: String, lastMessageAt: Date?, memoryAgeS: Int?, voice: Bool,
                busy: Bool, queued: Int, api: Int? = nil, catalog: Int? = nil, features: [String]? = nil, now: Date? = nil) {
        self.status = status
        self.commit = commit
        self.threadID = threadID
        self.lastMessageAt = lastMessageAt
        self.memoryAgeS = memoryAgeS
        self.voice = voice
        self.busy = busy
        self.queued = queued
        self.api = api
        self.catalog = catalog
        self.features = features
        self.now = now
    }
}

/// `GET /session` on today's door: the static token and the thread id. Held in memory only (PLAN § 6).
public struct SessionToken: Sendable, Equatable {
    public let token: String
    public let threadID: String

    public init(json: JSONValue) throws(DecodeFailure) {
        let f = try Fields(json, "session")
        let t = try f.string("token", maxScalars: 256, allowEmpty: false)
        // The token goes into a header: printable ASCII only, so it can never split one.
        guard t.unicodeScalars.allSatisfy({ $0.value > 0x20 && $0.value < 0x7F }) else { throw .field("token") }
        token = t
        threadID = try ThreadID.validate(try f.string("thread_id", maxScalars: 64, allowEmpty: false), field: "thread_id")
    }

    public init(token: String, threadID: String) {
        self.token = token
        self.threadID = threadID
    }
}

/// `GET /passkey` (door.ts:341). Read only to show setup state on today's door; the app uses no passkeys.
public struct PasskeyState: Sendable, Equatable {
    public let required: Bool
    public let enrolled: Bool
    public let enrollOpen: Bool
    public let rpID: String?

    public init(json: JSONValue) throws(DecodeFailure) {
        let f = try Fields(json, "passkey")
        required = try f.bool("required")
        enrolled = try f.bool("enrolled")
        enrollOpen = try f.bool("enroll_open")
        rpID = try f.optionalString("rp_id", maxScalars: 253)
    }
}

/// The thread id: the door makes it with `randomUUID()`. Letters, digits and hyphens only.
enum ThreadID {
    static func validate(_ s: String, field: String) throws(DecodeFailure) -> String {
        guard s.unicodeScalars.allSatisfy({ ($0.isASCII && ($0.properties.isAlphabetic || ("0"..."9").contains($0))) || $0 == "-" })
        else { throw .field(field) }
        return s
    }
}
