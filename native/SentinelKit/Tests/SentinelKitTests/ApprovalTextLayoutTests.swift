import Foundation
import Testing
@testable import SentinelKit

@Suite("Surface: the approval card's text (ISC-146)")
struct ApprovalTextLayoutTests {
    @Test("the door's 43-line command: every real line numbered, the door's counts, the end line")
    func tallFixture() throws {
        let feed = try CatalogDecoder.feed(Fixture.data("feed-approval-tall.json"), questionsOn: false)
        let card = try #require(feed.items.first { $0.kind == .approval }?.approval)
        let layout = ApprovalTextLayout(card: card)
        #expect(layout.lines.count == card.lines)
        #expect(layout.lines.first == .init(number: 1, text: "Run this command:"))
        #expect(layout.lines.last?.number == card.lines)
        #expect(layout.endText == "End of action, \(card.lines) lines")
        #expect(layout.countsText == "\(card.lines) lines · \(card.chars) characters")
        #expect(layout.gutterDigits == 2)
        #expect(!layout.isShort(columns: 60))
        let preview = ActionCut.preview(layout, columns: 60)
        #expect(preview.shown.count == ApprovalTextLayout.previewCount)
        #expect(preview.moreText == "\(card.lines - 8) more lines")
        #expect(layout.text == card.detail)
    }

    @Test("counts in the web's words: singular, plural and the thousands separator")
    func counts() {
        #expect(ApprovalTextLayout(detail: "x", lines: 1, chars: 1).countsText == "1 line · 1 character")
        #expect(ApprovalTextLayout(detail: "x", lines: 151, chars: 4740).countsText == "151 lines · 4,740 characters")
        #expect(ApprovalTextLayout(detail: "x", lines: 2, chars: 64).spokenSummary == "The exact action, 2 lines, 64 characters")
        #expect(ApprovalTextLayout(detail: "x", lines: 1, chars: 1).endText == "End of action, 1 line")
        #expect(ApprovalTextLayout.position(1, of: 2) == "1 of 2")
        #expect(ApprovalTextLayout.position(1, of: 1) == nil)
    }

    @Test("whitespace exactly as sent; an empty last line keeps its number; the door's tokens shown as sent")
    func exactText() {
        let detail = "Write the file a.txt\n  indented\t tab\n<3 blank lines>\n<U+200B>\n"
        let layout = ApprovalTextLayout(detail: detail, lines: 5, chars: 40)
        #expect(layout.lines.map(\.text) == ["Write the file a.txt", "  indented\t tab", "<3 blank lines>", "<U+200B>", ""])
        #expect(layout.lines.map(\.number) == [1, 2, 3, 4, 5])
    }

    @Test("a hidden or direction-changing character that still arrives is shown as a token, never applied")
    func secondDefence() {
        let layout = ApprovalTextLayout(detail: "rm -rf /tmp/a\u{202E}gpj.exe\u{200B}", lines: 1, chars: 20)
        #expect(layout.lines[0].text == "rm -rf /tmp/a<U+202E>gpj.exe<U+200B>")
        #expect(!layout.text.unicodeScalars.contains { $0.value == 0x202E || $0.value == 0x200B })
    }

    @Test("short or long counts wrapped lines on screen, and errs towards long for wide characters")
    func shortOrLong() {
        let twelve = (1...12).map { "echo \($0)" }.joined(separator: "\n")
        #expect(ApprovalTextLayout(detail: twelve, lines: 12, chars: 80).isShort(columns: 40))
        let thirteen = twelve + "\necho 13"
        #expect(!ApprovalTextLayout(detail: thirteen, lines: 13, chars: 90).isShort(columns: 40))
        let wrapping = String(repeating: "a", count: 81) + "\nb"
        // 81 cells in 40 columns is three lines on screen, then one more.
        #expect(ApprovalTextLayout(detail: wrapping, lines: 2, chars: 83).visualLines(columns: 40) == 4)
        let wide = String(repeating: "界", count: 30)
        #expect(ApprovalTextLayout(detail: wide, lines: 1, chars: 30).visualLines(columns: 40) == 2)
        #expect(ApprovalTextLayout(detail: "x", lines: 1, chars: 1).visualLines(columns: 0) == 1)
    }

    @Test("a line is cut into pieces as a terminal wraps it: nothing added, nothing lost, no character split")
    func pieces() {
        let line = ApprovalTextLayout.Line(number: 2, text: "touch /tmp/dev-approved")
        #expect(line.pieces(columns: 7) == ["touch /", "tmp/dev", "-approv", "ed"])
        #expect(line.pieces(columns: 100) == ["touch /tmp/dev-approved"])
        #expect(ApprovalTextLayout.Line(number: 1, text: "").pieces(columns: 5) == [""])
        #expect(ApprovalTextLayout.Line(number: 1, text: "ab").pieces(columns: 0) == ["a", "b"])

        // Wide and composed characters: a family emoji, an accent made of two scalars, a CJK character. Each is one
        // character of two cells and stays whole, even where a piece then holds fewer cells than the limit.
        let mixed = "a👨‍👩‍👧b" + "e\u{301}" + "界cd"
        let cut = ApprovalTextLayout.Line(number: 1, text: mixed).pieces(columns: 3)
        #expect(cut == ["a👨‍👩‍👧", "b" + "e\u{301}", "界c", "d"])
        #expect(cut.joined() == mixed)

        // A tab is drawn to the next tab stop, up to 28 pt on, so it is counted as four cells: a row of tabs never
        // needs more room than its count, and nothing is replaced (the door keeps tabs; AUDIT-DESIGN D1).
        #expect(ApprovalTextLayout.Line.cells("\t") == 4)
        #expect(ApprovalTextLayout.Line.cells("a") == 1)
        #expect(ApprovalTextLayout.Line.cells("界") == 2)
        #expect(ApprovalTextLayout.Line(number: 1, text: "a\tb\tc").pieces(columns: 6) == ["a\tb", "\tc"])
        #expect(ApprovalTextLayout.Line(number: 1, text: "\t\t\t").pieces(columns: 9) == ["\t\t", "\t"])

        // Over many lines and widths: the pieces join back to the line, none is over the limit unless it is one
        // character wider than the limit itself, and the count is what visualLines says.
        let samples = ["", "x", String(repeating: "ab ", count: 40), "rm -rf /tmp/a<U+202E>gpj.exe", "界界界 echo 界", "🙂" + "z" + "🙂",
                       "if x;\tthen\techo\t界\tfi"]
        for text in samples {
            for columns in [1, 2, 3, 7, 40] {
                let pieces = ApprovalTextLayout.Line(number: 1, text: text).pieces(columns: columns)
                #expect(pieces.joined() == text)
                for piece in pieces {
                    let cells = piece.reduce(0) { $0 + ($1 == "\t" ? 4 : $1.unicodeScalars.allSatisfy(\.isASCII) ? 1 : 2) }
                    #expect(cells <= columns || piece.count == 1)
                }
                let layout = ApprovalTextLayout(detail: text, lines: 1, chars: text.count)
                #expect(layout.visualLines(columns: columns) == pieces.count)
            }
        }
    }
}
