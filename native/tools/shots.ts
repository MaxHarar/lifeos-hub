#!/usr/bin/env bun
/**
 * shots.ts: captures the Surface states of native PLAN § 16 in the simulators, against a local door.
 *
 *   bun native/tools/shots.ts touch [--only phone|pad] [--no-build] [--into <folder>]
 *
 * Per device run: one local door (the working tree's door, so Sentinel's own cards are on; throwaway state; a 600 s
 * approval window), a proxy in front of it whose address the app is given, and a control port the UI test
 * (`ShotTests`) calls. Through the control port the test seeds the door as another device ("browser-sh07"), posts an
 * alert, enrols Face ID (a matching face is then posted every 1.5 s), cuts the proxy so the hub is out of reach, and
 * asks for a capture: `xcrun simctl io <udid> screenshot`, saved as native/shots/<name>.png, or native/shots/<folder>/<name>.png
 * with `--into <folder>` (letters, digits and hyphens). Nothing here talks to
 * the real hub. One simulator at a time; the door, the proxy, the control port and the simulator are stopped at the
 * end, also when a step fails.
 * SENTINEL_DERIVED_DATA picks the derived data folder (default: a folder in the system temporary directory).
 */
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HUB, startLocalDoor, type LocalDoor } from "./lib/local-door";
import { boot, findSimulator, matchFace, setFaceID, shutdown, type Simulator } from "./lib/simulator";

const NATIVE = join(HUB, "native");
const SHOTS = join(NATIVE, "shots");
/** Where captures go: native/shots, or a folder inside it named by `--into`. */
let shotsDir = SHOTS;
const PROJECT = join(NATIVE, "Sentinel.xcodeproj");
const DERIVED = process.env.SENTINEL_DERIVED_DATA || join(tmpdir(), "sentinel-dd");
const SEED_DEVICE = "browser-sh07";
const SHOT_NAME = /^(iphone|ipad)-[A-Za-z0-9-]+$/;
const MATCH_EVERY_MS = 1500;
const TEST_LIMIT_MS = 30 * 60_000;
const DEVICES = {
  phone: { simulator: "iPhone 17 Pro", test: "testPhone" },
  pad: { simulator: "iPad Pro 13-inch (M5)", test: "testPad" },
} as const;
export type Kind = keyof typeof DEVICES;

function usage(): never {
  console.error("usage: bun native/tools/shots.ts touch [--only phone|pad] [--no-build] [--into <folder>]");
  process.exit(2);
}

/** The first port from 4800 to 4899 that nothing listens on, found by listening on it. */
export function freePort(): number {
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

export function simctl(args: string[], timeoutMs = 120_000): { ok: boolean; out: string } {
  const p = Bun.spawnSync(["xcrun", "simctl", ...args], { timeout: timeoutMs });
  return { ok: p.exitCode === 0, out: p.stdout.toString() + p.stderr.toString() };
}

export function evidenceDir(command: string): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const dir = join(HUB, ".harness", "evidence", "native", `${stamp}-${command}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** The proxy the app talks to. `stop(true)` drops every connection and refuses new ones: the hub is gone. */
function startProxy(port: number, target: string) {
  return Bun.serve({
    hostname: "127.0.0.1",
    port,
    idleTimeout: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const headers = new Headers(req.headers);
      headers.delete("host");
      const body = req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer();
      try {
        return await fetch(`${target}${url.pathname}${url.search}`, { method: req.method, headers, body, redirect: "manual" });
      } catch {
        return new Response("the door did not answer", { status: 502 });
      }
    },
  });
}

interface Context {
  sim: Simulator;
  door: LocalDoor;
  proxy: ReturnType<typeof startProxy>;
  matcher: ReturnType<typeof setInterval> | null;
  taken: string[];
}

async function token(door: LocalDoor): Promise<string> {
  const r = await fetch(`${door.url}/session`, { signal: AbortSignal.timeout(5000) });
  const body: unknown = await r.json();
  const t = typeof body === "object" && body !== null ? (body as { token?: unknown }).token : undefined;
  if (typeof t !== "string" || !t) throw new Error("the door's /session gave no token");
  return t;
}

/** A message from another device. `watch` false drops the stream once the door has accepted it, so the door sees
 * nobody watching (a reply becomes a card; an approval or a question waits in the feed). */
async function ask(door: LocalDoor, text: string, watch: boolean): Promise<{ accepted: boolean; events: number }> {
  const res = await fetch(`${door.url}/ask`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-hub-token": await token(door) },
    body: JSON.stringify({ text, device: SEED_DEVICE, client_id: `shots-${crypto.randomUUID().slice(0, 8)}` }),
  });
  if (!res.ok || !res.body) throw new Error(`/ask answered ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let accepted = false;
  let events = 0;
  const limit = Date.now() + 150_000;
  while (Date.now() < limit) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let at: number;
    while ((at = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, at).trim();
      buffer = buffer.slice(at + 1);
      if (!line) continue;
      events++;
      try {
        if ((JSON.parse(line) as { type?: unknown }).type === "accepted") accepted = true;
      } catch {
        // Not JSON: counted, not read.
      }
    }
    if (!watch && accepted) {
      await reader.cancel();
      break;
    }
  }
  return { accepted, events };
}

