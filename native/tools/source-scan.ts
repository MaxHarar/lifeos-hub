/**
 * source-scan.ts: static checks over the app's and the package's Swift sources (native PLAN § 15). Comments are
 * removed before matching, so a doc comment that names a refused API is not a finding; string literals are kept.
 *
 *   markup    no web view and no markup rendering of door text: no WebKit or Safari view, no Markdown or HTML
 *             attributed-string initialiser, no LocalizedStringKey built at run time, no interpolated Text literal
 *             (ISC-177).
 *   network   one client: URLSession is created in Net/Transport.swift only, never `.shared`; no Network framework,
 *             no sockets; the one name look-up (getaddrinfo) is the address guard's, in Net/TransportGuard.swift
 *             (ISC-185).
 *   trust     no trust override: no authentication-challenge handling, no SecTrust calls, no URLCredential for a
 *             server; no ATS exception except Info-Debug.plist's local networking (ISC-186).
 *   dynamic   no downloaded or dynamic code: no dlopen or dlsym, no class or selector from a string, no
 *             JavaScriptCore, no NSExpression or NSPredicate format strings, no key-value coding by string (ISC-191).
 *   copy      the app speaks of Face ID, never of a passkey: no string literal of prose (one holding a space) names
 *             a passkey (DESIGN.md line 968; AUDIT-DESIGN D2). Route and field names such as "/passkey" have no space.
 *   exact     no text is shrunk, tightened or given a truncation mode to fit: the exact action is drawn whole, its rows
 *             measured and cut again until they fit (security review R2, finding 4; ISC-146).
 *
 *   bun native/tools/source-scan.ts [--only markup,network,trust,dynamic,copy,exact]
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { HUB } from "./lib/local-door";

const NATIVE = join(HUB, "native");
const ROOTS = [join(NATIVE, "Sentinel"), join(NATIVE, "SentinelKit", "Sources")];

interface Rule {
  check: "markup" | "network" | "trust" | "dynamic" | "copy" | "exact";
  what: string;
  pattern: RegExp;
  /** Files (relative to native/) where this pattern is the allowed one place. */
  allowedIn?: string[];
}

