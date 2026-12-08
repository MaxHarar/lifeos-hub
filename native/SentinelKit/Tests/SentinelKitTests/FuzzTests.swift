import Foundation
import Testing
@testable import SentinelKit

/// Hostile bytes through every decoder (PLAN § 15, Hardening's property-test thinking). The property is the same
/// for each: whatever arrives, the decoder returns a value or a refusal, never a crash, a hang or a card built from
/// a reserved name. A crash fails the run; the counts prove every case was decoded.
@Suite("Decoder fuzz")
struct FuzzTests {
    /// The recorded door answers, as seeds for mutation.
    static func seeds() throws -> [Data] {
        let names = try Fixture.names(withSuffix: ".json").filter { !$0.contains("parity") } + Fixture.names(withSuffix: ".ndjson")
        return try names.flatMap { name -> [Data] in
            name.hasSuffix(".ndjson") ? try Fixture.lines(name) : [try Fixture.data(name)]
        }
    }

    static let splices: [String] = [
        "\"approval_ui\"", "\"lock\"", "{\"kind\":\"setup\"}", "\"\\u0000\"", "\"\\ud800\"", "[[[[[[[[[[", "}}}}", "1e999", "-0",
        "\"\u{202E}\"", "null", "{\"a\":1,\"a\":2}", "\"javascript:alert(1)\"", String(repeating: "9", count: 400), "\"<script>\"",
    ]

    static func mutate(_ seed: Data, rng: inout SplitMix64) -> Data {
        var bytes = [UInt8](seed)
        let edits = Int.random(in: 1...4, using: &rng)
        for _ in 0..<edits {
            guard !bytes.isEmpty else { bytes = [UInt8](splices[0].utf8); continue }
            let at = Int.random(in: 0..<bytes.count, using: &rng)
            switch Int.random(in: 0..<6, using: &rng) {
            case 0: bytes[at] = UInt8.random(in: 0...255, using: &rng)
            case 1: bytes.remove(at: at)
            case 2: bytes.insert(UInt8.random(in: 0x20...0x7E, using: &rng), at: at)
            case 3: bytes.insert(contentsOf: Array(splices[Int.random(in: 0..<splices.count, using: &rng)].utf8), at: at)
            case 4: bytes = Array(bytes[..<at])
            default:
                let end = min(bytes.count, at + Int.random(in: 1...16, using: &rng))
                bytes.insert(contentsOf: bytes[at..<end], at: at)
            }
        }
        return Data(bytes)
    }

    @Test("10,000 mutated door answers: every decoder answers with a value or a refusal")
    func mutatedAnswers() throws {
        let seeds = try Self.seeds()
        #expect(seeds.count > 40)
        var rng = SplitMix64(seed: 0xF022)
        var decoded = 0, refused = 0
        for i in 0..<10_000 {
            let data = Self.mutate(seeds[i % seeds.count], rng: &rng)
            switch Self.decodeEverything(data) {
            case true: decoded += 1
            case false: refused += 1
            }
        }
        #expect(decoded + refused == 10_000)
        #expect(refused > 1_000, "mutations should break most documents")
    }

    @Test("10,000 random byte strings: no crash, and nothing random decodes as a card")
    func randomBytes() {
        var rng = SplitMix64(seed: 0xB17E)
        for _ in 0..<10_000 {
            let n = Int.random(in: 0...256, using: &rng)
            let data = Data((0..<n).map { _ in UInt8.random(in: 0...255, using: &rng) })
            _ = Self.decodeEverything(data)
            if let feed = try? CatalogDecoder.feed(data, questionsOn: true) { #expect(feed.items.isEmpty) }
        }
    }

    @Test("a reserved name anywhere in a mutated item never yields a card of a known kind")
    func reservedNamesNeverBecomeCards() throws {
        var rng = SplitMix64(seed: 0x5AFE)
        let feed = try Fixture.data("feed-approval.json")
        for i in 0..<2_000 {
            let name = Array(Reserved.names).sorted()[i % Reserved.names.count]
            var text = String(decoding: feed, as: UTF8.self)
            switch Int.random(in: 0..<3, using: &rng) {
            case 0: text = text.replacingOccurrences(of: "\"kind\":\"approval\"", with: "\"kind\":\"\(name)\"")
            case 1: text = text.replacingOccurrences(of: "\"title\":", with: "\"\(name)\":1,\"title\":")
            default: text = text.replacingOccurrences(of: "\"tool\":", with: "\"\(name.uppercased().replacingOccurrences(of: "_", with: "-"))\":{},\"tool\":")
            }
            guard let decoded = try? CatalogDecoder.feed(Data(utf8: text), questionsOn: true) else { continue }
            for item in decoded.items {
                #expect(item.kind.isUnknown, "a reserved name decoded as \(item.kind)")
                #expect(item.approval == nil)
            }
        }
    }

    /// Runs the data through every decoder the app has. True when at least one produced a value.
    static func decodeEverything(_ data: Data) -> Bool {
        var any = false
        if let json = try? JSON.parse(data) {
            any = true
            _ = try? Health(json: json)
            _ = try? SessionToken(json: json)
            _ = try? PasskeyState(json: json)
            _ = try? ThreadPage(json: json)
            _ = try? CatalogDecoder.feed(json: json, questionsOn: true)
            _ = try? CatalogDecoder.feed(json: json, questionsOn: false)
            _ = Reserved.firstUse(in: json)
            _ = Canonical.text(json)
        }
        let event = StreamEvent.decode(line: data)
        if case .malformed = event {} else { any = true }
        _ = DoorRefusal.decode(status: 400, body: data)
        let text = String(decoding: data, as: UTF8.self)
        _ = Markdown.parse(text)
        _ = VisibleText.exact(text)
        _ = Canonical.verify(text)
        return any
    }
}
