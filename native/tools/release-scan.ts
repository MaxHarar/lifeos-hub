/**
 * release-scan.ts: proves what a build of the app contains (native PLAN § 13, § 17; ISC-131, ISC-173, ISC-189,
 * ISC-190, ISC-192, ISC-193, ISC-209, ISC-211, ISC-214).
 *
 *   bun native/tools/release-scan.ts                      every check, on Release for a generic iPhone (no signing)
 *                                                         and the Mac (ad hoc)
 *   bun native/tools/release-scan.ts --config Debug       the same checks on Debug builds of both
 *   bun native/tools/release-scan.ts --only a,b           only the named checks, on the same two builds:
 *                                                         core, third-party, isolation, push, mac-signing, manifest
 *   bun native/tools/release-scan.ts --archive <path>     every check on an .xcarchive Max made with his team, before
 *                                                         upload or notarization; team identifiers are allowed, any
 *                                                         other entitlement the approved list does not know fails
 *   bun native/tools/release-scan.ts --archive-self-test  archives the Mac app here (ad hoc), re-signs one copy with the
 *                                                         approved entitlements (must pass) and one with an extra
 *                                                         entitlement (must fail)
 *
 * The modes beyond core:
 * - third-party (ISC-131): no remote package in the project or the package; nothing in Frameworks/ or PlugIns/; no
 *   framework, dylib, bundle or extension anywhere in the app; every library the executables link is Apple's.
 * - isolation (ISC-189): no URL types, document types, NSExtension, app group, App Intents metadata or extension.
 * - push (ISC-190): no aps-environment entitlement, no remote-notification background mode, and neither the sources
 *   nor the executables name registerForRemoteNotifications.
 * - mac-signing (ISC-192): the Mac app has the hardened runtime flag, the sandbox, no get-task-allow, and entitlements
 *   equal to SECURITY.md S24's list, which the Config file must equal too.
 * - manifest (ISC-193): PrivacyInfo.xcprivacy in both bundles, exactly UserDefaults with CA92.1, no tracking, no
 *   collected data; the executables import no other required-reason API (Apple's lists: system boot time, file
 *   timestamps, disk space, active keyboards); ITSAppUsesNonExemptEncryption is false.
 *
 * Checks on each bundle:
 * - Info.plist: no CFBundleURLTypes; ITSAppUsesNonExemptEncryption is false; a Face ID usage string; in Release no
 *   NSAppTransportSecurity at all, in Debug only NSAllowsLocalNetworking.
 * - Every Mach-O file: none of the refused strings. Release refuses the loopback and test strings; Debug refuses the
 *   hub's name; both refuse MemoryKeyStore. In Release the https hosts are exactly the hub; in Debug there are none.
 * - Entitlements equal the approved list (Debug may add get-task-allow, which Xcode adds for the debugger).
 * - Frameworks/ and PlugIns/ hold nothing.
 *
 * Why it decodes instructions. An optimised Swift build keeps a string of 15 bytes or fewer as a "small string" whose
 * bytes live inside the instructions that load it (arm64 mov and movk, 16 bits at a time; x86-64 movabs), so `strings`
 * and a byte search cannot see "127.0.0.1" or "-SentinelDoor" there (measured 2026-12-06 with swiftc -O). The scan
 * rebuilds the 64-bit constants those instructions load and looks for each refused string's first eight bytes
 * among them, as well as searching the raw bytes. Before it trusts a clean result it proves itself: it compiles a
 * probe that uses every refused string the way the app's Debug code does, optimised, for arm64 and x86-64, and every
 * string must be found there. If one is not, the scan fails: it could not have seen that string in the app either.
 *
 * SENTINEL_SCAN_DERIVED_DATA picks the derived data folder (default: a folder in the system temporary directory).
 */
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HUB } from "./lib/local-door";

const NATIVE = join(HUB, "native");
const DERIVED = process.env.SENTINEL_SCAN_DERIVED_DATA || join(tmpdir(), "sentinel-scan-dd");
const BUILD_LIMIT_MS = 30 * 60_000;
const HUB_HOST = "hub.example.ts.net:8443";