async function alert(door: LocalDoor, title: string, text: string): Promise<unknown> {
  const res = await fetch(`${door.url}/alert`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-hub-token": await token(door) },
    body: JSON.stringify({ key: `shots-${crypto.randomUUID().slice(0, 8)}`, title, text, severity: "high", source: "vigil" }),
  });
  if (!res.ok) throw new Error(`/alert answered ${res.status}: ${(await res.text()).slice(0, 300)}`);
  return res.json();
}

function capture(ctx: Context, name: string): string {
  const path = join(shotsDir, `${name}.png`);
  const r = simctl(["io", ctx.sim.udid, "screenshot", "--type=png", path], 60_000);
  if (!r.ok) throw new Error(`simctl screenshot failed: ${r.out.slice(0, 300)}`);
  ctx.taken.push(path);
  console.log(`  shot: ${path}`);
  return path;
}

function startControl(port: number, ctx: Context) {
  const json = (body: unknown, status = 200) => Response.json(body, { status });
  return Bun.serve({
    hostname: "127.0.0.1",
    port,
    idleTimeout: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const q = url.searchParams;
      try {
        switch (url.pathname) {
          case "/snap": {
            const name = q.get("name") ?? "";
            if (!SHOT_NAME.test(name)) return json({ ok: false, error: "bad name" }, 400);
            const delay = Math.max(0, Math.min(10_000, Number(q.get("delay") ?? "0") || 0));
            if (q.get("async") === "1") {
              setTimeout(() => {
                try { capture(ctx, name); } catch (e) { console.error(`  shot ${name} failed: ${(e as Error).message}`); }
              }, delay);
              return json({ ok: true, scheduled: name });
            }
            if (delay) await Bun.sleep(delay);
            return json({ ok: true, path: capture(ctx, name) });
          }
          case "/ask": {
            const text = q.get("text") ?? "";
            if (!text || text.length > 200) return json({ ok: false, error: "bad text" }, 400);
            const r = await ask(ctx.door, text, q.get("watch") === "1");
            console.log(`  seeded: "${text}" (accepted ${r.accepted}, ${r.events} events)`);
            return json({ ok: true, ...r });
          }
          case "/alert": {
            const r = await alert(ctx.door, (q.get("title") ?? "").slice(0, 140), (q.get("text") ?? "").slice(0, 1000));
            console.log(`  alert posted: ${JSON.stringify(r)}`);
            return json({ ok: true, alert: r });
          }
          case "/cut": {
            ctx.proxy.stop(true);
            console.log("  the proxy is cut: the hub is out of reach");
            return json({ ok: true });
          }
          case "/face": {
            const on = q.get("on") === "1";
            if (ctx.matcher) clearInterval(ctx.matcher);
            ctx.matcher = null;
            setFaceID(ctx.sim, on);
            if (on) {
              ctx.matcher = setInterval(() => {
                try { matchFace(ctx.sim); } catch (e) { console.error(`  (Face ID match not posted: ${(e as Error).message})`); }
              }, MATCH_EVERY_MS);
            }
            console.log(`  Face ID ${on ? "enrolled, matching every 1.5 s" : "not enrolled"}`);
            return json({ ok: true, enrolled: on });
          }
          default:
            return json({ ok: false, error: "no such control" }, 404);
        }
      } catch (e) {
        return json({ ok: false, error: (e as Error).message }, 500);
      }
    },
  });
}

export function build(dir: string): boolean {
  const sim = findSimulator(DEVICES.phone.simulator);
  const log = join(dir, "build.log");
  console.log(`building for testing (log: ${log})`);
  const p = Bun.spawnSync([
    "xcodebuild", "build-for-testing", "-project", PROJECT, "-scheme", "Sentinel", "-configuration", "Debug",
    "-destination", `platform=iOS Simulator,id=${sim.udid}`, "-derivedDataPath", DERIVED,
  ], { cwd: NATIVE, stdout: Bun.file(log), stderr: Bun.file(join(dir, "build.err.log")), timeout: 40 * 60_000 });
  const text = readFileSync(log, "utf8");
  const last = text.trim().split("\n").slice(-1)[0] ?? "";
  console.log(`  ${last}`);
  return p.exitCode === 0;
}

/** One UI test run on one simulator, with the door, the proxy and the control port of this file around it. */
export interface Drive {
  /** The `-only-testing` identifier, such as `SentinelUITests/ShotTests/testPhone`. */
  test: string;
  /** The stem of the run's `.xcresult` and `.log` in the evidence folder. */
  name: string;
  /** More `TEST_RUNNER_` variables for the test. */
  env?: Record<string, string>;
  /** Called once the simulator is booted and set, before the test starts. */
  before?: (sim: Simulator) => void | Promise<void>;
  /** Called after the test, while the simulator is still booted; its findings join the run's result. */
  after?: (sim: Simulator) => string[] | Promise<string[]>;
}

