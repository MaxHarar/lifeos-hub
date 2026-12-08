// swift-tools-version: 6.2
// SentinelKit: everything in the Sentinel app that is not a view (native/PLAN.md § 3).
// No dependencies. Swift 6 language mode. The library keeps the nonisolated default (SE-0466);
// the app target sets MainActor isolation for its views.
import PackageDescription

let package = Package(
    name: "SentinelKit",
    platforms: [.iOS("26.0"), .macOS("26.0")],
    products: [
        .library(name: "SentinelKit", targets: ["SentinelKit"]),
    ],
    targets: [
        .target(
            name: "SentinelKit",
            swiftSettings: [.swiftLanguageMode(.v6)]
        ),
        .testTarget(
            name: "SentinelKitTests",
            dependencies: ["SentinelKit"],
            resources: [.copy("Fixtures")],
            swiftSettings: [.swiftLanguageMode(.v6)]
        ),
    ]
)
