import Foundation
import Testing
@testable import SentinelKit

/// The transport never follows a redirect (security review R3, SECURITY.md S1). URLSession follows 3xx answers by
/// itself and carries the request's headers and body to the new address, so one 307 from the door's address would
/// send the static token and the message to an address the app never chose. The door never redirects.
@Suite("Net: redirects are refused (security review R3, S1)")
struct RedirectTests {
    @Test("the task delegate refuses every redirect, so nothing is sent to the new address")
    func refused() async {
        let catcher = MetricsCatcher()
        let session = URLSession(configuration: .ephemeral)
        defer { session.invalidateAndCancel() }
        // Never resumed: no request leaves.
        let task = session.dataTask(with: URL(string: "http://127.0.0.1:4899/stop")!)
        let moved = HTTPURLResponse(url: URL(string: "http://127.0.0.1:4899/stop")!, statusCode: 307, httpVersion: "HTTP/1.1",
                                    headerFields: ["location": "http://127.0.0.1:4898/catch"])!
        var next = URLRequest(url: URL(string: "http://127.0.0.1:4898/catch")!)
        next.setValue("token", forHTTPHeaderField: "x-hub-token")
        let followed = await catcher.urlSession(session, task: task, willPerformHTTPRedirection: moved, newRequest: next)
        #expect(followed == nil)
    }

    /// Run with `bun /tmp/opus-repair/redirect-probe.ts` listening and `SENTINEL_REDIRECT_PROBE=1`: a real 307 on
    /// loopback, answered by the transport the app uses.
    @Test("a real 307 is answered as it is, and the token never reaches the other port",
          .enabled(if: ProcessInfo.processInfo.environment["SENTINEL_REDIRECT_PROBE"] == "1"))
    func live() async throws {
        var request = URLRequest(url: URL(string: "http://127.0.0.1:4871/stop")!)
        request.httpMethod = "POST"
        request.setValue("canary-token-r3", forHTTPHeaderField: "x-hub-token")
        request.setValue("application/json", forHTTPHeaderField: "content-type")
        request.httpBody = Data(#"{"device":"iphone-test"}"#.utf8)
        let transport = URLSessionTransport()
        let trap = URLRequest(url: URL(string: "http://127.0.0.1:4872/seen")!)
        let before = String(decoding: try await transport.send(trap, maxBody: 4096).body, as: UTF8.self)
        let answer = try await transport.send(request, maxBody: 1 << 20)
        #expect(answer.status == 307)
        let after = String(decoding: try await transport.send(trap, maxBody: 4096).body, as: UTF8.self)
        #expect(after == before, "the trap saw \(before), then \(after)")
    }
}
