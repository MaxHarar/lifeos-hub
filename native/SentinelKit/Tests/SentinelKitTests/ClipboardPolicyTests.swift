import Foundation
import Testing
@testable import SentinelKit

@Suite("Surface: the clipboard (ISC-187)")
struct ClipboardPolicyTests {
    @Test("Copy Reply and Copy Action stay on this device and are cleared after 2 minutes")
    func items() {
        let now = Cards.t0
        let reply = ClipboardPolicy.reply("**Heard.**", now: now)
        #expect(reply.text == "**Heard.**")
        #expect(reply.localOnly)
        #expect(reply.expires == now.addingTimeInterval(120))
        let card = Cards.approval(id: 1, detail: "Run this command:\necho a\u{200B}b").approval!
        let action = ClipboardPolicy.action(card, now: now)
        #expect(action.text == "Run this command:\necho a<U+200B>b")
        #expect(action.localOnly)
        #expect(action.expires.timeIntervalSince(now) == ClipboardPolicy.lifetime)
    }
}
