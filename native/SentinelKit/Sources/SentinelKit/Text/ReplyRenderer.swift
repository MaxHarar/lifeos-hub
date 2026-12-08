import Foundation

/// A reply as styled text (PLAN § 9, ISC-177). Every piece is a plain `AttributedString(String)` with attributes
/// set in code: bold and italic through `inlinePresentationIntent`, code as `.code`, and a link only where it came
/// from explicit link syntax and `LinkPolicy` passes. It never calls `AttributedString(markdown:)`, never builds a
/// `LocalizedStringKey` from door text, and imports no web view. Hidden and direction-changing characters are
/// shown as `<U+XXXX>` tokens.
public enum ReplyRenderer {
    public enum Rendered: Sendable, Equatable {
        case paragraph(AttributedString)
        case heading(level: Int, AttributedString)
        /// Code blocks are drawn with `Text(verbatim:)` in a monospaced font.
        case code(String)
        case bullets([AttributedString])
        case numbers(start: Int, [AttributedString])
        case quote(AttributedString)
        case rule
    }

    public struct Reply: Sendable, Equatable {
        public let blocks: [Rendered]
        /// True when the reply was longer than `RenderCap.limit` and only its start is drawn.
        public let cut: Bool
    }

    /// Draws the start of a reply, or all of it when `showAll` is set.
    public static func render(_ text: String, showAll: Bool = false) -> Reply {
        let cut = showAll ? RenderCap.Cut(shown: text, cut: false) : RenderCap.cut(text)
        return Reply(blocks: Markdown.parse(cut.shown).map(render), cut: cut.cut)
    }

    static func render(_ block: Markdown.Block) -> Rendered {
        switch block {
        case .paragraph(let c): return .paragraph(attributed(c))
        case .heading(let level, let c): return .heading(level: level, attributed(c))
        case .code(let v, _): return .code(VisibleText.prose(v))
        case .bullets(let items): return .bullets(items.map(attributed))
        case .numbers(let start, let items): return .numbers(start: start, items.map(attributed))
        case .quote(let c): return .quote(attributed(c))
        case .rule: return .rule
        }
    }

    public static func attributed(_ nodes: [Markdown.Inline]) -> AttributedString {
        var out = AttributedString()
        append(nodes, intent: [], link: nil, into: &out)
        return out
    }

    static func append(_ nodes: [Markdown.Inline], intent: InlinePresentationIntent, link: URL?, into out: inout AttributedString) {
        for node in nodes {
            switch node {
            case .text(let v):
                out.append(piece(v, intent: intent, link: link))
            case .code(let v):
                out.append(piece(v, intent: intent.union(.code), link: link))
            case .bold(let c):
                append(c, intent: intent.union(.stronglyEmphasized), link: link, into: &out)
            case .italic(let c):
                append(c, intent: intent.union(.emphasized), link: link, into: &out)
            case .link(let href, let c, let explicit):
                // A bare address stays text, as does any address LinkPolicy refuses (S15, ISC-180).
                let url = explicit && link == nil ? LinkPolicy.url(for: href) : nil
                append(c, intent: intent, link: url ?? link, into: &out)
            }
        }
    }

    static func piece(_ text: String, intent: InlinePresentationIntent, link: URL?) -> AttributedString {
        var a = AttributedString(VisibleText.prose(text))
        if !intent.isEmpty { a.inlinePresentationIntent = intent }
        if let link { a.link = link }
        return a
    }
}
