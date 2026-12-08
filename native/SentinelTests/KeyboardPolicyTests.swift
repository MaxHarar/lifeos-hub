import Foundation
import Testing
#if os(iOS)
import UIKit
#endif
@testable import Sentinel

/// Third-party keyboards are refused (ISC-189, SECURITY.md S22). The last case asks the delegate the system itself
/// asks, `UIApplication.shared.delegate`, which is SwiftUI's own; it must hand the question on to `AppDelegateIOS`.
@MainActor
struct KeyboardPolicyTests {
    #if os(iOS)
    @Test func thePolicyRefusesKeyboardsAndNothingElse() {
        #expect(KeyboardPolicy.allows(.keyboard) == false)
        #expect(KeyboardPolicy.allows(UIApplication.ExtensionPointIdentifier(rawValue: "com.example.other")) == true)
    }

    @Test func theAppDelegateRefusesKeyboards() {
        let delegate = AppDelegateIOS()
        #expect(delegate.application(UIApplication.shared, shouldAllowExtensionPointIdentifier: .keyboard) == false)
    }

    @Test func theRunningAppsDelegateRefusesKeyboards() throws {
        let delegate = try #require(UIApplication.shared.delegate)
        let answer = delegate.application?(UIApplication.shared, shouldAllowExtensionPointIdentifier: .keyboard)
        #expect(answer == false, "the system's question must reach AppDelegateIOS; got \(String(describing: answer))")
    }
    #else
    @Test func theMacHasNoPerAppKeyboardRefusal() {
        // macOS input methods are installed for the whole system, with no per-app refusal; the criterion is the
        // iPhone's and iPad's, and the harness runs this suite in the iPhone simulator.
        #expect(Bool(true))
    }
    #endif
}