async function device(kind: Kind, dir: string): Promise<{ passed: boolean; taken: string[] }> {
  const r = await drive(kind, dir, { test: `SentinelUITests/ShotTests/${DEVICES[kind].test}`, name: kind });
  return { passed: r.passed, taken: r.taken };
}

export async function drive(kind: Kind, dir: string, run: Drive): Promise<{ passed: boolean; taken: string[]; findings: string[] }> {
  const spec = DEVICES[kind];
  const sim = findSimulator(spec.simulator);
  let door: LocalDoor | null = null;
  let proxy: ReturnType<typeof startProxy> | null = null;
  let control: ReturnType<typeof startControl> | null = null;
  let ctx: Context | null = null;
  try {
    door = await startLocalDoor(freePort(), { HUB_DEV_WINDOW_S: "600" }, "tree");
    const proxyPort = freePort();
    proxy = startProxy(proxyPort, door.url);
    ctx = { sim, door, proxy, matcher: null, taken: [] };
    const controlPort = freePort();
    control = startControl(controlPort, ctx);
    const appURL = `http://127.0.0.1:${proxyPort}`;
    const controlURL = `http://127.0.0.1:${controlPort}`;
    console.log(`${kind}: door ${door.url} (working tree, throwaway state), app address ${appURL}, control ${controlURL}`);

    boot(sim);
    simctl(["ui", sim.udid, "appearance", "light"]);
    simctl(["ui", sim.udid, "content_size", "large"]);
    simctl(["status_bar", sim.udid, "override", "--time", "9:41", "--batteryState", "charged", "--batteryLevel", "100",
      "--wifiBars", "3", "--cellularMode", "active", "--cellularBars", "4"]);
    const mic = simctl(["privacy", sim.udid, "grant", "microphone", "com.maxharar.sentinel"]);
    console.log(`simulator: ${sim.name} ${sim.udid}; microphone grant ${mic.ok ? "set" : `not set (${mic.out.trim().slice(0, 120)})`}`);
    if (run.before) await run.before(sim);

    const result = join(dir, `${run.name}.xcresult`);
    const log = join(dir, `${run.name}.log`);
    const env: Record<string, string | undefined> = {
      ...process.env, ...(run.env ?? {}), TEST_RUNNER_SENTINEL_DOOR: appURL, TEST_RUNNER_SENTINEL_SHOTS: controlURL,
    };
    const child = Bun.spawn([
      "xcodebuild", "test-without-building", "-project", PROJECT, "-scheme", "Sentinel", "-configuration", "Debug",
      "-destination", `platform=iOS Simulator,id=${sim.udid}`, "-derivedDataPath", DERIVED,
      `-only-testing:${run.test}`, "-resultBundlePath", result,
    ], { cwd: NATIVE, env, stdout: Bun.file(log), stderr: "pipe" });
    const limit = setTimeout(() => child.kill("SIGKILL"), TEST_LIMIT_MS);
    const exitCode = await child.exited;
    clearTimeout(limit);
    const text = readFileSync(log, "utf8");
    const lines = text.split("\n").filter((l) => /Test (Case|Suite) .*(passed|failed)|error:|\*\* TEST|Not on screen|^AUDIT /.test(l));
    console.log(lines.slice(0, 80).join("\n"));
    console.log(`evidence: ${result} and ${log}`);
    const findings = run.after ? await run.after(sim) : [];
    return { passed: exitCode === 0 && findings.length === 0, taken: ctx.taken, findings };
  } finally {
    if (ctx?.matcher) clearInterval(ctx.matcher);
    control?.stop(true);
    proxy?.stop(true);
    if (door) await door.stop();
    simctl(["status_bar", sim.udid, "clear"]);
    shutdown(sim);
  }
}

if (import.meta.main) {
  const [command, ...rest] = process.argv.slice(2);
  if (command !== "touch") usage();
  const only = rest.includes("--only") ? rest[rest.indexOf("--only") + 1] : undefined;
  if (only !== undefined && only !== "phone" && only !== "pad") usage();
  const kinds: Kind[] = only ? [only] : ["phone", "pad"];
  const into = rest.includes("--into") ? rest[rest.indexOf("--into") + 1] : undefined;
  if (into !== undefined && !/^[A-Za-z0-9-]{1,40}$/.test(into)) usage();
  if (into) shotsDir = join(SHOTS, into);
  mkdirSync(shotsDir, { recursive: true });
  const dir = evidenceDir("shots");
  if (!rest.includes("--no-build") && !build(dir)) {
    console.log("FAIL: the build for testing failed");
    process.exit(1);
  }
  let passed = true;
  for (const kind of kinds) {
    const r = await device(kind, dir);
    passed &&= r.passed;
    for (const path of r.taken) {
      const size = existsSync(path) ? statSync(path).size : 0;
      console.log(`  ${kind}: ${path} (${size} bytes)`);
    }
  }
  console.log(passed ? "PASS" : "FAIL");
  process.exit(passed ? 0 : 1);
}
