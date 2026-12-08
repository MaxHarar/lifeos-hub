import Foundation
import SentinelKit
import Testing
@testable import Sentinel

/// The lock releases every piece of door data (SECURITY.md S11; security review R3). A link from a reply that waits
/// on its confirmation sheet is door data: before this fix it outlived the lock, and its sheet came back over the
/// surface on the next unlock.
@MainActor
struct SessionEndTests {
    @Test func aLinkWaitingForItsSheetIsReleasedWhenTheSessionEnds() {
        // No door address: this session never reaches the network.
        let session = AppSession(launchArguments: [])
        session.linkToConfirm = URL(string: "https://example.com/from-a-reply")
        session.endSession()
        #expect(session.linkToConfirm == nil)
        #expect(session.surface == nil && session.browserNote == nil && !session.statusOpen)
    }
}
