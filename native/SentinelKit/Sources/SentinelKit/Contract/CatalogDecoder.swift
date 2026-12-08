import Foundation

/// Reads `GET /feed`, judging each item on its own (PLAN § 2.5, ATTACK X21, ISC-218).
///
/// An item that uses a reserved name, a value outside the typed enums, a field of the wrong type or a field over
/// its bound decodes as the unknown-kind line, and the rest of the page decodes as usual. One bad item never fails
/// the page, never marks the feed out of date, and never hides its approvals. Only a page that is not JSON, is too
/// large or too deep, or has no `items` list fails as a whole.
public enum CatalogDecoder {
    /// The most items one page may hold. A larger page is refused whole rather than cut, because cutting could
    /// drop an approval.
    public static let maxItems = 5_000

    public static func feed(_ data: Data, questionsOn: Bool) throws(DecodeFailure) -> Feed {
        try DepthGuard.check(data)
        return try feed(json: try JSON.parse(data, limits: .door), questionsOn: questionsOn)
    }

    public static func feed(json: JSONValue, questionsOn: Bool) throws(DecodeFailure) -> Feed {
        let f = try Fields(json, "feed")
        let raw = try f.array("items", maxCount: maxItems)
        var items: [FeedItem] = []
        items.reserveCapacity(raw.count)
        for (index, value) in raw.enumerated() {
            items.append(item(value, index: index, questionsOn: questionsOn))
        }
        // The two page-level extras are optional: a malformed one is dropped, never the page.
        var last: LastFinished? = nil
        if f.has("last_finished") { last = try? LastFinished(json: f.object["last_finished"]!) }
        let held = (try? f.optionalInt("held", max: 10_000)) ?? nil
        return Feed(items: items, lastFinished: last, held: held)
    }

    /// One item: the card, or the unknown-kind line with the name it should show.
    public static func item(_ value: JSONValue, index: Int, questionsOn: Bool) -> FeedItem {
        if let reserved = Reserved.firstUse(in: value) {
            return FeedItem(unknownAt: index, json: value, name: reserved)
        }
        do {
            return try FeedItem(json: value, questionsOn: questionsOn)
        } catch {
            return FeedItem(unknownAt: index, json: value, name: displayKind(value))
        }
    }

    /// The kind name the unknown line shows in mono: the door's string, cut to 40 characters, or a fixed word.
    static func displayKind(_ value: JSONValue) -> String {
        guard case .object(let o) = value, case .string(let k)? = o["kind"], !k.isEmpty else { return "(no kind)" }
        let scalars = k.unicodeScalars
        return scalars.count <= 40 ? k : String(String.UnicodeScalarView(scalars.prefix(40))) + "…"
    }
}
