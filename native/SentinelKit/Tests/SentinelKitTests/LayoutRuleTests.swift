import Foundation
import Testing
@testable import SentinelKit

@Suite("Surface: layout at every width (ISC-155)")
struct LayoutRuleTests {
    @Test("two panes at 900 pt and up in regular width; 1100 at the accessibility sizes; compact is always one")
    func columns() {
        #expect(LayoutRule.columns(width: 899, regularWidth: true, accessibilityText: false) == .one)
        #expect(LayoutRule.columns(width: 900, regularWidth: true, accessibilityText: false) == .two)
        #expect(LayoutRule.columns(width: 1366, regularWidth: true, accessibilityText: false) == .two)
        #expect(LayoutRule.columns(width: 1400, regularWidth: false, accessibilityText: false) == .one)
        #expect(LayoutRule.columns(width: 1099, regularWidth: true, accessibilityText: true) == .one)
        #expect(LayoutRule.columns(width: 1100, regularWidth: true, accessibilityText: true) == .two)
        #expect(LayoutRule.columns(width: .nan, regularWidth: true, accessibilityText: false) == .one)
    }

    @Test("the leading column stays between 360 and 420; margins and the reading column")
    func sizes() {
        #expect(LayoutRule.leadingWidth(total: 900) == 384)
        #expect(LayoutRule.leadingWidth(total: 1366) == 420)
        #expect(LayoutRule.leadingWidth(total: 1100) == 385)
        #expect(LayoutRule.leadingRange.contains(LayoutRule.leadingWidth(total: 5000)))
        #expect(LayoutRule.margin(regularWidth: false) == 16)
        #expect(LayoutRule.margin(regularWidth: true) == 20)
        #expect(LayoutRule.readingWidth(pane: 1000, margin: 20) == 640)
        #expect(LayoutRule.readingWidth(pane: 402, margin: 16) == 370)
        #expect(LayoutRule.minimumHit == 44)
    }
}
