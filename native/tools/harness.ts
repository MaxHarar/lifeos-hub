/**
 * harness.ts: the native app's drive helper (native PLAN § 14). One local door and one simulator at a time, both
 * stopped at the end, also when a step fails.
 *
 *   bun native/tools/harness.ts ui <Class> [--match]   runs one XCUITest class against a local door. With --match,
 *                                                     the simulator's Face ID is enrolled and a matching face is
 *                                                     posted every 1.5 s while the class runs; without it, the
 *                                                     enrolment is cleared, so the lock can only stay locked.
 *   bun native/tools/harness.ts no-door-guard          runs LaunchTests with no address and passes only if the
 *                                                     class failed before it launched the app (ISC-209).
 *
 * The door is the last committed one (`source: "head"`), on the first free port from 4800 to 4899, with throwaway
 * state. Evidence (the log, the result bundle and its attachments) goes to HUB/.harness/evidence/native/; the
 * screenshots the tests attach under a `core-` name are copied to native/shots/.
 * SENTINEL_DERIVED_DATA picks the derived data folder (default: a folder in the system temporary directory).
 */
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HUB, startLocalDoor, type LocalDoor } from "./lib/local-door";
import { boot, findSimulator, matchFace, setFaceID, shutdown, type Simulator } from "./lib/simulator";

const NATIVE = join(HUB, "native");
const PROJECT = join(NATIVE, "Sentinel.xcodeproj");
const DERIVED = process.env.SENTINEL_DERIVED_DATA || join(tmpdir(), "sentinel-dd");
const SIMULATOR = "iPhone 17 Pro";
const MATCH_EVERY_MS = 1500;
const TEST_LIMIT_MS = 15 * 60_000;

function usage(): never {
  console.error("usage: bun native/tools/harness.ts ui <Class> [--match] | unit <Class> [--mac] | mac-window | no-door-guard");
  process.exit(2);
}

/** The first port from 4800 to 4899 that nothing listens on, found by listening on it. */
function freePort(): number {
  for (let port = 4800; port <= 4899; port++) {
    try {
      const probe = Bun.listen({ hostname: "127.0.0.1", port, socket: { data() {} } });
      probe.stop(true);
      return port;
    } catch {
      // In use; try the next one.
    }
  }
  throw new Error("no free port from 4800 to 4899");
}