type Config = "Release" | "Debug";
const LOOPBACK = ["localhost", "127.0.0.1", "100.64.0.7", ":8787", ":8788", "-SentinelDoor", "-SentinelTestUnlock"];
function refused(config: Config): string[] {
  return config === "Release" ? [...LOOPBACK, "MemoryKeyStore"] : ["hub.example.ts.net", "MemoryKeyStore"];
}

// MARK: Constants loaded by instructions

/** Every 64-bit constant the disassembly loads into a register, as it stands after each instruction. */
export function loadedConstants(disassembly: string): Set<bigint> {
  const out = new Set<bigint>();
  const regs = new Map<string, bigint>();
  const mask = (1n << 64n) - 1n;
  for (const line of disassembly.split("\n")) {
    // arm64: mov xN, #V (movz, movn and orr aliases print the whole value); movk xN, #V, lsl #S.
    let m = /\bmov\s+([xw]\d+),\s*#(-?0x[0-9a-f]+|-?\d+)\s*$/i.exec(line);
    if (m) {
      const v = BigInt.asUintN(64, BigInt(m[2]!.startsWith("-") ? -BigInt(m[2]!.slice(1)) : BigInt(m[2]!)));
      const reg = m[1]!.slice(1);
      regs.set(reg, v);
      out.add(v);
      continue;
    }
    m = /\bmovk\s+([xw]\d+),\s*#(0x[0-9a-f]+|\d+)(?:,\s*lsl\s*#(\d+))?\s*$/i.exec(line);
    if (m) {
      const reg = m[1]!.slice(1);
      const shift = BigInt(m[3] ?? "0");
      const v = ((regs.get(reg) ?? 0n) & ~(0xffffn << shift) & mask) | (BigInt(m[2]!) << shift);
      regs.set(reg, v);
      out.add(v);
      continue;
    }
    // x86-64 (AT&T syntax): movabsq $V, %reg and movq/movl $V, %reg.
    m = /\bmov(?:abs)?[ql]?\s+\$(-?0x[0-9a-f]+|-?\d+),\s*%\w+/i.exec(line);
    if (m) out.add(BigInt.asUintN(64, m[1]!.startsWith("-") ? -BigInt(m[1]!.slice(1)) : BigInt(m[1]!)));
  }
  return out;
}

/** A string's first eight UTF-8 bytes as the little-endian word a small string's first register holds. */
function firstWord(s: string): bigint {
  const bytes = new TextEncoder().encode(s).slice(0, 8);
  let v = 0n;
  bytes.forEach((b, i) => { v |= BigInt(b) << BigInt(8 * i); });
  return v;
}

function isMachO(path: string): boolean {
  const fd = Bun.file(path);
  if (fd.size < 4) return false;
  const head = new Uint8Array(readFileSync(path).subarray(0, 4));
  const magic = (head[0]! << 24 | head[1]! << 16 | head[2]! << 8 | head[3]!) >>> 0;
  return [0xfeedfacf, 0xcffaedfe, 0xcafebabe, 0xbebafeca, 0xfeedface, 0xcefaedfe].includes(magic);
}

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    const st = statSync(p, { throwIfNoEntry: false });
    if (!st) return [];
    return st.isDirectory() ? files(p) : st.isFile() ? [p] : [];
  });
}

interface Seen {
  /** Refused strings found, with where and how. */
  found: string[];
  /** Every https host named anywhere in the Mach-O files. */
  hosts: Set<string>;
}

