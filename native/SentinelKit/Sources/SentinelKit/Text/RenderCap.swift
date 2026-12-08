import Foundation

/// How much of a reply is drawn before Show All (PLAN § 9, ISC-179).
public enum RenderCap {
    /// 64 KB of UTF-8.
    public static let limit = 64 * 1024

    public struct Cut: Sendable, Equatable {
        public let shown: String
        /// True when text was held back for Show All.
        public let cut: Bool
    }

    /// The start of `text`, at most `limit` bytes, ending on a whole character, at the last line break when one
    /// falls in the final quarter, so a cut rarely lands mid-paragraph.
    public static func cut(_ text: String, limit: Int = RenderCap.limit) -> Cut {
        guard text.utf8.count > limit else { return Cut(shown: text, cut: false) }
        var end = text.startIndex
        var bytes = 0
        var lastBreak: String.Index? = nil
        for i in text.indices {
            let size = text[i].utf8.count
            if bytes + size > limit { break }
            bytes += size
            end = text.index(after: i)
            if text[i] == "\n", bytes >= limit * 3 / 4 { lastBreak = i }
        }
        return Cut(shown: String(text[..<(lastBreak ?? end)]), cut: true)
    }
}
