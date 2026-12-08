import Foundation

/// Names for an approval away from its card (DESIGN § 9, PLAN § 7, ISC-157): a fixed name chosen by its tool, never
/// words from its text. Used in announcements, the status line and the Face ID reason, so text from the action
/// never leaves the card.
public enum ApprovalNaming {
    static let fixed: [String: String] = [
        "Bash": "Run a command", "Write": "Write a file", "Edit": "Edit a file",
        "WebFetch": "Fetch a page", "WebSearch": "Search the web",
    ]

    /// Bash "Run a command", Write "Write a file", Edit "Edit a file", WebFetch "Fetch a page", WebSearch "Search the
    /// web", anything else "Use a tool". The match is exact, so a tool named to look like one of these gets "Use a tool".
    public static func fixedName(tool: String) -> String {
        fixed[tool] ?? "Use a tool"
    }

    /// The reason shown in the system's biometric sheet: "Approve: Run a command".
    public static func checkReason(tool: String) -> String {
        "Approve: \(fixedName(tool: tool))"
    }

    /// The one VoiceOver announcement when an approval arrives: "Approval needed: Run a command."
    public static func arrival(tool: String) -> String {
        "Approval needed: \(fixedName(tool: tool))."
    }

    /// "1 approval waiting", "3 approvals waiting" (the web's `approvalsWaiting`).
    public static func waiting(_ n: Int) -> String {
        "\(n) approval\(n == 1 ? "" : "s") waiting"
    }

    /// The words after a button's verb, so a screen reader hears which card it belongs to (the web's `subject()`).
    /// For the card's own buttons only: this is text from the action, so it never leaves the card.
    public static func subject(_ text: String, max: Int = 60) -> String {
        let flat = text.split(whereSeparator: { $0.isWhitespace || $0.isNewline }).joined(separator: " ")
        guard !flat.isEmpty else { return "this card" }
        guard flat.count > max else { return flat }
        return String(flat.prefix(max - 1)).trimmingCharacters(in: .whitespaces) + "…"
    }
}
