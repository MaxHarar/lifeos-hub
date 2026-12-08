import Foundation

/// Names no schema version may ever describe (SECURITY.md S18, PLAN § 2.5).
///
/// The approval card, the lock screen, setup and enrollment, network settings and the copy and link sheets are
/// compiled code with no data-driven parts. A feed item whose kind, or any field anywhere inside it, carries one of
/// these names is refused item by item: it draws as the unknown-kind line and the rest of the page decodes.
/// `approval` is deliberately absent: it is a catalog kind the door sends today.
public enum Reserved {
    public static let names: Set<String> = [
        "approval_ui", "approval_card", "lock", "lock_screen", "setup", "enroll", "enrollment",
        "network", "network_settings", "sheet", "copy_sheet", "link_sheet",
    ]

    /// Folded so "Lock", "LOCK" and "lock-screen" are caught too.
    public static func isReserved(_ name: String) -> Bool {
        names.contains(fold(name))
    }

    static func fold(_ name: String) -> String {
        String(name.lowercased().map { $0 == "-" ? "_" : $0 })
    }

    /// The first reserved name used as a key anywhere inside `value`, or as the item's kind.
    public static func firstUse(in value: JSONValue) -> String? {
        switch value {
        case .object(let o):
            for key in o.keys {
                if isReserved(key) { return fold(key) }
                if let found = firstUse(in: o.values[key]!) { return found }
            }
            if case .string(let kind)? = o["kind"], isReserved(kind) { return fold(kind) }
            return nil
        case .array(let items):
            for item in items { if let found = firstUse(in: item) { return found } }
            return nil
        default:
            return nil
        }
    }
}
