// snapshot-check.swift: reads each image given (an app-switcher snapshot the system saved, or a reference capture)
// with ImageIO, and prints one JSON line per image: whether it decoded, its size, the share of its pixels within 10
// levels per channel of the cover's ground (light #F6F7FA or dark #0B0F17, Assets.xcassets/Ground), and every piece of
// text Vision's accurate recogniser reads in it. Used by container-canary.ts (ISC-175): the cover is the ground and the
// mark with no words, so a snapshot of the cover is nearly all ground and holds no text.
//
//   xcrun swift native/tools/lib/snapshot-check.swift <image>...
import CoreGraphics
import Foundation
import ImageIO
import Vision

struct Ground {
    let name: String
    let rgb: (Int, Int, Int)
}

let grounds = [Ground(name: "light", rgb: (0xF6, 0xF7, 0xFA)), Ground(name: "dark", rgb: (0x0B, 0x0F, 0x17))]
let tolerance = 10

func decode(_ path: String) -> CGImage? {
    guard let source = CGImageSourceCreateWithURL(URL(fileURLWithPath: path) as CFURL, nil) else { return nil }
    return CGImageSourceCreateImageAtIndex(source, 0, nil)
}

/// The share of pixels near each ground, measured on a copy at most 600 pixels on its long side.
func groundShares(_ image: CGImage) -> [String: Double] {
    let scale = min(1.0, 600.0 / Double(max(image.width, image.height)))
    let width = max(1, Int(Double(image.width) * scale))
    let height = max(1, Int(Double(image.height) * scale))
    var pixels = [UInt8](repeating: 0, count: width * height * 4)
    let drawn = pixels.withUnsafeMutableBytes { buffer -> Bool in
        guard let context = CGContext(
            data: buffer.baseAddress, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width * 4,
            space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ) else { return false }
        context.interpolationQuality = .none
        context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
        return true
    }
    guard drawn else { return [:] }
    var counts = [String: Int]()
    for i in stride(from: 0, to: pixels.count, by: 4) {
        let r = Int(pixels[i]), g = Int(pixels[i + 1]), b = Int(pixels[i + 2])
        for ground in grounds where abs(r - ground.rgb.0) <= tolerance && abs(g - ground.rgb.1) <= tolerance && abs(b - ground.rgb.2) <= tolerance {
            counts[ground.name, default: 0] += 1
        }
    }
    let total = Double(width * height)
    return Dictionary(uniqueKeysWithValues: grounds.map { ($0.name, Double(counts[$0.name, default: 0]) / total) })
}

func texts(_ image: CGImage) -> [String] {
    let request = VNRecognizeTextRequest()
    request.recognitionLevel = .accurate
    request.usesLanguageCorrection = false
    request.minimumTextHeight = 0.005
    do {
        try VNImageRequestHandler(cgImage: image, options: [:]).perform([request])
    } catch {
        return ["(recognition failed: \(error.localizedDescription))"]
    }
    return (request.results ?? []).compactMap { $0.topCandidates(1).first?.string }
}

guard CommandLine.arguments.count >= 2 else {
    FileHandle.standardError.write(Data("usage: snapshot-check.swift <image>...\n".utf8))
    exit(2)
}
for path in CommandLine.arguments.dropFirst() {
    var line: [String: Any] = ["path": path]
    if let image = decode(path) {
        line["decoded"] = true
        line["width"] = image.width
        line["height"] = image.height
        line["ground"] = groundShares(image)
        line["texts"] = texts(image)
    } else {
        line["decoded"] = false
    }
    let data = try JSONSerialization.data(withJSONObject: line, options: [.sortedKeys])
    print(String(decoding: data, as: UTF8.self))
}