function evidenceDir(command: string): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const dir = join(HUB, ".harness", "evidence", "native", `${stamp}-${command}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

interface TestRun {
  exitCode: number;
  log: string;
  result: string;
}

/** `xcodebuild test` for one UI test class; while it runs, `during` is called every 1.5 s if given. */
async function runClass(sim: Simulator, cls: string, door: LocalDoor | null, dir: string, during?: () => void): Promise<TestRun> {
  const result = join(dir, `${cls}.xcresult`);
  const log = join(dir, `${cls}.log`);
  const env: Record<string, string | undefined> = { ...process.env };
  delete env.TEST_RUNNER_SENTINEL_DOOR;
  if (door) env.TEST_RUNNER_SENTINEL_DOOR = door.url;
  const child = Bun.spawn([
    "xcodebuild", "test", "-project", PROJECT, "-scheme", "Sentinel", "-configuration", "Debug",
    "-destination", `platform=iOS Simulator,id=${sim.udid}`, "-derivedDataPath", DERIVED,
    `-only-testing:SentinelUITests/${cls}`, "-resultBundlePath", result,
  ], { cwd: NATIVE, env, stdout: Bun.file(log), stderr: "pipe" });
  const limit = setTimeout(() => child.kill("SIGKILL"), TEST_LIMIT_MS);
  let running = true;
  const ticker = (async () => {
    while (running && during) {
      try { during(); } catch (e) { console.error(`  (Face ID match not posted: ${(e as Error).message})`); }
      await Bun.sleep(MATCH_EVERY_MS);
    }
  })();
  const exitCode = await child.exited;
  running = false;
  clearTimeout(limit);
  await ticker;
  return { exitCode, log, result };
}

/** Exports the result bundle's attachments and copies every `core-` screenshot to native/shots/. */
function collectShots(run: TestRun, dir: string): string[] {
  const out = join(dir, "attachments");
  mkdirSync(out, { recursive: true });
  const x = Bun.spawnSync(["xcrun", "xcresulttool", "export", "attachments", "--path", run.result, "--output-path", out]);
  if (x.exitCode !== 0) return [];
  const manifest: unknown = JSON.parse(readFileSync(join(out, "manifest.json"), "utf8"));
  if (!Array.isArray(manifest)) return [];
  const copied: string[] = [];
  for (const test of manifest) {
    const attachments = (test as { attachments?: unknown }).attachments;
    if (!Array.isArray(attachments)) continue;
    for (const a of attachments) {
      const { exportedFileName, suggestedHumanReadableName } = a as { exportedFileName?: unknown; suggestedHumanReadableName?: unknown };
      if (typeof exportedFileName !== "string" || typeof suggestedHumanReadableName !== "string") continue;
      const name = /^(core-[a-z-]+)_/.exec(suggestedHumanReadableName)?.[1];
      if (!name || !exportedFileName.endsWith(".png")) continue;
      const target = join(NATIVE, "shots", `${name}.png`);
      copyFileSync(join(out, exportedFileName), target);
      copied.push(target);
    }
  }
  return copied;
}

function summary(run: TestRun): string {
  const text = readFileSync(run.log, "utf8");
  return text.split("\n").filter((l) => /Test (Case|Suite) .*(passed|failed)|Executed \d+ test|error:|\*\* TEST/.test(l)).join("\n");
}

async function ui(cls: string, match: boolean): Promise<boolean> {
  if (!/^[A-Z][A-Za-z0-9]*Tests$/.test(cls)) throw new Error(`not a test class name: ${cls}`);
  const dir = evidenceDir(`ui-${cls}`);
  const noDoor = cls === "NoDoorTests";
  let door: LocalDoor | null = null;
  const sim = findSimulator(SIMULATOR);
  try {
    if (!noDoor) {
      door = await startLocalDoor(freePort(), {}, "head");
      console.log(`door: ${door.url} (last commit, throwaway state)`);
    }
    boot(sim);
    setFaceID(sim, match);
    console.log(`simulator: ${sim.name} ${sim.udid}, Face ID ${match ? "enrolled, matching" : "not enrolled"}`);
    const run = await runClass(sim, cls, door, dir, match ? () => matchFace(sim) : undefined);
    console.log(summary(run));
    for (const shot of collectShots(run, dir)) console.log(`shot: ${shot}`);
    console.log(`evidence: ${dir}`);
    return run.exitCode === 0;
  } finally {
    if (door) await door.stop();
    shutdown(sim);
  }
}

/** `xcodebuild test` for one app-hosted unit test class, in the iPhone simulator or, with `mac`, on this Mac. */
function runUnitClass(cls: string, dir: string, sim: Simulator | null): TestRun {
  const result = join(dir, `${cls}.xcresult`);
  const log = join(dir, `${cls}.log`);
  const destination = sim ? `platform=iOS Simulator,id=${sim.udid}` : "platform=macOS,arch=arm64";
  const p = Bun.spawnSync([
    "xcodebuild", "test", "-project", PROJECT, "-scheme", "Sentinel", "-configuration", "Debug",
    "-destination", destination, "-derivedDataPath", DERIVED, `-only-testing:SentinelTests/${cls}`, "-resultBundlePath", result,
  ], { cwd: NATIVE, timeout: TEST_LIMIT_MS });
  writeFileSync(log, p.stdout.toString() + p.stderr.toString());
  return { exitCode: p.exitCode ?? 1, log, result };
}

function unitSummary(run: TestRun): string {
  return readFileSync(run.log, "utf8").split("\n")
    .filter((l) => /^[✔✘] (Test|Suite)|recorded an issue|^↳|error:|\*\* TEST/.test(l)).join("\n");
}

/** One app-hosted unit test class (ISC-161, ISC-162, ISC-189). No door: these tests touch no network. */
async function unit(cls: string, mac: boolean): Promise<boolean> {
  if (!/^[A-Z][A-Za-z0-9]*Tests$/.test(cls)) throw new Error(`not a test class name: ${cls}`);
  const dir = evidenceDir(`unit-${cls}${mac ? "-mac" : ""}`);
  const sim = mac ? null : findSimulator(SIMULATOR);
  try {
    if (sim) boot(sim);
    console.log(mac ? "destination: this Mac" : `simulator: ${sim!.name} ${sim!.udid}`);
    const run = runUnitClass(cls, dir, sim);
    console.log(unitSummary(run));
    console.log(`evidence: ${dir}`);
    return run.exitCode === 0;
  } finally {
    if (sim) shutdown(sim);
  }
}

/**
 * The Mac window (ISC-158). First the app-hosted MacWindowTests read, inside the running Debug app, the size the window
 * opened at and the minimum AppKit holds a resize to. Then the Release app is built, launched fresh in the background
 * (`open -g -n -F`, so it never becomes the active app and never asks for Touch ID or reaches the hub), and its window's
 * size is read from the window server; the app is then quit.
 */
async function macWindow(): Promise<boolean> {
  const dir = evidenceDir("mac-window");
  const run = runUnitClass("MacWindowTests", dir, null);
  console.log(unitSummary(run));
  const hosted = run.exitCode === 0;

  const b = Bun.spawnSync([
    "xcodebuild", "build", "-project", PROJECT, "-scheme", "Sentinel", "-configuration", "Release",
    "-destination", "generic/platform=macOS", "-derivedDataPath", DERIVED,
  ], { cwd: NATIVE, timeout: TEST_LIMIT_MS });
  if (b.exitCode !== 0) {
    console.log("the Release Mac app did not build");
    return false;
  }
  const app = join(DERIVED, "Build", "Products", "Release", "Sentinel.app");
  const exe = join(app, "Contents", "MacOS", "Sentinel");
  Bun.spawnSync(["open", "-g", "-n", "-F", app]);
  let pid = 0;
  let bounds: { Width: number; Height: number }[] = [];
  let screenLocked = false;
  try {
    for (let i = 0; i < 40 && bounds.length === 0; i++) {
      await Bun.sleep(500);
      pid = Number(Bun.spawnSync(["pgrep", "-n", "-f", exe]).stdout.toString().trim()) || 0;
      if (!pid) continue;
      const w = Bun.spawnSync(["xcrun", "swift", join(NATIVE, "tools", "lib", "window-bounds.swift"), String(pid)], { timeout: 120_000 });
      if (w.exitCode === 3) { screenLocked = true; break; }
      try { bounds = JSON.parse(w.stdout.toString()) as typeof bounds; } catch { bounds = []; }
    }
  } finally {
    if (pid) Bun.spawnSync(["kill", String(pid)]);
  }
  const opened = bounds.length === 1 && bounds[0]!.Width === 1100 && bounds[0]!.Height === 760;
  console.log(`Release app (pid ${pid || "none"}) windows from the window server: ${JSON.stringify(bounds)}; opens at 1100 by 760: ${opened}`);
  if (screenLocked) console.log("cannot judge: the screen is locked, so no window is on screen; unlock the Mac and run again");
  writeFileSync(join(dir, "release-window.json"), JSON.stringify({ pid, bounds }, null, 2));
  console.log(`evidence: ${dir}`);
  return hosted && opened;
}

/** LaunchTests with no address must fail on its own guard, and the app must never have launched. */
async function noDoorGuard(): Promise<boolean> {
  const dir = evidenceDir("no-door-guard");
  const sim = findSimulator(SIMULATOR);
  try {
    boot(sim);
    setFaceID(sim, false);
    const run = await runClass(sim, "LaunchTests", null, dir);
    const text = readFileSync(run.log, "utf8");
    const guarded = text.includes("No local door address was given");
    const a = Bun.spawnSync(["xcrun", "xcresulttool", "get", "test-results", "activities", "--path", run.result,
      "--test-id", "LaunchTests/testLockFirst()", "--format", "json"]);
    const activities = a.stdout.toString();
    const launched = /"title"\s*:\s*"Launch /.test(activities);
    console.log(`class failed: ${run.exitCode !== 0}; guard message: ${guarded}; activities read: ${a.exitCode === 0}; app launched: ${launched}`);
    console.log(`evidence: ${dir}`);
    return run.exitCode !== 0 && guarded && a.exitCode === 0 && !launched;
  } finally {
    shutdown(sim);
  }
}

const [command, ...rest] = process.argv.slice(2);
let passed: boolean;
if (command === "ui" && rest[0]) passed = await ui(rest[0], rest.includes("--match"));
else if (command === "unit" && rest[0]) passed = await unit(rest[0], rest.includes("--mac"));
else if (command === "mac-window") passed = await macWindow();
else if (command === "no-door-guard") passed = await noDoorGuard();
else usage();
console.log(passed ? "PASS" : "FAIL");
process.exit(passed ? 0 : 1);