/** Looks for the strings in each Mach-O file: in its raw bytes, and among the constants its code loads. */
export function seeStrings(machO: string[], strings: string[]): Seen {
  const found: string[] = [];
  const hosts = new Set<string>();
  for (const file of machO) {
    const raw = readFileSync(file).toString("latin1");
    // A host has at least one dot: "https://" alone is a prefix test in the code, and the byte after it is code.
    for (const m of raw.matchAll(/https:\/\/([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+(?::\d+)?)/g)) hosts.add(m[1]!);
    const dis = Bun.spawnSync(["otool", "-arch", "all", "-tV", file], { timeout: 600_000 });
    const constants = loadedConstants(dis.stdout.toString());
    for (const s of strings) {
      if (raw.includes(s)) found.push(`${s} (bytes) in ${file}`);
      else if (constants.has(firstWord(s))) found.push(`${s} (loaded by instructions) in ${file}`);
    }
  }
  return { found, hosts };
}

// MARK: The scan proves it can see

/** Compiles a probe that uses every refused string the app's way, optimised, and requires every one to be seen. */
function selfCheck(): string[] {
  const dir = mkdtempSync(join(tmpdir(), "sentinel-scan-probe-"));
  try {
    const all = [...new Set([...refused("Release"), ...refused("Debug"), "https://" + HUB_HOST])];
    const lines = all.map((s, i) => `    if a.count > ${i + 1}, a[${i + 1}] == ${JSON.stringify(s)} { n += ${i + 1} }`);
    const source = [
      "@inline(never) func probe(_ a: [String]) -> Int {",
      "    var n = 0",
      ...lines,
      "    if a.firstIndex(of: \"-SentinelDoor\") != nil { n += 100 }",
      "    return n",
      "}",
      "final class MemoryKeyStore { var n = 0 }",
      "print(probe(CommandLine.arguments), MemoryKeyStore().n)",
    ].join("\n");
    writeFileSync(join(dir, "probe.swift"), source);
    const misses: string[] = [];
    for (const target of ["arm64-apple-macos26.0", "x86_64-apple-macos26.0"]) {
      const out = join(dir, `probe-${target}`);
      const c = Bun.spawnSync(["xcrun", "swiftc", "-O", "-target", target, join(dir, "probe.swift"), "-o", out], { timeout: 600_000 });
      if (c.exitCode !== 0) { misses.push(`the probe did not compile for ${target}: ${c.stderr.toString().slice(0, 300)}`); continue; }
      const seen = seeStrings([out], all.filter((s) => !s.startsWith("https://")));
      for (const s of all.filter((s) => !s.startsWith("https://"))) {
        if (!seen.found.some((f) => f.startsWith(`${s} (`))) misses.push(`the scan cannot see ${s} in an optimised ${target} build`);
      }
      if (!seen.hosts.has(HUB_HOST)) misses.push(`the scan cannot see the https host in an optimised ${target} build`);
    }
    return misses;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// MARK: Builds and bundle checks

function build(config: Config, destination: string, extra: string[]): string | null {
  const p = Bun.spawnSync([
    "xcodebuild", "build", "-project", join(NATIVE, "Sentinel.xcodeproj"), "-scheme", "Sentinel",
    "-configuration", config, "-destination", destination, "-derivedDataPath", DERIVED, ...extra,
  ], { cwd: NATIVE, timeout: BUILD_LIMIT_MS });
  const out = p.stdout.toString();
  if (p.exitCode === 0 && out.includes("** BUILD SUCCEEDED **")) return null;
  return out.split("\n").filter((l) => /error:/.test(l)).slice(0, 10).join("\n") || out.slice(-2000);
}

function plistJSON(path: string): Record<string, unknown> | null {
  const p = Bun.spawnSync(["plutil", "-convert", "json", "-o", "-", path]);
  if (p.exitCode !== 0) return null;
  return JSON.parse(p.stdout.toString()) as Record<string, unknown>;
}

function sameJSON(a: unknown, b: unknown): boolean {
  const norm = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(norm);
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([x], [y]) => x < y ? -1 : 1).map(([k, x]) => [k, norm(x)]));
    return v;
  };
  return JSON.stringify(norm(a)) === JSON.stringify(norm(b));
}

