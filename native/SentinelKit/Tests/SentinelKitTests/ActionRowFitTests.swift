import Foundation
import Testing
@testable import SentinelKit

/// Security review R2, finding 4: the exact action's rows were allowed to shrink to half size and then be cut with an
/// ellipsis, so a row wider than its column could lose characters he was asked to approve. Rows are now drawn whole
/// and measured; this is the rule that decides from the measurement. The source scan's `exact` check fails on any
/// `minimumScaleFactor`, `allowsTightening` or `truncationMode` in the app, so the old drawing cannot come back.
@Suite("Approval: rows of the exact action are never shrunk or cut (security review R2, finding 4)")
struct ActionRowFitTests {
    @Test("a row no wider than its column fits, rounding included")
    func fits() {
        #expect(ActionRowFit.judge(widest: 300, textWidth: 300, cell: 8, columns: 36) == .fits)
        #expect(ActionRowFit.judge(widest: 300.4, textWidth: 300, cell: 8, columns: 36) == .fits)
        #expect(ActionRowFit.judge(widest: 0, textWidth: 300, cell: 8, columns: 36) == .fits)
    }

    @Test("a row wider than its column cuts again with as many fewer cells as it overflows by, at least one")
    func shrinks() {
        // 3.25 cells over: four fewer.
        #expect(ActionRowFit.judge(widest: 326, textWidth: 300, cell: 8, columns: 36) == .shrink(by: 4))
        // A hair over the tolerance: one fewer.
        #expect(ActionRowFit.judge(widest: 300.6, textWidth: 300, cell: 8, columns: 36) == .shrink(by: 1))
        // Never below one cell per row.
        #expect(ActionRowFit.judge(widest: 9_000, textWidth: 300, cell: 8, columns: 5) == .shrink(by: 4))
    }

    @Test("at one cell per row a row still too wide cannot be drawn whole, and the gate stays closed")
    func cannotFit() {
        #expect(ActionRowFit.judge(widest: 40, textWidth: 30, cell: 8, columns: 1) == .cannotFit)
        #expect(ActionRowFit.judge(widest: 40, textWidth: 30, cell: 0, columns: 10) == .cannotFit)
        #expect(ActionRowFit.judge(widest: .infinity, textWidth: 30, cell: 8, columns: 10) == .cannotFit)
    }

    @Test("repeating the rule from any overflow reaches a fit or one cell per row: the loop always ends")
    func terminates() {
        // A model of the inset: rows of `columns` cells where every glyph is 1.3 cells wide.
        for start in 1...120 {
            var columns = start
            var steps = 0
            while true {
                let widest = Double(columns) * 1.3 * 8
                switch ActionRowFit.judge(widest: widest, textWidth: Double(start) * 8, cell: 8, columns: columns) {
                case .fits:
                    #expect(widest <= Double(start) * 8 + ActionRowFit.tolerance)
                case .shrink(let by):
                    #expect(by >= 1 && by < columns)
                    columns -= by
                    steps += 1
                    continue
                case .cannotFit:
                    #expect(columns == 1)
                }
                break
            }
            #expect(steps <= start)
        }
    }
}
