import Foundation
import Testing
@testable import SentinelKit

/// The strict reader every door answer passes through (PLAN § 2.3, § 15 "ContractTests", SECURITY.md S17).
@Suite("JSON reader")
struct JSONTests {
    @Test("reads well-formed documents of every kind")
    func readsDocuments() throws {
        let v = try JSON.parse(#"{"s":"a\"b\\c\n\u00e9\ud83d\ude00","n":-1.5e+3,"t":true,"f":false,"z":null,"a":[1,[2,{}]],"o":{}}"#)
        #expect(v["s"]?.stringValue == "a\"b\\c\né😀")
        #expect(v["n"] == .number(JSONNumber(text: "-1.5e+3", value: -1500)))
        #expect(v["t"] == .bool(true))
        #expect(v["z"] == .null)
        #expect(v["a"]?.arrayValue?.count == 2)
        if case .object(let o) = v { #expect(o.keys == ["s", "n", "t", "f", "z", "a", "o"]) } else { Issue.record("not an object") }
    }

    @Test("refuses what RFC 8259 does not allow", arguments: [
        "", " ", "{", "}", "[1,]", "{\"a\":1,}", "01", "-", "1.", ".5", "+1", "1e", "NaN", "Infinity", "-Infinity", "'a'",
        "{a:1}", "[1 2]", "{\"a\" 1}", "\"unterminated", "\"bad \\x escape\"", "\"\\u12\"", "// comment\n1", "1 2", "{} x",
        "tru", "nul", "[", "\"tab\there\"", "\"nl\nhere\"", "\u{FEFF}{}", "\"\\u0000\" \"x\"", "[1]]", "{\"a\":1}}",
    ])
    func refusesMalformed(text: String) {
        #expect(throws: DecodeFailure.self) { try JSON.parse(text) }
    }

    @Test("refuses a key given twice, at any depth (S17)")
    func refusesDuplicateKeys() {
        #expect(throws: DecodeFailure.self) { try JSON.parse(#"{"a":1,"a":2}"#) }
        #expect(throws: DecodeFailure.self) { try JSON.parse(#"{"x":[{"k":1,"k":1}]}"#) }
        // The same name in two objects is fine.
        #expect(throws: Never.self) { try JSON.parse(#"[{"k":1},{"k":2}]"#) }
    }

    @Test("a lone surrogate escape becomes U+FFFD, a pair becomes its character")
    func surrogates() throws {
        #expect(try JSON.parse(#""\ud800""#) == .string("\u{FFFD}"))
        #expect(try JSON.parse(#""\udc00x""#) == .string("\u{FFFD}x"))
        #expect(try JSON.parse(#""\ud83d\ude00""#) == .string("😀"))
    }

    @Test("depth past 32 is refused before it can exhaust the stack")
    func depth() throws {
        let ok = String(repeating: "[", count: 32) + String(repeating: "]", count: 32)
        #expect(throws: Never.self) { try JSON.parse(ok) }
        let deep = String(repeating: "[", count: 33) + String(repeating: "]", count: 33)
        #expect(throws: DecodeFailure.tooDeep) { try JSON.parse(deep) }
        let hostile = String(repeating: "[", count: 100_000)
        #expect(throws: DecodeFailure.self) { try JSON.parse(hostile) }
        // Brackets inside strings do not count.
        #expect(DepthGuard.depth(of: Data(utf8: #"{"a":"[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[[["}"#)) == 1)
    }

    @Test("a body over the byte limit is refused whole")
    func size() {
        let limits = JSONLimits(maxBytes: 16, maxDepth: 32, allowDuplicateKeys: false)
        #expect(throws: DecodeFailure.tooLarge) { try JSON.parse(#"{"a":"0123456789abcdef"}"#, limits: limits) }
        #expect(throws: Never.self) { try JSON.parse(#"{"a":1}"#, limits: limits) }
    }

    @Test("a number beyond a double reads as infinity, which canonical text prints as null, like the door")
    func hugeNumbers() throws {
        let v = try JSON.parse("1e400")
        guard case .number(let n) = v else { Issue.record("not a number"); return }
        #expect(n.value == .infinity)
        #expect(Canonical.text(v) == "null")
    }

    @Test("random values survive a print and a read unchanged (2,000 cases)")
    func roundTrip() throws {
        var rng = SplitMix64(seed: 0x5E17)
        for _ in 0..<2_000 {
            let value = RandomJSON.value(depth: 0, rng: &rng)
            let text = Canonical.text(value)
            let back = try JSON.parse(text)
            #expect(Canonical.text(back) == text)
        }
    }
}

/// Random JSON for property tests.
enum RandomJSON {
    static let keys = ["a", "b", "A", "é", "😀", "𐀀", "\u{FFFF}", "", "k k", "line\nbreak", "q\"", "\\", "\u{2028}", "\u{202E}"]
    static let numbers: [Double] = [0, -0.0, 1, -1, 0.1, 1e21, 1e-7, 5e-324, 1.7976931348623157e308, 1.2345678901234568e20, 9007199254740992, 4.35, 1 / 3]

    static func string(rng: inout SplitMix64) -> String {
        var s = ""
        for _ in 0..<Int.random(in: 0...12, using: &rng) {
            let r = Int.random(in: 0..<100, using: &rng)
            let value: UInt32
            switch r {
            case 0..<55: value = UInt32.random(in: 0x20...0x7E, using: &rng)
            case 55..<65: value = UInt32.random(in: 0...0x1F, using: &rng)
            case 65..<85: value = UInt32.random(in: 0xA0...0xD7FF, using: &rng)
            case 85..<92: value = [0x2028, 0x2029, 0x202E, 0x200B, 0xFEFF, 0xFE0F][Int.random(in: 0..<6, using: &rng)]
            default: value = UInt32.random(in: 0x10000...0x1FFFF, using: &rng)
            }
            s.unicodeScalars.append(Unicode.Scalar(value)!)
        }
        return s
    }

    static func number(rng: inout SplitMix64) -> Double {
        switch Int.random(in: 0..<3, using: &rng) {
        case 0: return numbers[Int.random(in: 0..<numbers.count, using: &rng)]
        case 1: return Double(Int.random(in: -(1 << 53)...(1 << 53), using: &rng))
        default: return Double.random(in: -1...1, using: &rng) * pow(10, Double(Int.random(in: -30...30, using: &rng)))
        }
    }

    static func value(depth: Int, rng: inout SplitMix64) -> JSONValue {
        let r = Int.random(in: 0..<100, using: &rng)
        if depth < 4 && r < 20 {
            var keys: [String] = []
            var values: [String: JSONValue] = [:]
            for _ in 0..<Int.random(in: 0...4, using: &rng) {
                let k = Bool.random(using: &rng) ? self.keys[Int.random(in: 0..<self.keys.count, using: &rng)] : string(rng: &rng)
                if values[k] == nil { keys.append(k) }
                values[k] = value(depth: depth + 1, rng: &rng)
            }
            return .object(JSONObject(keys: keys, values: values))
        }
        if depth < 4 && r < 32 {
            return .array((0..<Int.random(in: 0...4, using: &rng)).map { _ in value(depth: depth + 1, rng: &rng) })
        }
        if r < 60 { return .string(string(rng: &rng)) }
        if r < 85 {
            let n = number(rng: &rng)
            return .number(JSONNumber(text: Canonical.number(n), value: n))
        }
        if r < 95 { return .bool(Bool.random(using: &rng)) }
        return .null
    }
}