function checkBundle(label: string, app: string, config: Config, approved: Record<string, unknown>, mac: boolean): string[] {
  const findings: string[] = [];
  if (!existsSync(app)) return [`${label}: no bundle at ${app}`];
  const contents = mac ? join(app, "Contents") : app;

  const info = plistJSON(join(contents, "Info.plist"));
  if (!info) findings.push(`${label}: Info.plist does not parse`);
  else {
    if ("CFBundleURLTypes" in info) findings.push(`${label}: Info.plist declares URL types`);
    if (info.ITSAppUsesNonExemptEncryption !== false) findings.push(`${label}: ITSAppUsesNonExemptEncryption is not false`);
    if (typeof info.NSFaceIDUsageDescription !== "string") findings.push(`${label}: no Face ID usage string`);
    const ats = info.NSAppTransportSecurity;
    if (config === "Release" && ats !== undefined) findings.push(`${label}: Release has NSAppTransportSecurity`);
    if (config === "Debug" && ats !== undefined && !sameJSON(ats, { NSAllowsLocalNetworking: true })) {
      findings.push(`${label}: Debug ATS is more than local networking: ${JSON.stringify(ats)}`);
    }
  }

  const machO = files(app).filter(isMachO);
  if (machO.length === 0) findings.push(`${label}: no Mach-O file found`);
  const seen = seeStrings(machO, refused(config));
  for (const f of seen.found) findings.push(`${label}: refused string ${f.replace(app, "<app>")}`);
  const hosts = [...seen.hosts].sort();
  const wantHosts = config === "Release" ? [HUB_HOST] : [];
  if (!sameJSON(hosts, wantHosts)) findings.push(`${label}: https hosts are [${hosts.join(", ")}], want [${wantHosts.join(", ")}]`);

  const entitlements = signedEntitlements(app);
  if (config === "Debug") delete entitlements["com.apple.security.get-task-allow"];
  if (archiveMode) {
    const { rest, notes } = withoutTeamKeys(entitlements);
    for (const n of notes) console.log(`${label}: ${n}`);
    if (!sameJSON(rest, approved)) findings.push(`${label}: entitlements ${JSON.stringify(rest)} differ from the approved ${JSON.stringify(approved)}`);
  } else if (!sameJSON(entitlements, approved)) {
    findings.push(`${label}: entitlements ${JSON.stringify(entitlements)} differ from the approved ${JSON.stringify(approved)}`);
  }

  for (const sub of ["Frameworks", "PlugIns"]) {
    const dir = join(contents, sub);
    if (existsSync(dir) && readdirSync(dir).length > 0) findings.push(`${label}: ${sub}/ holds ${readdirSync(dir).join(", ")}`);
  }
  console.log(`${label}: ${machO.length} Mach-O file(s); https hosts [${hosts.join(", ")}]; entitlements ${Object.keys(entitlements).length}`);
  return findings;
}

// MARK: Entitlements

/** SECURITY.md S24 (the Mac) and the iPhone's empty list. The Config files must equal these; they do not define them. */
const APPROVED: Record<"mac" | "ios", Record<string, unknown>> = {
  mac: {
    "com.apple.security.app-sandbox": true,
    "com.apple.security.network.client": true,
    "com.apple.security.device.microphone": true,
    "com.apple.security.device.audio-input": true,
  },
  ios: {},
};

/** Keys Xcode adds when it signs with a team (allowed in --archive only). get-task-allow is allowed there only as false. */
const TEAM_KEYS = new Set([
  "application-identifier", "com.apple.application-identifier", "com.apple.developer.team-identifier",
  "keychain-access-groups", "beta-reports-active",
]);

let archiveMode = false;

/** The entitlements a bundle is signed with; an unsigned bundle has none. */
function signedEntitlements(app: string): Record<string, unknown> {
  const ent = Bun.spawnSync(["codesign", "-d", "--entitlements", "-", "--xml", app]);
  const xml = ent.stdout.toString();
  if (ent.exitCode !== 0 || !xml.includes("<plist")) return {};
  const tmp = mkdtempSync(join(tmpdir(), "sentinel-ent-"));
  try {
    writeFileSync(join(tmp, "e.plist"), xml);
    return plistJSON(join(tmp, "e.plist")) ?? { unreadable: true };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** An archive's entitlements less the keys a team signature adds, each reported; get-task-allow must be false. */
function withoutTeamKeys(entitlements: Record<string, unknown>): { rest: Record<string, unknown>; notes: string[] } {
  const rest: Record<string, unknown> = {};
  const notes: string[] = [];
  for (const [k, v] of Object.entries(entitlements)) {
    if (TEAM_KEYS.has(k)) notes.push(`team key ${k} = ${JSON.stringify(v)}`);
    else if (k === "get-task-allow" || k === "com.apple.security.get-task-allow") {
      if (v === false) notes.push(`${k} = false`);
      else rest[k] = v;
    } else rest[k] = v;
  }
  return { rest, notes };
}

// MARK: The other modes

type Mode = "core" | "third-party" | "isolation" | "push" | "mac-signing" | "manifest";
const ALL_MODES: Mode[] = ["core", "third-party", "isolation", "push", "mac-signing", "manifest"];

interface Bundle { label: string; app: string; config: Config; mac: boolean }

function contentsOf(b: Bundle): string { return b.mac ? join(b.app, "Contents") : b.app; }
function infoOf(b: Bundle): Record<string, unknown> { return plistJSON(join(contentsOf(b), "Info.plist")) ?? {}; }
function sourceFiles(): string[] {
  return [join(NATIVE, "Sentinel"), join(NATIVE, "SentinelKit", "Sources")].flatMap(files).filter((f) => f.endsWith(".swift"));
}
function directories(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    const st = statSync(p, { throwIfNoEntry: false });
    return st?.isDirectory() ? [p, ...directories(p)] : [];
  });
}
/** Debug builds carry the app's own code in these two dylibs (Xcode's debug dylib and the preview shim). */
const OWN_DEBUG_DYLIBS = new Set(["Sentinel.debug.dylib", "__preview.dylib"]);

