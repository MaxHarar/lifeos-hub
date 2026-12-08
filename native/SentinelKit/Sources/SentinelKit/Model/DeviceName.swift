import Foundation

/// A stored device id as a person would name it (the web's `deviceName()` and `onDevice()`, app/logic.ts; ISC-103).
/// The internal id itself ("iphone-k3x9") is never shown.
public enum DeviceName {
    static let names: [String: String] = [
        "iphone": "iPhone", "ipad": "iPad", "mac": "Mac",
        "windows": "Windows PC", "android": "Android phone", "browser": "Browser",
    ]

    /// "iPhone", "Mac", or nil when the id names no device the web knows.
    public static func of(_ device: String) -> String? {
        let kind = device.lowercased().split(separator: "-", maxSplits: 1, omittingEmptySubsequences: false).first.map(String.init) ?? ""
        return names[kind]
    }

    /// "on your iPhone", "in your browser", "on the hub", "on another device".
    public static func on(_ device: String) -> String {
        if device == "hub" { return "on the hub" }
        guard let name = of(device) else { return "on another device" }
        return name == "Browser" ? "in your browser" : "on your \(name)"
    }

    /// The line under his message: "iPhone, 5:30 PM"; a device the web cannot name is left out.
    public static func meta(device: String, time: String) -> String {
        guard let name = of(device) else { return time }
        return "\(name), \(time)"
    }

    /// The one-line event for a system row (the web's `eventText()`), in the web's words.
    public static func eventText(_ row: Row) -> String {
        switch row.status {
        case .approved?: return "You approved this \(on(row.device))."
        case .denied?: return "You denied this \(on(row.device)). It was not done."
        case .expired?: return "Not answered in time, so it was not done."
        case .approval?: return "Asked to \(actionSummary(row.text))"
        case .stopped?: return "You stopped this \(on(row.device))."
        default: return row.text
        }
    }

    /// The first line of an action as a short clause (the web's `actionSummary()`): "Run this command:" becomes
    /// "run this command".
    public static func actionSummary(_ detail: String) -> String {
        let first = detail.split(separator: "\n", omittingEmptySubsequences: false)
            .first { !$0.trimmingCharacters(in: .whitespaces).isEmpty }
            .map { String($0).trimmingCharacters(in: .whitespaces) } ?? "act"
        var clause = first
        if let last = clause.last, last == ":" || last == "." { clause.removeLast() }
        let lower = clause.prefix(1).lowercased() + clause.dropFirst()
        guard lower.count > 80 else { return lower }
        return String(lower.prefix(79)).trimmingCharacters(in: .whitespaces) + "…"
    }
}
