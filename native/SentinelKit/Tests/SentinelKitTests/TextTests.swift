import Foundation
import Testing
@testable import SentinelKit

/// The safe text renderer (PLAN § 9, SECURITY.md S14, S15, ISC-139, ISC-146, ISC-180): no web view, no markup,
/// links only for http, https and mailto, and every hidden or direction-changing character made visible.
@Suite("Text: the reply renderer")
struct RendererTests {
    static func links(_ s: AttributedString) -> [URL] {
        s.runs.compactMap(\.link)
    }

    static func plain(_ s: AttributedString) -> String {
        String(s.characters)
    }

    static func paragraph(_ text: String) -> AttributedString? {
        if case .paragraph(let a)? = ReplyRenderer.render(text).blocks.first { return a }
        return nil
    }

    @Test("markup is text: script tags, images and HTML entities are shown as typed, never run")
    func markupIsText() throws {
        for source in ["<script>alert(1)</script>", "<img src=x onerror=alert(1)>", "<a href=\"javascript:alert(1)\">x</a>", "&lt;b&gt;"] {
            let a = try #require(Self.paragraph(source))
            #expect(Self.plain(a) == source)
            #expect(Self.links(a).isEmpty)
        }
    }

    @Test("only explicit http, https and mailto links become links", arguments: [
        ("[site](https://example.com/a?b=c#d)", "https://example.com/a?b=c#d"), ("[mail](mailto:max@example.com)", "mailto:max@example.com"),
        ("[plain](http://example.com)", "http://example.com"), ("[js](javascript:alert(1))", nil), ("[data](data:text/html,x)", nil),
        ("[file](file:///etc/passwd)", nil), ("[rel](/relative)", nil), ("[creds](https://user:pw@evil.example/)", nil),
        ("[cyrillic](https://\u{430}pple.com)", nil), ("[port](https://example.com:99999/)", nil), ("[space](https://a b)", nil),
        ("bare https://example.org/path stays text", nil), ("[ftp](ftp://example.com)", nil), ("[tel](tel:+15555550100)", nil),
    ])
    func links(source: String, link: String?) throws {
        let a = try #require(Self.paragraph(source))
        #expect(Self.links(a).map(\.absoluteString) == (link.map { [$0] } ?? []), "\(source)")
    }

    @Test("hidden and direction-changing characters show as tokens in replies; emoji joiners stay")
    func hidden() throws {
        let a = try #require(Self.paragraph("pay \u{202E}0001$ now \u{200F}\u{2066}x\u{2069} 👨\u{200D}👩\u{200D}👧"))
        let text = Self.plain(a)
        #expect(text.contains("<U+202E>") && text.contains("<U+200F>") && text.contains("<U+2066>") && text.contains("<U+2069>"))
        #expect(text.contains("👨\u{200D}👩\u{200D}👧"))
        #expect(!text.unicodeScalars.contains { VisibleText.isHidden($0.value, in: VisibleText.proseRanges) })
    }

    @Test("code keeps its text and shows hidden characters too")
    func code() {
        guard case .code(let v)? = ReplyRenderer.render("```\nrm\u{202E} -rf\n```").blocks.first else { Issue.record("no code"); return }
        #expect(v == "rm<U+202E> -rf")
    }

    @Test("a reply over 64 KiB is cut on a line break, and Show All renders it whole")
    func cap() {
        let line = String(repeating: "word ", count: 20) + "\n"
        let long = String(repeating: line, count: 1_000)
        let cut = RenderCap.cut(long)
        #expect(cut.cut)
        #expect(cut.shown.utf8.count <= RenderCap.limit)
        #expect(cut.shown.utf8.count >= RenderCap.limit * 3 / 4)
        #expect(long.hasPrefix(cut.shown))
        #expect(cut.shown.hasSuffix("word "))
        #expect(ReplyRenderer.render(long).cut)
        #expect(!ReplyRenderer.render(long, showAll: true).cut)
        // No line break to cut on: the cut never splits a character.
        let emoji = String(repeating: "👨\u{200D}👩\u{200D}👧", count: 10_000)
        let c = RenderCap.cut(emoji)
        #expect(c.cut && c.shown.utf8.count <= RenderCap.limit && emoji.hasPrefix(c.shown))
        #expect(c.shown.count == c.shown.utf8.count / "👨\u{200D}👩\u{200D}👧".utf8.count)
    }

