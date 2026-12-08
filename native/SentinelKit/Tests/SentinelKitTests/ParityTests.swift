import Foundation
import Testing
@testable import SentinelKit

/// The app against the door's and the web's own code (PLAN § 2.6, § 9, § 15): canonical text, action hash, the
/// visible form, card coverage, and the reply parser, over the fixtures the bun tests write from that code.
@Suite("Parity with the door and the web")
struct ParityTests {
    static let hash = Result { try Fixture.json("hash-parity.json") }
    /// The web nests some hostile replies far deeper than any door answer may, so this fixture is read with a deeper limit.
    static let markdown = Result {
        try JSON.parse(Fixture.data("markdown-parity.json"), limits: JSONLimits(maxBytes: 64 << 20, maxDepth: 1_024, allowDuplicateKeys: false))
    }

    @Test("canonical text and action hash match the door on every case (fixed and random)")
    func canonicalAndHash() throws {
        let cases = try #require(Self.hash.get()["cases"]?.arrayValue)
        #expect(cases.count >= 400)
        for c in cases {
            let tool = try #require(c["tool"]?.stringValue)
            let raw = try #require(c["raw"]?.stringValue)
            let canonical = try #require(c["canonical"]?.stringValue)
            let hash = try #require(c["hash"]?.stringValue)
            #expect(Canonical.text(try JSON.parse(raw)) == canonical, "raw \(raw)")
            #expect(ActionHash.compute(tool: tool, canonicalInput: canonical).hex == hash, "tool \(tool)")
            switch Canonical.verify(canonical) {
            case .success: break
            case .failure(let f): Issue.record("door canonical text refused (\(f)): \(canonical)")
            }
            if raw != canonical, case .success = Canonical.verify(raw) { Issue.record("non-canonical text accepted: \(raw)") }
        }
    }

    @Test("the visible form of every text matches the door's visible()")
    func visible() throws {
        let rows = try #require(Self.hash.get()["visible"]?.arrayValue)
        for row in rows {
            let text = try #require(row["text"]?.stringValue)
            #expect(VisibleText.exact(text) == row["visible"]?.stringValue, "text \(text.debugDescription)")
        }
    }

    @Test("every card the door describes is covered, so Approve is never refused for a card the door built")
    func coverageOfDoorCards() throws {
        let cases = try #require(Self.hash.get()["cases"]?.arrayValue)
        var checked = 0
        for c in cases {
            guard let detail = c["detail"]?.stringValue, case .object(let input) = try JSON.parse(try #require(c["raw"]?.stringValue)) else { continue }
            let tool = try #require(c["tool"]?.stringValue)
            #expect(ApprovalCoverage.check(tool: tool, input: input, detail: detail) == .covered, "\(tool) \(detail.debugDescription)")
            checked += 1
        }
        #expect(checked > 300)
    }

    @Test("any one-line change to a door card refuses it: a line dropped, doubled or edited (no false pass)")
    func coverageCatchesChanges() throws {
        let cases = try #require(Self.hash.get()["cases"]?.arrayValue)
        var tried = 0
        var passed: [String] = []
        for c in cases {
            guard let detail = c["detail"]?.stringValue, case .object(let input) = try JSON.parse(try #require(c["raw"]?.stringValue)) else { continue }
            let tool = try #require(c["tool"]?.stringValue)
            let lines = detail.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
            for i in lines.indices {
                var dropped = lines
                dropped.remove(at: i)
                var doubled = lines
                doubled.insert(lines[i], at: i)
                var edited = lines
                edited[i] += "x"
                for changed in [dropped, doubled, edited] {
                    let text = changed.joined(separator: "\n")
                    if text.utf8.elementsEqual(detail.utf8) { continue }
                    tried += 1
                    if ApprovalCoverage.check(tool: tool, input: input, detail: text) == .covered { passed.append("\(tool) \(text.debugDescription)") }
                }
            }
        }
        #expect(passed.isEmpty, "\(passed.prefix(3))")
        #expect(tried > 2_000)
    }

    @Test("the reply parser matches the web's parse() block for block (ignoring the native explicit-link mark)")
    func markdownParity() throws {
        let docs = try #require(Self.markdown.get()["docs"]?.arrayValue)
        var compared = 0
        for d in docs {
            let src = try #require(d["src"]?.stringValue)
            let mine = Markdown.parse(src)
            guard let depth = d["depth"]?.intValue, depth <= Markdown.maxDepth else {
                #expect(src.isEmpty || !mine.isEmpty || src.allSatisfy(\.isWhitespace))
                continue
            }
            let expected = Canonical.text(try #require(d["blocks"]))
            #expect(Canonical.text(.array(mine.map(WebTree.block))) == expected, "src \(src.debugDescription)")
            compared += 1
        }
        #expect(compared > 700)
    }

    @Test("safeHref matches the web on every address")
    func safeHrefParity() throws {
        for row in try #require(Self.markdown.get()["hrefs"]?.arrayValue) {
            let href = try #require(row["href"]?.stringValue)
            #expect(Markdown.safeHref(href) == row["safe"]?.stringValue, "href \(href.debugDescription)")
        }
    }
}

/// The native tree in the web's JSON shape (app/markdown.ts `Inline` and `Block`).
enum WebTree {
    static func object(_ pairs: [(String, JSONValue)]) -> JSONValue {
        .object(JSONObject(keys: pairs.map(\.0), values: Dictionary(uniqueKeysWithValues: pairs)))
    }

    static func number(_ n: Int) -> JSONValue { .number(JSONNumber(text: String(n), value: Double(n))) }

    static func inline(_ n: Markdown.Inline) -> JSONValue {
        switch n {
        case .text(let v): return object([("t", .string("text")), ("v", .string(v))])
        case .bold(let c): return object([("t", .string("bold")), ("c", .array(c.map(inline)))])
        case .italic(let c): return object([("t", .string("italic")), ("c", .array(c.map(inline)))])
        case .code(let v): return object([("t", .string("code")), ("v", .string(v))])
        case .link(let href, let c, _): return object([("t", .string("link")), ("href", .string(href)), ("c", .array(c.map(inline)))])
        }
    }

    static func block(_ b: Markdown.Block) -> JSONValue {
        switch b {
        case .paragraph(let c): return object([("t", .string("p")), ("c", .array(c.map(inline)))])
        case .heading(let level, let c): return object([("t", .string("h")), ("level", number(level)), ("c", .array(c.map(inline)))])
        case .code(let v, let lang): return object([("t", .string("pre")), ("v", .string(v)), ("lang", .string(lang))])
        case .bullets(let items): return object([("t", .string("ul")), ("items", .array(items.map { .array($0.map(inline)) }))])
        case .numbers(let start, let items): return object([("t", .string("ol")), ("start", number(start)), ("items", .array(items.map { .array($0.map(inline)) }))])
        case .quote(let c): return object([("t", .string("quote")), ("c", .array(c.map(inline)))])
        case .rule: return object([("t", .string("hr"))])
        }
    }
}