function checkThirdParty(b: Bundle): string[] {
  const f: string[] = [];
  const contents = contentsOf(b);
  for (const sub of ["Frameworks", "PlugIns", "Extensions", "XPCServices", "Library"]) {
    const dir = join(contents, sub);
    if (existsSync(dir) && readdirSync(dir).length > 0) f.push(`${b.label}: ${sub}/ holds ${readdirSync(dir).join(", ")}`);
  }
  for (const d of directories(b.app)) {
    if (/\.(framework|bundle|appex|xpc|app|plugin|kext)$/.test(d)) f.push(`${b.label}: nested bundle ${d.replace(b.app, "<app>")}`);
  }
  for (const file of files(b.app)) {
    const name = file.split("/").pop()!;
    if (name.endsWith(".dylib") && !(b.config === "Debug" && OWN_DEBUG_DYLIBS.has(name))) f.push(`${b.label}: dylib ${file.replace(b.app, "<app>")}`);
  }
  for (const exe of files(b.app).filter(isMachO)) {
    // otool prints a header line ending in ":" per file, and per architecture in a universal file; the rest are paths.
    const libs = Bun.spawnSync(["otool", "-L", exe]).stdout.toString().split("\n")
      .filter((l) => l.trim() !== "" && !l.trimEnd().endsWith(":"))
      .map((l) => l.trim().split(" (")[0]!).filter(Boolean);
    for (const lib of libs) {
      const apple = lib.startsWith("/System/Library/") || lib.startsWith("/usr/lib/");
      const ownDebug = b.config === "Debug" && OWN_DEBUG_DYLIBS.has(lib.replace("@rpath/", ""));
      if (!apple && !ownDebug) f.push(`${b.label}: ${exe.split("/").pop()} links ${lib}`);
    }
  }
  return f;
}

