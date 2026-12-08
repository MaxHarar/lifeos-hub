// window-bounds.swift: prints, as JSON, the bounds of every on-screen, layer-0 window a process owns, read from the
// window server with CGWindowListCopyWindowInfo. Bounds and owner need no Screen Recording permission; window titles
// would, and are not read. Used by harness.ts mac-window (ISC-158).
//
//   xcrun swift native/tools/lib/window-bounds.swift <pid>
import CoreGraphics
import Foundation

guard CommandLine.arguments.count == 2, let pid = Int(CommandLine.arguments[1]) else {
    FileHandle.standardError.write(Data("usage: window-bounds.swift <pid>\n".utf8))
    exit(2)
}
// While the screen is locked no window of any app is on screen, so the answer would be empty for a reason that has
// nothing to do with the app: say so, with its own exit status, instead.
let session = CGSessionCopyCurrentDictionary() as? [String: Any] ?? [:]
if (session["CGSSessionScreenIsLocked"] as? NSNumber)?.boolValue == true {
    FileHandle.standardError.write(Data("the screen is locked: no window is on screen until it is unlocked\n".utf8))
    exit(3)
}
let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
var windows: [[String: Double]] = []
for info in list {
    guard (info[kCGWindowOwnerPID as String] as? Int) == pid, (info[kCGWindowLayer as String] as? Int) == 0,
          let bounds = info[kCGWindowBounds as String] as? [String: Double] else { continue }
    var entry = bounds
    entry["id"] = Double(info[kCGWindowNumber as String] as? Int ?? 0)
    windows.append(entry)
}
let data = try JSONSerialization.data(withJSONObject: windows, options: [.sortedKeys])
print(String(decoding: data, as: UTF8.self))