const RULES: Rule[] = [
  { check: "markup", what: "WebKit", pattern: /\bimport\s+WebKit\b|\bWKWebView\b|\bWebView\s*\(|\bUIWebView\b/ },
  { check: "markup", what: "a Safari view", pattern: /\bSFSafariViewController\b|\bimport\s+SafariServices\b/ },
  { check: "markup", what: "a Markdown initialiser", pattern: /\(\s*markdown\s*:/ },
  { check: "markup", what: "an HTML document type", pattern: /\.html\b\s*[,\]]|DocumentType\.html|\(\s*html\s*:/ },
  { check: "markup", what: "a LocalizedStringKey built at run time", pattern: /\bLocalizedStringKey\s*\(/ },
  { check: "markup", what: "an interpolated Text literal", pattern: /\bText\s*\(\s*"[^"\n]*\\\(/ },
  { check: "network", what: "a URLSession", pattern: /\bURLSession\s*\(/, allowedIn: ["SentinelKit/Sources/SentinelKit/Net/Transport.swift"] },
  { check: "network", what: "the shared URLSession", pattern: /\bURLSession\.shared\b/ },
  { check: "network", what: "the Network framework", pattern: /\bimport\s+Network\b|\bNWConnection\b|\bNWListener\b|\bNWBrowser\b/ },
  { check: "network", what: "a socket", pattern: /\bsocket\s*\(|\bCFStreamCreatePairWithSocket|\bStream\.getStreamsToHost|\bURLSessionStreamTask\b|\bwebSocketTask\b/ },
  { check: "network", what: "a name look-up", pattern: /\bgetaddrinfo\s*\(|\bCFHostStartInfoResolution\b/, allowedIn: ["SentinelKit/Sources/SentinelKit/Net/TransportGuard.swift"] },
  { check: "network", what: "a second HTTP client", pattern: /\bimport\s+(Alamofire|AsyncHTTPClient|NIO\w*)\b/ },
  { check: "trust", what: "authentication-challenge handling", pattern: /\bURLAuthenticationChallenge\b|didReceive\s+challenge/ },
  { check: "trust", what: "a SecTrust call", pattern: /\bSecTrust\w*\s*\(/ },
  { check: "trust", what: "a credential from a trust", pattern: /URLCredential\s*\(\s*trust\s*:|\.useCredential\b|serverTrust\b/ },
  { check: "dynamic", what: "dlopen or dlsym", pattern: /\bdlopen\s*\(|\bdlsym\s*\(/ },
  { check: "dynamic", what: "a class or selector from a string", pattern: /\bNSClassFromString\b|\bNSSelectorFromString\b|\bSelector\s*\(\s*"/ },
  { check: "dynamic", what: "JavaScriptCore", pattern: /\bimport\s+JavaScriptCore\b|\bJSContext\b|\bJSValue\b/ },
  { check: "dynamic", what: "a format-string expression", pattern: /\bNSExpression\s*\(\s*format|\bNSPredicate\s*\(\s*format/ },
  { check: "dynamic", what: "key-value coding by string", pattern: /\.value\s*\(\s*forKey\s*:|\.setValue\s*\([^)]*forKey\s*:|\bvalue\s*\(\s*forKeyPath\s*:/ },
  { check: "copy", what: "the word passkey in the app's own words", pattern: /"(?=[^"\n]* )[^"\n]*passkey[^"\n]*"/i },
  { check: "exact", what: "text shrunk or cut to fit", pattern: /\.minimumScaleFactor\s*\(|\.allowsTightening\s*\(|\.truncationMode\s*\(/ },
  { check: "dynamic", what: "a bundle loaded at run time", pattern: /\bBundle\s*\(\s*(path|url)\s*:[^)]*\)\s*\??\.load\b|\.loadAndReturnError\b/ },
];

/** Removes line and block comments, keeping string literals (raw and multi-line ones too) and line numbers. */
export function stripComments(src: string): string {
  let out = "";
  let i = 0;
  while (i < src.length) {
    const rest = src.slice(i, i + 4);
    if (rest.startsWith('#"""') || rest.startsWith('"""')) {
      const open = rest.startsWith("#") ? '#"""' : '"""';
      const close = open === '#"""' ? '"""#' : '"""';
      const end = src.indexOf(close, i + open.length);
      const stop = end < 0 ? src.length : end + close.length;
      out += src.slice(i, stop);
      i = stop;
    } else if (src[i] === '"' || (src[i] === "#" && src[i + 1] === '"')) {
      const raw = src[i] === "#";
      let j = i + (raw ? 2 : 1);
      while (j < src.length && src[j] !== "\n") {
        if (!raw && src[j] === "\\") { j += 2; continue; }
        if (src[j] === '"' && (!raw || src[j + 1] === "#")) { j += raw ? 2 : 1; break; }
        j++;
      }
      out += src.slice(i, j);
      i = j;
    } else if (src.startsWith("//", i)) {
      const end = src.indexOf("\n", i);
      i = end < 0 ? src.length : end;
    } else if (src.startsWith("/*", i)) {
      const end = src.indexOf("*/", i + 2);
      const stop = end < 0 ? src.length : end + 2;
      out += src.slice(i, stop).replace(/[^\n]/g, " ");
      i = stop;
    } else {
      out += src[i];
      i++;
    }
  }
  return out;
}

function swiftFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return swiftFiles(p);
    return name.endsWith(".swift") ? [p] : [];
  });
}

function plistFindings(): string[] {
  const findings: string[] = [];
  for (const [name, allowed] of [["Info.plist", false], ["Info-Debug.plist", true]] as const) {
    const p = Bun.spawnSync(["plutil", "-convert", "json", "-o", "-", join(NATIVE, "Config", name)]);
    if (p.exitCode !== 0) { findings.push(`trust: Config/${name} does not parse`); continue; }
    const plist = JSON.parse(p.stdout.toString()) as Record<string, unknown>;
    const ats = plist.NSAppTransportSecurity;
    if (ats === undefined) continue;
    const keys = typeof ats === "object" && ats !== null ? Object.keys(ats) : ["(not a dictionary)"];
    const onlyLocal = allowed && keys.length === 1 && keys[0] === "NSAllowsLocalNetworking";
    if (!onlyLocal) findings.push(`trust: Config/${name} has an ATS exception: ${keys.join(", ")}`);
  }
  return findings;
}

interface Finding {
  rule: Rule;
  rel: string;
  line: number;
  text: string;
}

/** Every rule over every file. `rel` is the path the allow lists use. */
function scan(files: { rel: string; text: string }[], rules: Rule[]): { findings: Finding[]; allowedSeen: Map<Rule, number> } {
  const findings: Finding[] = [];
  const allowedSeen = new Map<Rule, number>();
  for (const { rel, text } of files) {
    const lines = stripComments(text).split("\n");
    for (const rule of rules) {
      lines.forEach((line, n) => {
        if (!rule.pattern.test(line)) return;
        if (rule.allowedIn?.includes(rel)) { allowedSeen.set(rule, (allowedSeen.get(rule) ?? 0) + 1); return; }
        findings.push({ rule, rel, line: n + 1, text: line.trim().slice(0, 120) });
      });
    }
  }
  return { findings, allowedSeen };
}

/**
 * The scan tested against itself: one planted line per rule must be found, on its own line, and nothing in a
 * comment or a harmless string may be. A scan that finds nothing proves something only if it can find something.
 */
function selfTest(): boolean {
  const positive: [Rule["check"], string][] = [
    ["markup", "import WebKit"], ["markup", "let v = WKWebView()"], ["markup", "let s = SFSafariViewController(url: u)"],
    ["markup", "let a = try AttributedString(markdown: s)"], ["markup", "let h = try NSAttributedString(html: d, documentAttributes: nil)"],
    ["markup", "let k = LocalizedStringKey(s)"], ["markup", "Text(\"hi \\(name)\")"],
    ["network", "let s = URLSession(configuration: .default)"], ["network", "let d = try await URLSession.shared.data(from: u)"],
    ["network", "import Network"], ["network", "let fd = socket(AF_INET, SOCK_STREAM, 0)"],
    ["network", "let r = getaddrinfo(h, nil, &hints, &res)"], ["network", "import Alamofire"],
    ["trust", "func urlSession(_ s: URLSession, didReceive challenge: URLAuthenticationChallenge) {}"],
    ["trust", "SecTrustSetExceptions(t, d)"], ["trust", "let c = URLCredential(trust: t)"],
    ["dynamic", "let h = dlopen(\"x\", 0)"], ["dynamic", "let c = NSClassFromString(\"X\")"], ["dynamic", "import JavaScriptCore"],
    ["dynamic", "let p = NSPredicate(format: s)"], ["dynamic", "let v = o.value(forKey: k)"], ["dynamic", "Bundle(path: p)?.load()"],
    ["markup", "let s = \"a // not a comment\"; let w = WKWebView()"],
    ["copy", "let note = \"Approving opens your hub, where your passkey approves it.\""],
    ["exact", "Text(verbatim: piece).lineLimit(1).minimumScaleFactor(0.5)"],
  ];
  const negative = [
    "// WKWebView and dlopen( named in a comment", "/* NSClassFromString( in a block comment */", "/// AttributedString(markdown:) is never called",
    "let words = \"no web view here\"", "Text(verbatim: \"\\(count) rows\")", "let k = key.value",
    "let json = try await getJSON(\"/passkey\")", "let f = try Fields(json, \"passkey\")",
  ];
  const lines = [...positive.map(([, l]) => l), ...negative];
  const { findings } = scan([{ rel: "SelfTest/Planted.swift", text: lines.join("\n") }], RULES);
  let ok = true;
  positive.forEach(([check, l], i) => {
    const hit = findings.some((f) => f.line === i + 1 && f.rule.check === check);
    if (!hit) { ok = false; console.log(`  self-test: missed ${check} in: ${l}`); }
  });
  for (const f of findings) {
    if (f.line > positive.length) { ok = false; console.log(`  self-test: false finding (${f.rule.what}) in: ${f.text}`); }
  }
  console.log(`self-test: ${positive.length} planted lines, ${negative.length} harmless lines: ${ok ? "every planted line found, nothing else" : "FAILED"}`);
  return ok;
}

const onlyArg = process.argv.indexOf("--only");
const only = onlyArg > 0 ? new Set((process.argv[onlyArg + 1] ?? "").split(",")) : null;
if (only) for (const c of only) if (!["markup", "network", "trust", "dynamic", "copy", "exact"].includes(c)) throw new Error(`unknown check: ${c}`);
const rules = RULES.filter((r) => !only || only.has(r.check));

const selfTestPassed = selfTest();
const files = ROOTS.flatMap(swiftFiles).map((file) => ({ rel: relative(NATIVE, file), text: readFileSync(file, "utf8") }));
const { findings, allowedSeen } = scan(files, rules);
const words = findings.map((f) => `${f.rule.check}: ${f.rule.what} at ${f.rel}:${f.line}: ${f.text}`);
if (!only || only.has("trust")) words.push(...plistFindings());
for (const rule of rules) {
  if (rule.allowedIn && (allowedSeen.get(rule) ?? 0) !== 1) {
    words.push(`${rule.check}: expected exactly one ${rule.what} in ${rule.allowedIn.join(", ")}, found ${allowedSeen.get(rule) ?? 0}`);
  }
}

const checks = only ? [...only].join(", ") : "markup, network, trust, dynamic, copy, exact";
console.log(`scanned ${files.length} Swift files for ${checks}: ${rules.length} rules`);
for (const w of words) console.log(`  ${w}`);
const passed = selfTestPassed && words.length === 0;
console.log(passed ? "PASS" : `FAIL: ${words.length} finding(s)${selfTestPassed ? "" : ", and the self-test failed"}`);
process.exit(passed ? 0 : 1);
