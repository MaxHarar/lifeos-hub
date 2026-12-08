#!/usr/bin/env bun
/**
 * log-canary.ts: nothing the session showed reaches the system log (native PLAN § 15, ISC-176; SECURITY.md S7).
 *
 *   bun native/tools/log-canary.ts [--no-build]
 *
 * 1. Sources: no `print(`, `debugPrint(`, `dump(` or `NSLog(` in the app or the package outside `#if DEBUG`; every
 *    `Logger` or `os_log` use is listed for a person to read.
 * 2. A canary run (lib/canary.ts, `CanaryTests`) in the iPhone simulator against a local door, with the log streamed
 *    for the whole run: `xcrun simctl spawn <udid> log stream --level debug --predicate 'process == "Sentinel"'`.
 *    The stream is read live because info and debug lines stay in memory buffers and may be gone before `log show`
 *    could read them (Apple, OSLogType.info). The word must be absent, and the stream must have caught lines from
 *    the app's process, or it proves nothing.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { evidenceDir } from "./shots";
import { NATIVE, newWord, runCanary, type Simulator } from "./lib/canary";

const args = process.argv.slice(2);
let dir = "";
const findings: string[] = [];

/** Lines of Swift outside `#if DEBUG` (its `#else` branch counts as outside), with comments removed. */
export function releaseLines(source: string): { line: number; text: string }[] {
  const out: { line: number; text: string }[] = [];
  const stack: boolean[] = [];
  let inBlock = false;
  source.split("\n").forEach((raw, i) => {
    let text = raw;
    if (inBlock) {
      const end = text.indexOf("*/");
      if (end < 0) return;
      text = text.slice(end + 2);
      inBlock = false;
    }
    text = text.replace(/\/\*.*?\*\//g, "");
    const open = text.indexOf("/*");
    if (open >= 0) { text = text.slice(0, open); inBlock = true; }
    text = text.replace(/\/\/.*$/, "");
    const directive = /^\s*#(if|elseif|else|endif)\b(.*)$/.exec(text);
    if (directive) {
      const [, word, rest] = directive;
      if (word === "if") stack.push(/^\s*DEBUG\s*$/.test(rest ?? ""));
      else if (word === "elseif" || word === "else") { if (stack.length) stack[stack.length - 1] = false; }
      else stack.pop();
      return;
    }
    if (stack.some(Boolean)) return;
    out.push({ line: i + 1, text });
  });
  return out;
}

function sourceCheck(): void {
  const roots = [join(NATIVE, "Sentinel"), join(NATIVE, "SentinelKit", "Sources")];
  const files = roots.flatMap((r) => Array.from(new Bun.Glob("**/*.swift").scanSync({ cwd: r, absolute: true })));
  const loggers: string[] = [];
  for (const file of files) {
    const rel = file.slice(NATIVE.length + 1);
    for (const { line, text } of releaseLines(readFileSync(file, "utf8"))) {
      if (/(^|[^A-Za-z0-9_.])(print|debugPrint|dump|NSLog)\s*\(/.test(text)) findings.push(`source: ${rel}:${line} logs outside #if DEBUG: ${text.trim().slice(0, 120)}`);
      if (/\bLogger\s*\(|\bos_log\s*\(|\bOSLog\s*\(/.test(text)) loggers.push(`${rel}:${line}: ${text.trim().slice(0, 120)}`);
    }
  }
  console.log(`sources: ${files.length} Swift files read; print, debugPrint, dump and NSLog outside #if DEBUG: ${findings.length}`);
  console.log(`sources: Logger or os_log uses: ${loggers.length === 0 ? "none" : `\n  ${loggers.join("\n  ")}`}`);
}

async function streamCheck(): Promise<void> {
  const word = newWord();
  const logFile = join(dir, "app-log-stream.txt");
  let stream: ReturnType<typeof Bun.spawn> | null = null;
  console.log(`canary word: ${word}`);
  const before = async (sim: Simulator): Promise<void> => {
    stream = Bun.spawn(["xcrun", "simctl", "spawn", sim.udid, "log", "stream", "--level", "debug", "--style", "compact",
      "--predicate", 'process == "Sentinel"'], { stdout: Bun.file(logFile), stderr: "ignore" });
    await Bun.sleep(3000);
  };
  const after = async (): Promise<string[]> => {
    await Bun.sleep(3000);
    stream?.kill();
    if (stream) await stream.exited;
    const text = readFileSync(logFile, "utf8");
    const lines = text.split("\n").filter((l) => /Sentinel\[\d+/.test(l) || /\bSentinel\b/.test(l));
    console.log(`log stream: ${text.split("\n").length - 1} lines read, ${lines.length} from the app's process`);
    const f: string[] = [];
    if (lines.length === 0) f.push("the log stream caught no line from the app's process, so it proves nothing");
    if (text.toLowerCase().includes(word)) f.push("the canary word is in the system log");
    return f;
  };
  const r = await runCanary(dir, word, { before, after }, !args.includes("--no-build"));
  findings.push(...r.findings);
  if (!r.passed && r.findings.length === 0) findings.push("the canary run itself failed (see canary.log in the evidence)");
}

if (import.meta.main) {
  dir = evidenceDir("log-canary");
  sourceCheck();
  await streamCheck();
  writeFileSync(join(dir, "log-canary.json"), JSON.stringify({ findings }, null, 2));
  for (const f of findings) console.log(`  ${f}`);
  console.log(`evidence: ${dir}`);
  console.log(findings.length === 0 ? "PASS" : `FAIL: ${findings.length} finding(s)`);
  process.exit(findings.length === 0 ? 0 : 1);
}
