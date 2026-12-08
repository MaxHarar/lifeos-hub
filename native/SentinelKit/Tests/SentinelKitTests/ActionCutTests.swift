import Foundation
import Testing
@testable import SentinelKit

/// Round 3, R3-3: the dev door's wide action drew an empty inset on iPhone, with "0 more lines" and Read the Whole
/// Action where Deny and Approve belonged. Two faults: the inset cleared the row widths it had measured whenever its
/// width changed, which could happen after the rows had reported them, and nothing made them report again, so the
/// inset waited, clear, for good; and the preview was the first 8 real lines, so a 4-line action that wraps to 13 rows
/// showed all 13 and said "0 more lines". `ActionCut` now works the plan out afresh from widths that are never cleared,
/// and the preview is the first 8 rows on screen. The walk's ink check (ShotTests `inkDrawn`) reads the screen for the
/// first fault, which only shows there.
@Suite("Approval: how the exact action is cut and how much of it a card shows (R3-3)")
struct ActionCutTests {
    /// The dev door's wide action (`deploy/dev.ts` WIDE_COMMAND) as the door sends it: the joiners and the variation
    /// selector already tokens.
    static let wide: ApprovalTextLayout = {
        let family = "\u{1F469}<U+200D>\u{1F469}<U+200D>\u{1F467}<U+200D>\u{1F466}"
        let coder = "\u{1F9D1}\u{1F3FD}<U+200D>\u{1F4BB}"
        let flag = "\u{1F3F3}<U+FE0F><U+200D>\u{1F308}"
        let detail = [
            "Run this command:",
            "echo \u{6f22}\u{5b57}\u{3068}\u{304b}\u{306a}\u{3092}\u{4e26}\u{3079}\u{305f}\u{884c}\u{306f}\u{4e00}\u{6587}\u{5b57}\u{304c}\u{4e8c}\u{5217}\u{5206}\u{306e}\u{5e45}\u{3092}\u{53d6}\u{308b}\u{306e}\u{3067}\u{5217}\u{306e}\u{6570}\u{3067}\u{5207}\u{308b}\u{3068}\u{306f}\u{307f}\u{51fa}\u{3059}",
            "printf '\(family) \(coder) \(flag) \(family) \(coder) \(flag) \(family)' > /tmp/dev-wide",
            "echo e\u{0301}e\u{0301}e\u{0301} a\u{0308}a\u{0308} then rm -rf /tmp/dev-wide-the-last-word-of-this-row-must-stay-visible",
        ].joined(separator: "\n")
        return ApprovalTextLayout(detail: detail, lines: 4, chars: 215)
    }()

    /// The iPhone 17 Pro at the default text size, as the round 3 probe measured it: a 295.9 pt text column and an
    /// 8.067 pt cell, so 35 cells per row.
    static let phone = (columns: 35, textWidth: 295.9, cell: 8.067)

    /// A stand-in for the text system: a CJK character 1.57 cells wide and an emoji 2.36, as SF Mono's fallbacks
    /// measured at 13 pt on this Mac; everything else one cell.
    static func drawnWidth(_ pieces: [String], cell: Double) -> Double {
        pieces.map { piece in
            piece.reduce(0.0) { sum, character in
                let scalar = character.unicodeScalars.first!.value
                let cells: Double = scalar >= 0x1F000 ? 2.36 : (0x3000...0x9FFF).contains(scalar) ? 1.57 : 1
                return sum + cells * cell
            }
        }.max() ?? 0
    }