/** The project and the package name no remote package (checked once, not per bundle). */
function checkPackages(): string[] {
  const f: string[] = [];
  const pbx = readFileSync(join(NATIVE, "Sentinel.xcodeproj", "project.pbxproj"), "utf8");
  if (/XCRemoteSwiftPackageReference|repositoryURL/.test(pbx)) f.push("project: a remote Swift package reference");
  const pkg = readFileSync(join(NATIVE, "SentinelKit", "Package.swift"), "utf8");
  if (/\.package\s*\(\s*url:|\.package\s*\(\s*name:[^)]*url:/.test(pkg)) f.push("SentinelKit/Package.swift: a remote package dependency");
  return f;
}

function checkIsolation(b: Bundle): string[] {
  const f: string[] = [];
  const info = infoOf(b);
  for (const key of ["CFBundleURLTypes", "CFBundleDocumentTypes", "NSExtension", "UIApplicationShortcutItems", "NSUserActivityTypes"]) {
    if (key in info) f.push(`${b.label}: Info.plist declares ${key}`);
  }
  const ent = b.mac || Object.keys(signedEntitlements(b.app)).length > 0 ? signedEntitlements(b.app)
    : plistJSON(join(NATIVE, "Config", "Sentinel-iOS.entitlements")) ?? {};
  for (const key of ["com.apple.security.application-groups", "com.apple.developer.associated-domains"]) {
    if (key in ent) f.push(`${b.label}: entitlement ${key}`);
  }
  for (const d of directories(b.app)) {
    if (/Metadata\.appintents$/.test(d)) f.push(`${b.label}: App Intents metadata at ${d.replace(b.app, "<app>")}`);
    if (/\.appex$/.test(d)) f.push(`${b.label}: extension ${d.replace(b.app, "<app>")}`);
  }
  for (const src of sourceFiles()) {
    const text = readFileSync(src, "utf8");
    if (/^\s*import\s+(AppIntents|WidgetKit|Intents|IntentsUI)\b/m.test(text)) f.push(`source imports an intents or widget framework: ${src.replace(NATIVE + "/", "")}`);
  }
  return f;
}

function checkPush(b: Bundle): string[] {
  const f: string[] = [];
  const ent = signedEntitlements(b.app);
  const configured = plistJSON(join(NATIVE, "Config", b.mac ? "Sentinel-macOS.entitlements" : "Sentinel-iOS.entitlements")) ?? {};
  for (const source of [ent, configured]) {
    for (const key of ["aps-environment", "com.apple.developer.aps-environment"]) if (key in source) f.push(`${b.label}: ${key}`);
  }
  const modes = infoOf(b).UIBackgroundModes;
  if (Array.isArray(modes) && modes.includes("remote-notification")) f.push(`${b.label}: UIBackgroundModes has remote-notification`);
  for (const exe of files(b.app).filter(isMachO)) {
    if (readFileSync(exe).toString("latin1").includes("registerForRemoteNotifications")) f.push(`${b.label}: ${exe.split("/").pop()} names registerForRemoteNotifications`);
  }
  for (const src of sourceFiles()) {
    if (readFileSync(src, "utf8").includes("registerForRemoteNotifications")) f.push(`source names registerForRemoteNotifications: ${src.replace(NATIVE + "/", "")}`);
  }
  return f;
}

function checkMacSigning(b: Bundle): string[] {
  if (!b.mac) return [];
  const f: string[] = [];
  const info = Bun.spawnSync(["codesign", "-dv", "--verbose=4", b.app]);
  const text = info.stderr.toString() + info.stdout.toString();
  const flags = /flags=0x[0-9a-f]+\(([^)]*)\)/.exec(text)?.[1] ?? "";
  if (!flags.split(",").includes("runtime")) f.push(`${b.label}: no hardened runtime flag (flags: ${flags || "none"})`);
  const ent = signedEntitlements(b.app);
  if (ent["com.apple.security.app-sandbox"] !== true) f.push(`${b.label}: the App Sandbox is not on`);
  const { rest } = archiveMode ? withoutTeamKeys(ent) : { rest: { ...ent } };
  if (b.config === "Debug") delete rest["com.apple.security.get-task-allow"];
  if ("com.apple.security.get-task-allow" in rest || "get-task-allow" in rest) f.push(`${b.label}: get-task-allow is present`);
  if (!sameJSON(rest, APPROVED.mac)) f.push(`${b.label}: entitlements ${JSON.stringify(rest)} are not S24's ${JSON.stringify(APPROVED.mac)}`);
  const configured = plistJSON(join(NATIVE, "Config", "Sentinel-macOS.entitlements")) ?? {};
  if (!sameJSON(configured, APPROVED.mac)) f.push(`Config/Sentinel-macOS.entitlements is not S24's list: ${JSON.stringify(configured)}`);
  console.log(`${b.label}: signature flags (${flags}); entitlements ${Object.keys(rest).sort().join(", ")}`);
  return f;
}

const MANIFEST = {
  NSPrivacyTracking: false,
  NSPrivacyTrackingDomains: [],
  NSPrivacyCollectedDataTypes: [],
  NSPrivacyAccessedAPITypes: [
    { NSPrivacyAccessedAPIType: "NSPrivacyAccessedAPICategoryUserDefaults", NSPrivacyAccessedAPITypeReasons: ["CA92.1"] },
  ],
};
/** Apple's required-reason APIs outside UserDefaults (NSPrivacyAccessedAPIType, read 2026-12-07), as symbols and names. */
const REQUIRED_REASON_SYMBOLS = [
  "_mach_absolute_time", "_stat", "_fstat", "_lstat", "_fstatat", "_statfs", "_statvfs", "_fstatfs", "_fstatvfs",
  "_getattrlist", "_fgetattrlist", "_getattrlistat", "_getattrlistbulk",
];
const REQUIRED_REASON_NAMES = [
  "systemUptime", "activeInputModes", "NSFileSystemFreeSize", "NSFileSystemSize", "NSFileCreationDate", "NSFileModificationDate",
  "NSURLCreationDateKey", "NSURLContentModificationDateKey", "NSURLVolumeAvailableCapacity", "NSURLVolumeTotalCapacityKey",
];