    @Test("hostile and random text never crashes the parser or the renderer (5,000 cases)")
    func randomText() {
        var rng = SplitMix64(seed: 0x7E47)
        let pieces = ["*", "**", "_", "`", "```", "[", "](", ")", "#", "- ", "1. ", "> ", "\n", "\n\n", "https://x.y", "<b>", "\u{202E}",
                      "\u{200B}", "😀", "e\u{301}", "\r\n", "\\", "|", "---"]
        for _ in 0..<5_000 {
            var s = ""
            for _ in 0..<Int.random(in: 0...40, using: &rng) {
                s += Bool.random(using: &rng) ? pieces[Int.random(in: 0..<pieces.count, using: &rng)] : RandomJSON.string(rng: &rng)
            }
            let reply = ReplyRenderer.render(s)
            for block in reply.blocks {
                if case .paragraph(let a) = block {
                    for url in Self.links(a) { #expect(["http", "https", "mailto"].contains(url.scheme?.lowercased() ?? "")) }
                }
            }
        }
    }
}

@Suite("Text: the visible form and the link policy")
struct VisibleTests {
    @Test("the exact form is a fixed point: applied twice it changes nothing (2,000 random texts)")
    func idempotent() {
        var rng = SplitMix64(seed: 0x1D3A)
        for _ in 0..<2_000 {
            var s = RandomJSON.string(rng: &rng)
            if Bool.random(using: &rng) { s += String(repeating: "\n", count: Int.random(in: 0...6, using: &rng)) + RandomJSON.string(rng: &rng) }
            let once = VisibleText.exact(s)
            #expect(VisibleText.exact(once) == once)
            #expect(!once.unicodeScalars.contains { VisibleText.isHidden($0.value, in: VisibleText.hiddenRanges) })
            let prose = VisibleText.prose(s)
            #expect(VisibleText.prose(prose) == prose)
        }
    }

    @Test("blank runs fold past two, and the last line never folds", arguments: [
        ("a\n\n\nb", "a\n\n\nb"), ("a\n\n\n\nb", "a\n<3 blank lines>\nb"), ("a\n \t\n\n\nb", "a\n<3 blank lines>\nb"),
        ("\n\n\n", "<3 blank lines>\n"), ("x\n\n\n\n", "x\n<3 blank lines>\n"), ("tab\there", "tab\there"), ("cr\r\nlf", "cr<U+000D>\nlf"),
    ])
    func folds(text: String, shown: String) {
        #expect(VisibleText.exact(text) == shown)
    }

    @Test("links: the policy refuses what the web's safeHref lets through but a person could misread", arguments: [
        ("https://example.com", true), ("HTTPS://EXAMPLE.COM/", true), ("http://a.b:8080/x", true), ("mailto:a.b+c@example.co", true),
        ("https://example.com/\u{202E}", false), ("https://xn--pple-43d.com", true), ("https://аpple.com", false),
        ("https://a@b.com", false), ("https://a\\b.com", false), ("https://-a.com", false), ("https://a..com", false),
        ("mailto:a@b", false), ("mailto:@b.com", false), ("javascript://example.com/%0Aalert(1)", false), ("https://", false),
        ("https://example.com:0", false), (String(repeating: "a", count: 2_049), false),
    ])
    func policy(href: String, allowed: Bool) {
        #expect(LinkPolicy.allows(href) == allowed)
    }
}