    /// The inset and the text system in a loop: each round the plan is worked out from the widths filed so far, and
    /// `reports` picks which of its not yet measured lines report a width this round (at least one does). Returns every
    /// plan, the last one settled.
    static func run(_ layout: ApprovalTextLayout, columns: Int, textWidth: Double, cell: Double, allowsPreview: Bool = true,
                    reports: ([ActionCut.Shown]) -> [ActionCut.Shown] = { $0 }) throws -> [ActionCut.Plan] {
        var drawn: [[String]: Double] = [:]
        var plans: [ActionCut.Plan] = []
        for _ in 0..<400 {
            let plan = try #require(ActionCut.plan(layout: layout, columns: columns, textWidth: textWidth, cell: cell,
                                                   allowsPreview: allowsPreview) { drawn[$0.pieces] })
            plans.append(plan)
            if plan.fit != nil { return plans }
            let waiting = plan.shown.filter { drawn[$0.pieces] == nil }
            let reporting = reports(waiting)
            for line in reporting.isEmpty ? Array(waiting.prefix(1)) : reporting {
                drawn[line.pieces] = drawnWidth(line.pieces, cell: cell)
            }
        }
        Issue.record("the plan never settled")
        return plans
    }

    @Test("the wide action on the iPhone: 13 rows, so its first 8 and where they stop, never \"0 more lines\"")
    func widePreview() throws {
        let layout = Self.wide
        #expect(layout.visualLines(columns: Self.phone.columns) == 13)
        let plans = try Self.run(layout, columns: Self.phone.columns, textWidth: Self.phone.textWidth, cell: Self.phone.cell)
        let plan = try #require(plans.last)
        #expect(plan.form == .preview)
        #expect(plan.fit == .fits)
        #expect(plan.shown.reduce(0) { $0 + $1.pieces.count } == ApprovalTextLayout.previewCount)
        #expect(plan.shown.map(\.line.number) == [1, 2, 3])
        #expect(plan.shown.last?.continues == true)
        #expect(plan.moreText == "Line 3 continues, then 1 more line")
        // Every plan on the way is a preview: 13 rows by count means long before anything is drawn.
        #expect(plans.allSatisfy { $0.form == .preview })
    }

    @Test("the wide action in its task: every row whole, the last word on screen")
    func wideTask() throws {
        let plans = try Self.run(Self.wide, columns: Self.phone.columns, textWidth: Self.phone.textWidth,
                                 cell: Self.phone.cell, allowsPreview: false)
        let plan = try #require(plans.last)
        #expect(plan.form == .whole)
        #expect(plan.fit == .fits)
        #expect(plan.shown.count == 4)
        #expect(plan.shown.allSatisfy { !$0.continues })
        #expect(plan.shown.map(\.text) == Self.wide.lines.map(\.text))
        let widest = plan.shown.map { Self.drawnWidth($0.pieces, cell: Self.phone.cell) }.max() ?? 0
        #expect(widest <= Self.phone.textWidth + ActionRowFit.tolerance)
        #expect(plan.shown.last?.text.hasSuffix("must-stay-visible") == true)
    }

    @Test("rows that report in any order and in any number still settle: no width is waited on twice")
    func settlesWhateverTheOrder() throws {
        var seed: UInt64 = 0x5EED
        func next() -> UInt64 {
            seed = seed &* 6364136223846793005 &+ 1442695040888963407
            return seed >> 33
        }
        for _ in 0..<60 {
            let plans = try Self.run(Self.wide, columns: Self.phone.columns, textWidth: Self.phone.textWidth,
                                     cell: Self.phone.cell, allowsPreview: next() % 2 == 0) { waiting in
                waiting.filter { _ in next() % 3 == 0 }
            }
            let plan = try #require(plans.last)
            #expect(plan.fit == .fits)
        }
    }

    @Test("a card that fits in 12 rows by count but not once its rows are measured goes to the preview once, and stays")
    func goesLongOnce() throws {
        // Nine short lines, then a line of 40 emoji: 9 + 3 = 12 rows at 30 cells by count. Drawn 2.36 cells wide, a
        // row of 15 emoji overflows its column, the rows are cut again at 26 cells, and the emoji line takes 4 rows.
        let detail = (1...9).map { "echo \($0)" }.joined(separator: "\n") + "\n" + String(repeating: "\u{1F600}", count: 40)
        let layout = ApprovalTextLayout(detail: detail, lines: 10, chars: 9 * 6 + 40)
        let cell = 8.0
        let textWidth = 31.5 * cell
        #expect(layout.visualLines(columns: 30) == ApprovalTextLayout.shortLimit)
        #expect(layout.visualLines(columns: 26) == ApprovalTextLayout.shortLimit + 1)
        let plans = try Self.run(layout, columns: 30, textWidth: textWidth, cell: cell)
        let forms = plans.map(\.form)
        #expect(forms.first == .whole)
        #expect(forms.last == .preview)
        let firstPreview = try #require(forms.firstIndex(of: .preview))
        #expect(forms[firstPreview...].allSatisfy { $0 == .preview }, "never back to whole: \(forms)")
        #expect(plans.last?.fit == .fits)
        #expect(plans.last?.moreText == "2 more lines")
    }

    @Test("a long action's preview always says what it leaves out, and never \"0 more lines\"")
    func moreTextNeverEmpty() {
        let lengths = [0, 1, 7, 17, 35, 36, 70, 140, 400]
        for count in 1...14 {
            for columns in [1, 2, 7, 12, 35, 60] {
                for shift in 0..<lengths.count {
                    let lines = (0..<count).map { String(repeating: "x", count: lengths[($0 + shift) % lengths.count]) }
                    let layout = ApprovalTextLayout(detail: lines.joined(separator: "\n"), lines: count, chars: 0)
                    guard !layout.isShort(columns: columns) else { continue }
                    let preview = ActionCut.preview(layout, columns: columns)
                    #expect(preview.shown.reduce(0) { $0 + $1.pieces.count } == ApprovalTextLayout.previewCount)
                    #expect(!preview.moreText.isEmpty)
                    #expect(!preview.moreText.hasPrefix("0 "))
                    #expect(!preview.moreText.contains(" 0 more"))
                }
            }
        }
    }

    @Test("a long second line: the preview shows its start, then says it continues")
    func longSecondLine() {
        let layout = ApprovalTextLayout(detail: "Run this command:\n" + String(repeating: "x", count: 2_000), lines: 2, chars: 2_018)
        let preview = ActionCut.preview(layout, columns: 35)
        #expect(preview.shown.count == 2)
        #expect(preview.shown[0].pieces == ["Run this command:"])
        #expect(preview.shown[1].pieces.count == 7)
        #expect(preview.shown[1].continues)
        #expect(preview.moreText == "Line 2 continues")
    }

    @Test("a preview that ends where a line ends counts the real lines left, as the counts above it do")
    func endsOnALine() {
        let layout = ApprovalTextLayout(detail: (1...44).map { "echo line \($0)" }.joined(separator: "\n"), lines: 44, chars: 0)
        let preview = ActionCut.preview(layout, columns: 35)
        #expect(preview.shown.map(\.line.number) == Array(1...8))
        #expect(preview.moreText == "36 more lines")
        let one = ApprovalTextLayout(detail: (1...9).map { "line \($0)" }.joined(separator: "\n") + "\n" + String(repeating: "y", count: 200), lines: 10, chars: 0)
        #expect(ActionCut.preview(one, columns: 35).moreText == "2 more lines")
    }

    @Test("the task shows a long action whole; nothing is planned before the inset has measured itself")
    func taskAndUnmeasured() throws {
        let tall = ApprovalTextLayout(detail: (1...44).map { "echo line \($0)" }.joined(separator: "\n"), lines: 44, chars: 0)
        let plans = try Self.run(tall, columns: 35, textWidth: 290, cell: 8, allowsPreview: false)
        #expect(plans.last?.form == .whole)
        #expect(plans.last?.shown.count == 44)
        #expect(ActionCut.plan(layout: tall, columns: 0, textWidth: 0, cell: 0, allowsPreview: true) { _ in 1 } == nil)
        #expect(ActionCut.summary(tall, estimatedColumns: 35) == .init(form: .preview, moreText: "36 more lines"))
        let short = ApprovalTextLayout(detail: "Run this command:\ntouch /tmp/dev-approved", lines: 2, chars: 41)
        #expect(ActionCut.summary(short, estimatedColumns: 35) == .init(form: .whole, moreText: ""))
        // A card not yet measured assumes one cell per row, which only ever chooses the preview.
        #expect(ActionCut.summary(short, estimatedColumns: 0).form == .preview)
    }

    @Test("a row no cut can fit is shown, and the end never counts: the plan settles on one cell per row")
    func cannotFit() throws {
        let layout = ApprovalTextLayout(detail: "\u{1F600}", lines: 1, chars: 1)
        let plans = try Self.run(layout, columns: 3, textWidth: 10, cell: 8, allowsPreview: false)
        #expect(plans.last?.fit == .cannotFit)
        #expect(plans.last?.columns == 1)
        #expect(plans.last?.rowsFit == false)
    }
}
