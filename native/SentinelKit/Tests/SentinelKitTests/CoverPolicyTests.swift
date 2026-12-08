import Foundation
import Testing
@testable import SentinelKit

@Suite("Surface: the cover (ISC-188)")
struct CoverPolicyTests {
    @Test("not active means the cover; active and captured means the sentence; active alone shows the app")
    func cover() {
        #expect(CoverPolicy.cover(phase: .inactive, captured: false) == .plain)
        #expect(CoverPolicy.cover(phase: .background, captured: true) == .plain)
        #expect(CoverPolicy.cover(phase: .active, captured: true) == .captured)
        #expect(CoverPolicy.cover(phase: .active, captured: false) == .none)
        #expect(CoverPolicy.capturedWords == "Hidden while this screen is recorded or mirrored.")
    }

    /// Security review R2, finding 3: the sheets asked with the scene alone, the root with the app's activity too, so a
    /// sheet over a covered root on the Mac (a window is `.active` behind another app) stayed readable. One call now
    /// takes both, and it is the only one the app can reach.
    @Test("a window behind another app is covered whatever its scene says, for the root and every sheet alike",
          arguments: [CoverPolicy.Phase.active, .inactive, .background], [false, true])
    func appActivityDecides(scene: CoverPolicy.Phase, captured: Bool) {
        #expect(CoverPolicy.cover(scene: scene, appActive: false, captured: captured) == .plain)
        #expect(CoverPolicy.cover(scene: scene, appActive: true, captured: captured)
                == CoverPolicy.cover(phase: scene, captured: captured))
    }
}