function checkManifest(b: Bundle): string[] {
  const f: string[] = [];
  const path = b.mac ? join(b.app, "Contents", "Resources", "PrivacyInfo.xcprivacy") : join(b.app, "PrivacyInfo.xcprivacy");
  const manifest = existsSync(path) ? plistJSON(path) : null;
  if (!manifest) f.push(`${b.label}: no privacy manifest at ${path.replace(b.app, "<app>")}`);
  else if (!sameJSON(manifest, MANIFEST)) f.push(`${b.label}: privacy manifest is ${JSON.stringify(manifest)}`);
  if (infoOf(b).ITSAppUsesNonExemptEncryption !== false) f.push(`${b.label}: ITSAppUsesNonExemptEncryption is not false`);
  for (const exe of files(b.app).filter(isMachO)) {
    const imported = new Set(Bun.spawnSync(["nm", "-u", "-arch", "all", exe]).stdout.toString().split("\n").map((l) => l.trim()));
    for (const s of REQUIRED_REASON_SYMBOLS) if (imported.has(s)) f.push(`${b.label}: ${exe.split("/").pop()} imports ${s}, a required-reason API the manifest does not declare`);
    const raw = readFileSync(exe).toString("latin1");
    for (const s of REQUIRED_REASON_NAMES) if (raw.includes(s)) f.push(`${b.label}: ${exe.split("/").pop()} names ${s}, a required-reason API the manifest does not declare`);
  }
  return f;
}

function runModes(b: Bundle, modes: Mode[], approved: Record<string, unknown>): string[] {
  const f: string[] = [];
  if (modes.includes("core")) f.push(...checkBundle(b.label, b.app, b.config, approved, b.mac));
  if (modes.includes("third-party")) f.push(...checkThirdParty(b));
  if (modes.includes("isolation")) f.push(...checkIsolation(b));
  if (modes.includes("push")) f.push(...checkPush(b));
  if (modes.includes("mac-signing")) f.push(...checkMacSigning(b));
  if (modes.includes("manifest")) f.push(...checkManifest(b));
  return f;
}

// MARK: Archives

/** Every check on an .xcarchive's app, with the team's keys allowed. */
function scanArchive(path: string): string[] {
  const app = join(path, "Products", "Applications", "Sentinel.app");
  if (!existsSync(app)) return [`archive: no Sentinel.app under ${path}/Products/Applications`];
  archiveMode = true;
  const mac = existsSync(join(app, "Contents"));
  const b: Bundle = { label: `archive (${mac ? "Mac" : "iPhone"})`, app, config: "Release", mac };
  return [...checkPackages(), ...runModes(b, ALL_MODES, mac ? APPROVED.mac : APPROVED.ios)];
}

