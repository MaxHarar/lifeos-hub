import Foundation

/// How a thread row is drawn (PLAN § 2.2, § 9, ISC-217).
public enum RowStyle: Sendable, Equatable {
    /// Max's own message.
    case mine
    /// Sentinel's reply bubble.
    case reply
    /// A one-line event: approvals, failures, interruptions, stops.
    case event
    /// An alert line: the bell, "Alert", the door's words. Every row from device `vigil`, whatever its role.
    case alert

    public static let alertDevice = "vigil"

    public static func of(_ row: Row) -> RowStyle {
        if row.device.lowercased() == alertDevice { return .alert }
        switch row.role {
        case .user: return .mine
        case .assistant: return .reply
        case .system: return .event
        }
    }
}