/** Archives the Mac app here (ad hoc), then proves the archive mode passes the approved entitlements and fails one more. */
function archiveSelfTest(): string[] {
  const dir = mkdtempSync(join(tmpdir(), "sentinel-archive-test-"));
  try {
    const archive = join(dir, "Sentinel.xcarchive");
    const p = Bun.spawnSync([
      "xcodebuild", "archive", "-project", join(NATIVE, "Sentinel.xcodeproj"), "-scheme", "Sentinel", "-configuration", "Release",
      "-destination", "generic/platform=macOS", "-archivePath", archive, "-derivedDataPath", DERIVED,
    ], { cwd: NATIVE, timeout: BUILD_LIMIT_MS });
    if (p.exitCode !== 0) return [`the Mac archive did not build:\n${p.stdout.toString().split("\n").filter((l) => /error:/.test(l)).slice(0, 10).join("\n")}`];
    const sign = (copy: string, entitlements: Record<string, unknown>): string | null => {
      cpSync(archive, copy, { recursive: true });
      const plist = join(dir, `${copy.split("/").pop()}.plist`);
      writeFileSync(plist, Bun.spawnSync(["plutil", "-convert", "xml1", "-o", "-", "-"], { stdin: new TextEncoder().encode(JSON.stringify(entitlements)) }).stdout);
      const s = Bun.spawnSync(["codesign", "--force", "--sign", "-", "--options", "runtime", "--entitlements", plist, join(copy, "Products", "Applications", "Sentinel.app")]);
      return s.exitCode === 0 ? null : s.stderr.toString();
    };
    const good = join(dir, "approved.xcarchive");
    const bad = join(dir, "extra.xcarchive");
    const extra = "com.apple.security.files.user-selected.read-write";
    const e1 = sign(good, APPROVED.mac);
    const e2 = sign(bad, { ...APPROVED.mac, [extra]: true });
    if (e1 || e2) return [`re-signing failed: ${e1 ?? ""} ${e2 ?? ""}`];
    const f: string[] = [];
    const goodFindings = scanArchive(good);
    console.log(`archive signed with the approved list: ${goodFindings.length === 0 ? "passes" : `${goodFindings.length} finding(s)`}`);
    for (const g of goodFindings) f.push(`the approved archive should pass: ${g}`);
    const badFindings = scanArchive(bad);
    const caught = badFindings.some((x) => x.includes(extra));
    console.log(`archive signed with ${extra} added: ${caught ? "fails, naming it" : "NOT caught"}`);
    if (!caught) f.push(`the archive mode did not catch the extra entitlement ${extra}`);
    return f;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// MARK: Main

if (import.meta.main) {
  const args = process.argv.slice(2);
  const findings: string[] = [];
  let summary: string;

  if (args.includes("--archive-self-test")) {
    findings.push(...archiveSelfTest());
    summary = "archive self-test";
  } else if (args.includes("--archive")) {
    const path = args[args.indexOf("--archive") + 1];
    if (!path) { console.error("usage: --archive <path to .xcarchive>"); process.exit(2); }
    const misses = selfCheck();
    findings.push(...misses);
    findings.push(...scanArchive(path));
    summary = `archive ${path}`;
  } else {
    const config: Config = args.includes("--config") && args[args.indexOf("--config") + 1] === "Debug" ? "Debug" : "Release";
    const only = args.includes("--only") ? (args[args.indexOf("--only") + 1] ?? "").split(",").filter(Boolean) : [];
    const unknown = only.filter((m) => !ALL_MODES.includes(m as Mode));
    if (unknown.length > 0) { console.error(`unknown mode(s): ${unknown.join(", ")}; modes are ${ALL_MODES.join(", ")}`); process.exit(2); }
    const modes = (only.length > 0 ? only : ALL_MODES) as Mode[];
    summary = `${config} (${modes.join(", ")})`;

    if (modes.includes("core")) {
      const misses = selfCheck();
      console.log(`self-check: ${misses.length === 0 ? "every refused string is seen in an optimised probe (arm64 and x86-64)" : "FAILED"}`);
      findings.push(...misses);
    }
    if (modes.includes("third-party")) findings.push(...checkPackages());

    const macApproved = plistJSON(join(NATIVE, "Config", "Sentinel-macOS.entitlements")) ?? { unreadable: true };
    const iosApproved = plistJSON(join(NATIVE, "Config", "Sentinel-iOS.entitlements")) ?? { unreadable: true };

    const iosError = build(config, "generic/platform=iOS", ["CODE_SIGNING_ALLOWED=NO"]);
    if (iosError) findings.push(`iPhone ${config} did not build:\n${iosError}`);
    else findings.push(...runModes({ label: `iPhone ${config}`, app: join(DERIVED, "Build", "Products", `${config}-iphoneos`, "Sentinel.app"), config, mac: false }, modes, iosApproved));

    const macError = build(config, "generic/platform=macOS", []);
    if (macError) findings.push(`Mac ${config} did not build:\n${macError}`);
    else findings.push(...runModes({ label: `Mac ${config}`, app: join(DERIVED, "Build", "Products", config, "Sentinel.app"), config, mac: true }, modes, macApproved));
  }

  for (const f of findings) console.log(`  ${f}`);
  console.log(findings.length === 0 ? `PASS: ${summary}` : `FAIL: ${findings.length} finding(s) in ${summary}`);
  process.exit(findings.length === 0 ? 0 : 1);
}
