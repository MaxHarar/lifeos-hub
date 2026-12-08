/**
 * Door and thread tests with a scripted runner and a scripted identity, so every check is deterministic.
 * The live checks against the real hub and the real model are in live.ts.
 *
 * Exports added for F9 are read through the namespace `D`, so this file still loads against an older door
 * and each criterion's test fails on its own assertion there rather than at import.
 */
import { beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as D from "../door/door";
import { plantedIn, TOOL_SERVER_FLAGS, MIN_FREE_BYTES, foldersApart, approvalsProblem, childEnv, classify, claudeArgs, claudeRunner, createDoor, makeIdentify, runCommand, stopCommand, STALE_AFTER_S, staleNote, type Runner } from "../door/door";
import { buildPrompt } from "../door/build-prompt";
import { elevenLabs, SPEAK_LIMIT, speakable, VoiceError, wordErrorRate, type Voice } from "../door/voice";

const PRINCIPAL = "principal@example.com";
const HOST = "hub.test.ts.net";
const ORIGIN = `https://${HOST}`;
const REMOTE = "100.64.0.9";
const SELF = "100.64.0.1";

const newDir = () => mkdtempSync(join(tmpdir(), "hub-door-"));
/** The pid of a process that has already exited, for simulating a door that died holding its lock. */
const deadPid = () => spawnSync("true").pid!;
/** What a crash leaves behind: the lock file still names a process that no longer exists. */
const crash = (dir: string) => writeFileSync(join(dir, "door.lock"), String(deadPid()));

type MakeOpts = {
  dir?: string; run?: Runner; login?: string | null; appDir?: string;
  identify?: D.Identify; tickMs?: number; stopGraceMs?: number; log?: (line: string) => void;
};
function make(opts: MakeOpts = {}) {
  const dir = opts.dir ?? newDir();
  const calls: Array<{ text: string; resume: boolean; sessionId: string }> = [];
  const run: Runner = opts.run ?? (async ({ text, resume, sessionId, onDelta }) => {
    calls.push({ text, resume, sessionId });
    onDelta("re:"); onDelta(text);
    return { ok: true, text: `re:${text}` };
  });
  const door = createDoor({
    stateDir: dir, principalLogin: PRINCIPAL, allowedHosts: [HOST], allowedOrigins: [ORIGIN],
    identify: opts.identify ?? (async () => (opts.login === undefined ? PRINCIPAL : opts.login)),
    isLocal: (ip) => ip === SELF || ip === "127.0.0.1",
    run, commit: "testsha", appDir: opts.appDir, tickMs: opts.tickMs, stopGraceMs: opts.stopGraceMs, log: opts.log ?? (() => {}),
  });
  const req = (path: string, init: RequestInit & { host?: string | null; from?: string } = {}) => {
    const headers = new Headers(init.headers);
    if (init.host !== null) headers.set("host", init.host ?? HOST);
    return door.handle(new Request(`http://${HOST}${path}`, { ...init, headers }), init.from ?? REMOTE);
  };
  const postJson = (path: string, body: unknown, extra: Record<string, string> = {}, from?: string) =>
    req(path, { method: "POST", headers: { "content-type": "application/json", "x-hub-token": door.thread.state.token, ...extra }, body: JSON.stringify(body), from });
  const post = (text: string, device: string, extra: Record<string, string>, from?: string) => postJson("/ask", { text, device }, extra, from);
  const ask = (text: string, device = "phone", extra: Record<string, string> = {}) => post(text, device, extra);
  const stop = (device: string, extra: Record<string, string> = {}, from?: string) => postJson("/stop", { device }, extra, from);
  const health = async () => (await req("/health")).json();
  return { door, dir, calls, req, ask, post, postJson, stop, health };
}
const events = async (res: Response) => (await res.text()).trim().split("\n").map((l) => JSON.parse(l));
const logRows = (dir: string) => (existsSync(join(dir, "thread.jsonl")) ? readFileSync(join(dir, "thread.jsonl"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
/** A body that is produced only as it is read, so a test can tell how much of it the door pulled. */
function lazyBody(totalBytes: number, chunk = 1024 * 1024, fill = 0x61) {
  const seen = { pulled: 0 };
  const body = new ReadableStream<Uint8Array>({
    pull(c) {
      if (seen.pulled >= totalBytes) { c.close(); return; }
      const n = Math.min(chunk, totalBytes - seen.pulled);
      seen.pulled += n;
      c.enqueue(new Uint8Array(n).fill(fill));
    },
  });
  return { body, seen };
}

describe("door", () => {
  test("ask streams: deltas, then a completion marker carrying the thread id (ISC-19)", async () => {
    const { ask, door } = make();
    const ev = await events(await ask("hello"));
    expect(ev[0].type).toBe("accepted");
    expect(ev.filter((e) => e.type === "delta").map((e) => e.text).join("")).toBe("re:hello");
    expect(ev.at(-1)).toMatchObject({ type: "done", thread_id: door.thread.state.thread_id });
  });

  test("identity: the principal's login from another node is answered (ISC-20)", async () => {
    const { req } = make();
    expect((await req("/session")).status).toBe(200);
  });

  test("identity lookup: local addresses are nobody, failures are not cached, successes are (ISC-20)", async () => {
    let lookups = 0, answer: D.Identity | null = null, clock = 0;
    const identify = makeIdentify(async () => { lookups++; return answer; }, (ip) => ip === SELF || ip === "127.0.0.1", () => clock);
    const r = new Request("http://x/");
    expect(await identify("127.0.0.1", r)).toBeNull();
    expect(await identify(SELF, r)).toBeNull();
    expect(await identify("", r)).toBeNull();
    expect(lookups).toBe(0);
    expect(await identify(REMOTE, r)).toBeNull();
    answer = { login: PRINCIPAL, node: "phone" };
    expect(await identify(REMOTE, r)).toEqual({ login: PRINCIPAL, node: "phone" }); // the earlier failure was not remembered
    answer = { login: "someone-else@example.com", node: "x" };
    expect(await identify(REMOTE, r)).toEqual({ login: PRINCIPAL, node: "phone" }); // within the minute, the cached identity stands
    expect(lookups).toBe(2);
    clock = 61_000;
    expect(await identify(REMOTE, r)).toMatchObject({ login: "someone-else@example.com" });
  });

  test("lookup failed: when the identity lookup itself fails the answer is 503 try again, never 403, and nothing runs (ISC-101)", async () => {
    const { req, ask, door, dir } = make({ identify: async () => { throw new Error("tailscaled is not answering"); } });
    for (const p of ["/session", "/thread", "/feed", "/health"]) {
      const res = await req(p);
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ error: "identity_unavailable" });
    }
    const sent = await ask("hello");
    expect(sent.status).toBe(503);
    expect(await sent.json()).toEqual({ error: "identity_unavailable" });
    expect(door.spawnCount()).toBe(0);
    expect(logRows(dir)).toHaveLength(0);
    // A known stranger is still refused, not asked to try again.
    expect((await make({ login: "stranger@example.com" }).req("/session")).status).toBe(403);
    // The lookup's own failure is not remembered: the next call asks again.
    let fail = true;
    const identify = makeIdentify(async () => { if (fail) throw new D.IdentityUnavailable("down"); return { login: PRINCIPAL, node: "laptop" }; }, () => false);
    await expect(identify(REMOTE, new Request("http://x/"))).rejects.toBeInstanceOf(D.IdentityUnavailable);
    fail = false;
    expect(await identify(REMOTE, new Request("http://x/"))).toEqual({ login: PRINCIPAL, node: "laptop" });
  });

  test("lookup failed: tailscale's answer gives the login and the device's name; unreadable output is a failed lookup (ISC-101)", () => {
    const out = JSON.stringify({ Node: { Name: "max-iphone.tail1234.ts.net.", ComputedName: "max-iphone", Hostinfo: { Hostname: "iPhone" } }, UserProfile: { LoginName: PRINCIPAL } });
    expect(D.parseWhois(out)).toEqual({ login: PRINCIPAL, node: "max-iphone" });
    expect(D.parseWhois(JSON.stringify({ Node: { Name: "laptop.tail1234.ts.net." }, UserProfile: { LoginName: PRINCIPAL } }))).toEqual({ login: PRINCIPAL, node: "laptop" });
    expect(D.parseWhois(JSON.stringify({ Node: { Name: "tagged-server" } }))).toBeNull();
    expect(() => D.parseWhois("not json")).toThrow(D.IdentityUnavailable);
  });

  test("foreign caller: 403 and no model run (ISC-21)", async () => {
    for (const login of ["stranger@example.com", null]) {
      const { ask, req, door, dir } = make({ login });
      expect((await ask("hi")).status).toBe(403);
      expect((await req("/thread")).status).toBe(403);
      expect((await req("/session")).status).toBe(403);
      expect((await req("/health")).status).toBe(403);
      expect(door.spawnCount()).toBe(0);
      expect(logRows(dir)).toHaveLength(0);
    }
  });

  test("local caller: the hub itself is never the principal, and may read only health (ISC-61)", async () => {
    const { req, post, door, dir } = make(); // identify would say "principal" for anyone
    for (const from of [SELF, "127.0.0.1"]) {
      expect((await req("/session", { from })).status).toBe(403);
      expect((await req("/thread", { from })).status).toBe(403);
      expect((await req("/", { from })).status).toBe(403);
      expect((await post("do something as the principal", "x", {}, from)).status).toBe(403);
      expect((await req("/health", { from })).status).toBe(200);
    }
    expect(door.spawnCount()).toBe(0);
    expect(logRows(dir)).toHaveLength(0);
  });

  test("serialized: simultaneous asks are answered in arrival order, none lost (ISC-23)", async () => {
    let running = 0, overlap = false;
    const order: string[] = [];
    const run: Runner = async ({ text }) => {
      if (++running > 1) overlap = true;
      await Bun.sleep(text === "first" ? 60 : 5);
      order.push(text); running--;
      return { ok: true, text: `re:${text}` };
    };
    const { ask, dir } = make({ run });
    const [a, b, c] = [ask("first", "phone"), ask("second", "laptop"), ask("third", "phone")];
    await Promise.all([a, b, c].map(async (p) => events(await p)));
    expect(overlap).toBe(false);
    expect(order).toEqual(["first", "second", "third"]);
    const rows = logRows(dir);
    expect(rows.filter((r) => r.role === "user").map((r) => r.text)).toEqual(["first", "second", "third"]);
    expect(rows.filter((r) => r.role === "assistant").map((r) => r.text)).toEqual(["re:first", "re:second", "re:third"]);
  });

  test("turns never collide: a message arriving after an earlier reply gets its own turn (ISC-23)", async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    const { ask, dir, door } = make({ run: async ({ text }) => { if (text === "B") await held; return { ok: true, text: `re:${text}` }; } });
    const a = ask("A"), b = ask("B");
    await events(await a);
    const c = ask("C");
    release();
    await Promise.all([b, c].map(async (p) => events(await p)));
    await door.idle();
    const rows = logRows(dir), users = rows.filter((r) => r.role === "user");
    expect(new Set(users.map((r) => r.turn)).size).toBe(3);
    for (const u of users) expect(rows.find((r) => r.role === "assistant" && r.turn === u.turn)?.text).toBe(`re:${u.text}`);
    expect(rows.map((r) => r.id)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  test("health: status, commit and last message time (ISC-24)", async () => {
    const { health, ask } = make();
    await events(await ask("x"));
    const h = await health();
    expect(h).toMatchObject({ status: "ok", commit: "testsha" });
    expect(Number.isNaN(Date.parse(h.last_message_at))).toBe(false);
  });

  test("busy: health says whether a run is in progress and how many wait, and a waiting turn is told so (ISC-90)", async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    const { ask, health, door } = make({ run: async ({ text }) => { if (text === "A") await held; return { ok: true, text: `re:${text}` }; } });
    expect(await health()).toMatchObject({ busy: false, queued: 0 });
    const a = await ask("A");
    await Bun.sleep(10);
    expect(await health()).toMatchObject({ busy: true, queued: 0 });
    const b = await ask("B");
    expect(await health()).toMatchObject({ busy: true, queued: 1 });
    release();
    await events(a);
    const bEvents = await events(b);
    expect(bEvents.slice(0, 2).map((e) => e.type)).toEqual(["accepted", "queued"]);
    expect(bEvents[1]).toEqual({ type: "queued", ahead: 1 });
    await door.idle();
    expect(await health()).toMatchObject({ busy: false, queued: 0 });
  });

  test("queue: three turns may wait behind the one running; the next is refused with 429 and stored nowhere", async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    const { ask, dir, door } = make({ run: async ({ text }) => { if (text === "A") await held; return { ok: true, text: `re:${text}` }; } });
    const accepted = [await ask("A")];
    await Bun.sleep(5);
    for (const t of ["B", "C", "D"]) accepted.push(await ask(t));
    expect(accepted.map((r) => r.status)).toEqual([200, 200, 200, 200]);
    const full = await ask("E");
    expect(full.status).toBe(429);
    expect((await full.json()).error.code).toBe("queue_full");
    expect(logRows(dir).filter((r) => r.role === "user").map((r) => r.text)).toEqual(["A", "B", "C", "D"]);
    release();
    await Promise.all(accepted.map(events));
    await door.idle();
    expect((await ask("F")).status).toBe(200);
  });

  test("tick: a live stream says it is alive while the turn runs", async () => {
    const { ask } = make({ tickMs: 15, run: async () => { await Bun.sleep(80); return { ok: true, text: "done" }; } });
    const ev = await events(await ask("slow"));
    expect(ev.filter((e) => e.type === "tick").length).toBeGreaterThanOrEqual(2);
    expect(ev.at(-1).type).toBe("done");
  });

  test("run failure: typed error, and the message is still in the log (ISC-25)", async () => {
    const { ask, dir } = make({ run: async () => ({ ok: false, text: "", code: "usage_limit", message: "window exhausted" }) });
    const ev = await events(await ask("keep me"));
    expect(ev.at(-1)).toMatchObject({ type: "error", code: "usage_limit" });
    const rows = logRows(dir);
    expect(rows[0]).toMatchObject({ role: "user", text: "keep me" });
    expect(rows[1]).toMatchObject({ role: "system", status: "error", code: "usage_limit" });
    const thrown = make({ run: async () => { throw new Error("boom"); } });
    expect((await events(await thrown.ask("y"))).at(-1)).toMatchObject({ type: "error", code: "run_failed" });
  });

  test("door failure: an internal error is a typed error and never wedges later turns (ISC-25)", async () => {
    const { ask, door, dir } = make();
    const real = door.thread.append.bind(door.thread);
    let thrown = false;
    door.thread.append = ((row: Parameters<typeof real>[0]) => { if (row.role === "assistant" && !thrown) { thrown = true; throw new Error("disk full"); } return real(row); }) as typeof door.thread.append;
    expect((await events(await ask("one"))).at(-1)).toMatchObject({ type: "error", code: "door_failed" });
    expect((await events(await ask("two"))).at(-1).type).toBe("done");
    expect(logRows(dir).at(-1)).toMatchObject({ role: "assistant", text: "re:two" });
  });

  test("turn log: one line per turn with its number, time, result, exit status and the end of stderr, and nothing secret", async () => {
    const lines: string[] = [];
    const { ask } = make({ log: (l) => lines.push(l), run: async () => ({ ok: false, text: "", code: "run_failed", message: "m", exit: 1, stderrTail: "warn: key sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789 rejected\nlast line" }) });
    await events(await ask("my private plan for tomorrow"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^\[door\] turn=1 ms=\d+ result=run_failed exit=1 stderr=".*last line"$/);
    expect(lines[0]).not.toContain("sk-ant");
    expect(lines[0]).not.toContain("private plan");
    expect(D.turnLogLine({ turn: 2, ms: 3.4, code: "ok" })).toBe('[door] turn=2 ms=3 result=ok exit=none stderr=""');
  });

  test("csrf: no token, wrong token, a foreign Origin and a null Origin are rejected and add no row (ISC-48)", async () => {
    const { req, ask, door, dir } = make();
    const body = JSON.stringify({ text: "evil", device: "x" });
    const noToken = await req("/ask", { method: "POST", headers: { "content-type": "application/json" }, body });
    const wrong = await req("/ask", { method: "POST", headers: { "content-type": "application/json", "x-hub-token": "nope" }, body });
    const simple = await req("/ask", { method: "POST", headers: { "content-type": "text/plain" }, body }); // what a no-cors page can send
    const foreign = await ask("evil", "x", { origin: "https://evil.example" });
    const sandboxed = await ask("evil", "x", { origin: "null" });
    expect([noToken.status, wrong.status, simple.status, foreign.status, sandboxed.status]).toEqual([403, 403, 403, 403, 403]);
    const notJson = await req("/ask", { method: "POST", headers: { "content-type": "text/plain", "x-hub-token": door.thread.state.token }, body });
    expect(notJson.status).toBe(415);
    expect((await req("/ask", { method: "OPTIONS", headers: { origin: "https://evil.example", "access-control-request-headers": "x-hub-token" } })).headers.get("access-control-allow-origin")).toBeNull();
    for (const p of ["/session", "/thread"]) expect((await req(p, { headers: { origin: "https://evil.example" } })).headers.get("access-control-allow-origin")).toBeNull();
    expect(door.spawnCount()).toBe(0);
    expect(logRows(dir)).toHaveLength(0);
    expect((await ask("fine", "x", { origin: ORIGIN })).status).toBe(200);
  });

  test("host allowlist: another name, another port, a trailing dot and no Host are rejected (ISC-49)", async () => {
    const { req, door } = make();
    for (const host of ["evil.example", `${HOST}:9999`, `${HOST}.`, `x.${HOST}`, null]) {
      const res = await req("/ask", { method: "POST", host, headers: { "content-type": "application/json", "x-hub-token": door.thread.state.token }, body: JSON.stringify({ text: "x" }) });
      expect(res.status).toBe(421);
      expect((await req("/session", { host })).status).toBe(421);
    }
    expect((await req("/session", { host: HOST.toUpperCase() })).status).toBe(200);
    expect(door.spawnCount()).toBe(0);
  });

  test("body bound: a message body with no declared length is cut off at the limit, not read to the end", async () => {
    const { req, door, dir } = make();
    const { body, seen } = lazyBody(40 * 1024 * 1024);
    const res = await req("/ask", { method: "POST", headers: { "content-type": "application/json", "x-hub-token": door.thread.state.token }, body, duplex: "half" } as RequestInit);
    expect(res.status).toBe(413);
    expect(seen.pulled).toBeLessThan(4 * 1024 * 1024);
    expect(logRows(dir)).toHaveLength(0);
  });

  test("body bound: the listening server refuses an oversized chunked upload", async () => {
    const door = createDoor({ stateDir: newDir(), principalLogin: PRINCIPAL, allowedHosts: ["127.0.0.1"], allowedOrigins: [], identify: async () => PRINCIPAL, isLocal: () => false, run: async () => ({ ok: true, text: "x" }), log: () => {} });
    const server = D.serveDoor(door, { hostname: "127.0.0.1", port: 0 });
    try {
      const { body } = lazyBody(2 * 1024 * 1024, 64 * 1024);
      const res = await fetch(`http://127.0.0.1:${server.port}/ask`, { method: "POST", headers: { host: "127.0.0.1", "content-type": "application/json", "x-hub-token": door.thread.state.token }, body });
      expect(res.status).toBe(413);
    } finally { server.stop(true); door.close(); }
  });
});

describe("stop", () => {
  test("stop: a run in progress ends within 1 s of Stop from another device, the thread says so, and the next message runs (ISC-87)", async () => {
    const lines: string[] = [];
    const { ask, stop, dir, health } = make({ stopGraceMs: 50, log: (l) => lines.push(l), run: async ({ text }) => (text === "hang" ? new Promise(() => {}) : { ok: true, text: `re:${text}` }) });
    const reading = events(await ask("hang", "phone"));
    await Bun.sleep(20);
    const t0 = performance.now();
    const res = await stop("laptop");
    expect(await res.json()).toEqual({ stopped: true });
    const ev = await reading;
    expect(performance.now() - t0).toBeLessThan(1000);
    expect(ev.at(-1)).toMatchObject({ type: "error", code: "stopped", turn: 1 });
    expect(logRows(dir).at(-1)).toMatchObject({ role: "system", status: "stopped", turn: 1, text: "Stopped from laptop." });
    expect((await events(await ask("next"))).at(-1).type).toBe("done");
    expect(lines.some((l) => /turn=1 .*result=stopped/.test(l))).toBe(true);
    expect(await (await stop("laptop")).json()).toEqual({ stopped: false });
    expect(await health()).toMatchObject({ busy: false });
  });

  test("stop takes the same guards as a message", async () => {
    const { stop, req, ask, door } = make({ stopGraceMs: 10, run: async ({ text }) => (text === "hang" ? new Promise(() => {}) : { ok: true, text }) });
    void ask("hang");
    await Bun.sleep(10);
    expect((await req("/stop", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ device: "x" }) })).status).toBe(403); // no token
    expect((await stop("x", { origin: "https://evil.example" })).status).toBe(403);
    expect((await stop("x", {}, SELF)).status).toBe(403); // the hub itself, so the model's own shell
    const stranger = make({ login: "stranger@example.com" });
    expect((await stranger.stop("x")).status).toBe(403);
    expect((await door.handle(new Request(`http://${HOST}/stop`, { method: "POST", headers: { host: "evil.example", "content-type": "application/json", "x-hub-token": door.thread.state.token }, body: "{}" }), REMOTE)).status).toBe(421);
    expect(await (await stop("phone")).json()).toEqual({ stopped: true });
  });

  test("stop: the real runner ends its whole process group when stopped", async () => {
    const marker = join(newDir(), "pid");
    const ac = new AbortController();
    const runner = claudeRunner({ cwd: tmpdir(), bin: "bash", args: () => ["-c", `cat >/dev/null; sleep 60 & echo $! > ${marker}; wait`], timeoutMs: 30_000 });
    const t0 = performance.now();
    const pending = runner({ text: "x", sessionId: "s", resume: false, onDelta: () => {}, onBoundary: () => {}, onActivity: () => {}, onToolUse: () => {}, signal: ac.signal });
    await Bun.sleep(150);
    ac.abort();
    const r = await pending;
    expect(r).toMatchObject({ ok: false, code: "stopped" });
    expect(performance.now() - t0).toBeLessThan(3000);
    await Bun.sleep(100);
    expect(() => process.kill(Number(readFileSync(marker, "utf8")), 0)).toThrow();
  }, 10_000);
});

describe("app", () => {
  const dist = join(import.meta.dir, "..", "app", "dist");
  beforeAll(() => { const r = spawnSync("bun", [join(import.meta.dir, "..", "deploy", "build-app.ts")], { encoding: "utf8" }); if (r.status !== 0) throw new Error(r.stderr); });

  test("manifest: name, icons at 192 and 512, standalone display, start url (ISC-34)", async () => {
    const { req } = make({ appDir: dist });
    const res = await req("/manifest.webmanifest");
    expect(res.status).toBe(200);
    const m = await res.json();
    expect(m.name).toBe("Sentinel");
    expect(m.display).toBe("standalone");
    expect(m.start_url).toBe("/");
    const pngs = (m.icons as Array<{ src: string; sizes: string; type?: string }>).filter((i) => i.src.endsWith(".png"));
    expect(pngs.map((i) => i.sizes).sort()).toEqual(["192x192", "512x512"]);
    for (const icon of pngs) {
      const png = new Uint8Array(await (await req(icon.src)).arrayBuffer());
      expect([...png.subarray(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
      expect(new DataView(png.buffer).getUint32(16)).toBe(Number(icon.sizes.split("x")[0]));
    }
  });

  test("pages: served only to the principal, with framing forbidden, and only from the fixed list", async () => {
    const { req } = make({ appDir: dist });
    const page = await req("/");
    expect(page.status).toBe(200);
    expect(page.headers.get("x-frame-options")).toBe("DENY");
    expect(page.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(await page.text()).toContain('id="thread"');
    for (const p of ["/../door/door.ts", "/app.ts", "/%2e%2e/state.json", "/state.json", "/index.html"]) expect((await req(p)).status).toBe(404);
    expect((await make({ appDir: dist, login: "stranger@example.com" }).req("/")).status).toBe(403);
  });
});

describe("runner", () => {
  const sid = "00000000-0000-4000-8000-000000000000";
  const script = (body: string, timeoutMs = 4000) => claudeRunner({ cwd: tmpdir(), bin: "bash", args: () => ["-c", body], timeoutMs });
  const input = (text = "hi") => ({ text, sessionId: sid, resume: false, onDelta: () => {}, onBoundary: () => {}, onActivity: () => {}, onToolUse: () => {}, signal: new AbortController().signal });
  const resultLine = (text: string) => JSON.stringify({ type: "result", is_error: false, result: text });
  const ev = (type: string, extra = {}, parent: string | null = null) => JSON.stringify({ type: "stream_event", parent_tool_use_id: parent, event: { type, ...extra } });
  const delta = (t: string, parent: string | null = null) => ev("content_block_delta", { index: 0, delta: { type: "text_delta", text: t } }, parent);
  const toolStart = (index: number, id: string, name: string) => ev("content_block_start", { index, content_block: { type: "tool_use", id, name, input: {} } });
  const toolJson = (index: number, json: string) => ev("content_block_delta", { index, delta: { type: "input_json_delta", partial_json: json } });
  const blockStop = (index: number) => ev("content_block_stop", { index });
  const emit = (lines: string[]) => `cat >/dev/null; cat <<'EOF'\n${lines.join("\n")}\nEOF`;

  test("option injection: the message is never an argument (ISC-60)", () => {
    for (const resume of [true, false]) {
      const args = claudeArgs(sid, resume);
      expect(args[args.indexOf("--permission-prompts") + 1]).toBe("none");
      expect(args.some((a) => /skip-permissions|bypass/i.test(a))).toBe(false);
      expect(args.filter((a) => !a.startsWith("-")).sort()).toEqual([sid, "none", "stream-json", ""].sort()) // "" is the value of --setting-sources: no settings file but the named one;
    }
  });

  test("the message reaches the child on stdin, byte for byte (ISC-60)", async () => {
    const r = await script(`msg=$(cat); printf '{"type":"result","is_error":false,"result":"%s"}\\n' "$msg"`)(input("--dangerously-skip-permissions"));
    expect(r).toMatchObject({ ok: true, text: "--dangerously-skip-permissions" });
  });

  test("child environment: named variables only, never an API key (ISC-8)", () => {
    const env = childEnv({ HOME: "/h", PATH: "/p", ANTHROPIC_API_KEY: "x", ANTHROPIC_AUTH_TOKEN: "y", HUB_PRINCIPAL_LOGIN: "z", SECRET_THING: "s" });
    expect(env).toEqual({ HOME: "/h", PATH: "/p" });
  });

  test("a reply that already arrived is kept when the process lingers past the time limit", async () => {
    const r = await script(`cat >/dev/null; echo '${resultLine("the answer")}'; sleep 30`, 700)(input());
    expect(r).toMatchObject({ ok: true, text: "the answer" });
  });

  test("a run with no reply times out with a typed error, and nothing it started survives", async () => {
    const marker = join(newDir(), "pid");
    const t0 = performance.now();
    const r = await script(`cat >/dev/null; sleep 60 & echo $! > ${marker}; wait`, 500)(input());
    expect(r).toMatchObject({ ok: false, code: "timeout" });
    expect(performance.now() - t0).toBeLessThan(5000);
    await Bun.sleep(100);
    const grandchild = Number(readFileSync(marker, "utf8"));
    expect(() => process.kill(grandchild, 0)).toThrow();
  });

  test("a grandchild holding the output pipe cannot keep the turn from ending", async () => {
    const t0 = performance.now();
    const r = await script(`cat >/dev/null; echo '${resultLine("done")}'; (sleep 30) & exit 0`, 20_000)(input());
    expect(r).toMatchObject({ ok: true, text: "done" });
    expect(performance.now() - t0).toBeLessThan(3000);
  });

  test("whole reply: every message of the turn is stored in order, joined by a blank line, and equals what streamed (ISC-88)", async () => {
    const lines = [
      ev("message_start"), delta("Let me look."), toolStart(1, "toolu_1", "Bash"), toolJson(1, '{"command":'), toolJson(1, '"ls"}'), blockStop(1),
      ev("message_start"), toolStart(0, "toolu_2", "Read"), blockStop(0), // a message that only uses a tool: no boundary for it
      delta("a subagent's own words", "toolu_2"), // not part of the reply
      ev("message_start"), delta("Found it: "), delta("two files."),
      resultLine("Found it: two files."),
    ];
    const seen: string[] = [];
    let streamed = "";
    const r = await script(emit(lines))({ ...input(), onDelta: (t) => { seen.push(`d:${t}`); streamed += t; }, onBoundary: () => { seen.push("boundary"); streamed += "\n\n"; } });
    expect(r.text).toBe("Let me look.\n\nFound it: two files.");
    expect(streamed).toBe(r.text);
    expect(seen).toEqual(["d:Let me look.", "boundary", "d:Found it: ", "d:two files."]);
  });

  test("whole reply: what the door stores is what the client built from the stream (ISC-88)", async () => {
    const lines = [ev("message_start"), delta("First."), ev("message_start"), delta("Second, "), delta("and last."), resultLine("Second, and last.")];
    const { ask, dir } = make({ run: script(emit(lines)) });
    const evs = await events(await ask("go"));
    const built = evs.map((e) => (e.type === "delta" ? e.text : e.type === "boundary" ? "\n\n" : "")).join("");
    const stored = logRows(dir).find((r) => r.role === "assistant").text;
    expect(stored).toBe("First.\n\nSecond, and last.");
    expect(built).toBe(stored);
  });

  test("activity: the stream names each tool as the model starts using it (ISC-89)", async () => {
    const lines = [ev("message_start"), delta("Checking."), toolStart(1, "toolu_1", "Bash"), toolJson(1, "{}"), blockStop(1), ev("message_start"), toolStart(0, "toolu_2", "WebFetch"), blockStop(0), ev("message_start"), delta("Done."), resultLine("Done.")];
    const { ask } = make({ run: script(emit(lines)) });
    const evs = await events(await ask("go"));
    expect(evs.filter((e) => e.type === "activity")).toEqual([{ type: "activity", tool: "Bash" }, { type: "activity", tool: "WebFetch" }]);
    const order = evs.map((e) => e.type).filter((t) => t !== "tick");
    expect(order.indexOf("activity")).toBeGreaterThan(order.indexOf("delta"));
  });

  test("unseen call: the runner reports each tool call it saw, with its full input, from the stream and from the finished message (ISC-86)", async () => {
    const assistant = JSON.stringify({ type: "assistant", parent_tool_use_id: null, message: { content: [{ type: "text", text: "x" }, { type: "tool_use", id: "toolu_3", name: "Write", input: { file_path: "/a", content: "b" } }] } });
    const lines = [ev("message_start"), toolStart(0, "toolu_1", "Bash"), toolJson(0, '{"command":"git '), toolJson(0, 'push"}'), blockStop(0), assistant, resultLine("ok")];
    const seen: Array<[string, string, unknown]> = [];
    await script(emit(lines))({ ...input(), onToolUse: (id, name, i) => seen.push([id, name, i]) });
    expect(seen).toEqual([["toolu_1", "Bash", { command: "git push" }], ["toolu_3", "Write", { file_path: "/a", content: "b" }]]);
  });

  test("exit status and the end of stderr come back with the result", async () => {
    const r = await script(`cat >/dev/null; head -c 3000 /dev/zero | tr '\\0' 'x' >&2; echo LAST >&2; exit 3`)(input());
    expect(r.exit).toBe(3);
    expect(Buffer.byteLength(r.stderrTail ?? "")).toBeLessThanOrEqual(500);
    expect(r.stderrTail?.endsWith("LAST\n")).toBe(true);
  });

  test("failures are named for what they are", async () => {
    expect(classify("", "No conversation found with session ID: abc").code).toBe("no_session");
    expect(classify("Error: Session ID abc is already in use.", "").code).toBe("session_exists");
    expect(classify("", "You have hit your usage limit").code).toBe("usage_limit");
    expect(classify("Invalid API key · Please run /login", "").code).toBe("credential");
    for (const text of ["the API is overloaded", "see my blog in the repo", "listening on port 4010", "HTTP 401 from an upstream site"]) expect(classify("", text).code).toBe("run_failed");
    expect((await script(`cat >/dev/null; echo "No conversation found with session ID: x"`)(input())).code).toBe("no_session");
  });

  test("run limits: the approval window defaults to ten minutes and the run and tool timeouts scale with it", () => {
    expect(D.DEFAULT_WINDOW_S).toBe(600);
    expect(D.runLimits(600_000, true)).toEqual({ runMs: 2_400_000, toolMs: 660_000 });
    expect(D.runLimits(120_000, true)).toEqual({ runMs: 1_800_000, toolMs: 180_000 });
    expect(D.runLimits(600_000, false)).toEqual({ runMs: 600_000 });
  });
});

describe("voice", () => {
  const audio = new Uint8Array([1, 2, 3, 4]);
  function makeVoice(over: Partial<Voice> = {}, login?: string | null) {
    const heard: Array<{ bytes: number; mime: string }> = [], said: string[] = [];
    const voice: Voice = {
      transcribe: async (a, mime) => { heard.push({ bytes: a.length, mime }); return "what is on my calendar"; },
      speak: async (text) => { said.push(text); return { body: new Response("MP3BYTES").body!, type: "audio/mpeg" }; },
      ...over,
    };
    const dir = newDir();
    const door = createDoor({ stateDir: dir, principalLogin: PRINCIPAL, allowedHosts: [HOST], allowedOrigins: [ORIGIN], identify: async () => (login === undefined ? PRINCIPAL : login), isLocal: (ip) => ip === SELF, run: async ({ text }) => ({ ok: true, text: `**Sure.** Here is \`${text}\`` }), voice, log: () => {} });
    const post = (path: string, body: BodyInit, headers: Record<string, string>, from = REMOTE) => door.handle(new Request(`http://${HOST}${path}`, { method: "POST", headers: { host: HOST, ...headers }, body, duplex: "half" } as RequestInit), from);
    const tok = { "x-hub-token": door.thread.state.token };
    return { door, dir, heard, said, post, tok };
  }

  test("transcribe: recorded speech from the principal comes back as text (ISC-37, scripted half)", async () => {
    const v = makeVoice();
    const res = await v.post("/voice/transcribe", audio, { ...v.tok, "content-type": "audio/mp4; codecs=mp4a" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ text: "what is on my calendar" });
    expect(v.heard).toEqual([{ bytes: 4, mime: "audio/mp4" }]);
  });

  test("voice routes take the same guards as a message, and never reach the provider when one fails", async () => {
    const v = makeVoice();
    const a = { "content-type": "audio/webm" }, j = { "content-type": "application/json" };
    expect((await v.post("/voice/transcribe", audio, a)).status).toBe(403); // no token
    expect((await v.post("/voice/transcribe", audio, { ...a, ...v.tok, origin: "https://evil.example" })).status).toBe(403);
    expect((await v.post("/voice/transcribe", audio, { ...a, ...v.tok }, SELF)).status).toBe(403); // the hub itself
    expect((await v.post("/voice/speak", JSON.stringify({ id: 1 }), j)).status).toBe(403);
    expect((await v.post("/voice/transcribe", "not audio", { ...v.tok, "content-type": "text/plain" })).status).toBe(415);
    expect((await v.post("/voice/transcribe", new Uint8Array(0), { ...a, ...v.tok })).status).toBe(400);
    expect((await v.post("/voice/transcribe", audio, { ...a, ...v.tok, "content-length": String(50 * 1024 * 1024) })).status).toBe(413);
    const stranger = makeVoice({}, "stranger@example.com");
    expect((await stranger.post("/voice/transcribe", audio, { ...a, ...stranger.tok })).status).toBe(403);
    expect(v.heard).toHaveLength(0); expect(v.said).toHaveLength(0); expect(stranger.heard).toHaveLength(0);
  });

  test("body bound: a recording with no declared length is cut off at the limit, not read to the end", async () => {
    const v = makeVoice();
    const { body, seen } = lazyBody(40 * 1024 * 1024);
    const res = await v.post("/voice/transcribe", body, { ...v.tok, "content-type": "audio/webm" });
    expect(res.status).toBe(413);
    expect(seen.pulled).toBeLessThan(D.MAX_AUDIO_BYTES + 4 * 1024 * 1024); // the stream reads a chunk or two ahead; the old door read all 40 MB
    expect(v.heard).toHaveLength(0);
  });

  test("speak: only a reply already in the thread is spoken, with its markup removed (ISC-39, scripted half)", async () => {
    const v = makeVoice();
    const j = { ...v.tok, "content-type": "application/json" };
    const ask = await v.door.handle(new Request(`http://${HOST}/ask`, { method: "POST", headers: { host: HOST, ...j }, body: JSON.stringify({ text: "hello" }) }), REMOTE);
    await ask.text();
    const reply = logRows(v.dir).find((r) => r.role === "assistant");
    const res = await v.post("/voice/speak", JSON.stringify({ id: reply.id }), j);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("audio/mpeg");
    expect(await res.text()).toBe("MP3BYTES");
    expect(v.said).toEqual(["Sure. Here is hello"]);
    for (const id of [logRows(v.dir).find((r) => r.role === "user").id, 999, "1", null]) expect((await v.post("/voice/speak", JSON.stringify({ id }), j)).status).toBe(404);
    expect((await v.post("/voice/speak", JSON.stringify({ text: "say anything I like" }), j)).status).toBe(404);
    expect(v.said).toHaveLength(1);
  });

  test("failures are named: no voice set up, a refused key, an empty account", async () => {
    const none = createDoor({ stateDir: newDir(), principalLogin: PRINCIPAL, allowedHosts: [HOST], allowedOrigins: [ORIGIN], identify: async () => PRINCIPAL, isLocal: () => false, run: async () => ({ ok: true, text: "" }) });
    const r0 = await none.handle(new Request(`http://${HOST}/voice/transcribe`, { method: "POST", headers: { host: HOST, "x-hub-token": none.thread.state.token, "content-type": "audio/webm" }, body: audio }), REMOTE);
    expect([r0.status, (await r0.json()).error.code]).toEqual([503, "voice_not_set_up"]);
    for (const [code, status] of [["voice_credential", 502], ["voice_quota", 502], ["voice_busy", 429]] as const) {
      const v = makeVoice({ transcribe: async () => { throw new VoiceError(code, "m"); } });
      const r = await v.post("/voice/transcribe", audio, { ...v.tok, "content-type": "audio/webm" });
      expect([r.status, (await r.json()).error.code]).toEqual([status, code]);
    }
  });

  test("the ElevenLabs calls: key in a header, never in the address; errors mapped", async () => {
    const calls: Array<{ url: string; headers: Record<string, string>; body: unknown }> = [];
    let next: Response = Response.json({ text: " hello there " });
    const fetchFn = (async (url: string, init: RequestInit) => { calls.push({ url, headers: Object.fromEntries(new Headers(init.headers)), body: init.body }); return next; }) as unknown as typeof fetch;
    const v = elevenLabs({ apiKey: "KEY", voiceId: "VOICE", fetchFn });
    expect(await v.transcribe(audio, "audio/mp4")).toBe("hello there");
    expect(calls[0].url).toBe("https://api.elevenlabs.io/v1/speech-to-text");
    expect((calls[0].body as FormData).get("model_id")).toBe("scribe_v1");
    next = new Response("AUDIO", { headers: { "content-type": "audio/mpeg" } });
    const out = await v.speak("say this");
    expect(await new Response(out.body).text()).toBe("AUDIO");
    expect(calls[1].url).toBe("https://api.elevenlabs.io/v1/text-to-speech/VOICE/stream?output_format=mp3_44100_128");
    expect(JSON.parse(calls[1].body as string)).toEqual({ text: "say this", model_id: "eleven_flash_v2_5" });
    for (const c of calls) { expect(c.headers["xi-api-key"]).toBe("KEY"); expect(c.url).not.toContain("KEY"); }
    next = new Response("nope", { status: 401 });
    await expect(v.speak("x")).rejects.toMatchObject({ code: "voice_credential" });
    next = new Response('{"detail":{"status":"quota_exceeded"}}', { status: 401 });
    await expect(v.transcribe(audio, "audio/webm")).rejects.toMatchObject({ code: "voice_credential" });
    next = new Response("quota exceeded", { status: 400 });
    await expect(v.transcribe(audio, "audio/webm")).rejects.toMatchObject({ code: "voice_quota" });
  });

  test("what is said aloud drops markup and keeps the words; long replies are cut at a sentence", () => {
    expect(speakable("## Plan\n\n- **Run** the `deploy` script\n- See [the docs](https://x.example/a)\n\n> note: it's *fast*")).toBe("Plan\nRun the deploy script\nSee the docs\nnote: it's fast");
    expect(speakable("Use this:\n```ts\nconst a = 1\n```\nDone.")).toBe("Use this:\n (code omitted) \nDone.".replace(/[ \t]+/g, " ").replace("\n \n", "\n(code omitted)\n").replace(": (", ":\n("));
    const long = speakable(`${"This is a sentence. ".repeat(200)}`);
    expect(long.length).toBeLessThanOrEqual(SPEAK_LIMIT + 30);
    expect(long.endsWith("sentence. The rest is on screen.")).toBe(true);
    expect(speakable("5 * 3 = 15 and a_b_c stays")).toBe("5 * 3 = 15 and a_b_c stays");
  });

  test("word error rate counts wrong, missing and extra words", () => {
    expect(wordErrorRate("the quick brown fox", "The quick, brown fox.")).toBe(0);
    expect(wordErrorRate("the quick brown fox", "the quick brown box")).toBe(0.25);
    expect(wordErrorRate("the quick brown fox", "the brown fox")).toBe(0.25);
    expect(wordErrorRate("one two", "one two three four")).toBe(1);
    // The same number written three ways is one spoken word; a different number is still wrong.
    expect(wordErrorRate("tomorrow at four", "tomorrow at 4:00")).toBe(0);
    expect(wordErrorRate("tomorrow at four", "Tomorrow at 4.")).toBe(0);
    expect(wordErrorRate("tomorrow at four", "tomorrow at 5:00")).toBeCloseTo(1 / 3);
    expect(wordErrorRate("tomorrow at four", "tomorrow at 4:30")).toBeGreaterThan(0);
  });
});

describe("sentinel on the hub", () => {
  test("the run is given the prompt fresh each time and read access to the memory copies", () => {
    const sid = "00000000-0000-4000-8000-000000000000";
    const args = claudeArgs(sid, true, { promptFile: "/s/prompt.md", readDirs: ["/m/user", "/m/system"] });
    expect(args[args.indexOf("--append-system-prompt-file") + 1]).toBe("/s/prompt.md");
    expect(args[args.indexOf("--system-prompt-snapshot") + 1]).toBe("off");
    expect(args.flatMap((a, i) => (a === "--add-dir" ? [args[i + 1]] : []))).toEqual(["/m/user", "/m/system"]);
    expect(args.slice(-2)).toEqual(["--resume", sid]);
    expect(args.some((a) => /skip-permissions|bypass/i.test(a))).toBe(false);
  });

  test("the prompt is the hub rules followed by his own files, and a missing identity file stops the build", async () => {
    const user = newDir(), hubPrompt = join(newDir(), "hub.md");
    writeFileSync(hubPrompt, "# hub rules\n");
    const put = (f: string, body: string) => { spawnSync("mkdir", ["-p", join(user, f, "..")]); writeFileSync(join(user, f), body); };
    put("DIGITAL_ASSISTANT/DA_IDENTITY.md", "I am the DA");
    put("PRINCIPAL/PRINCIPAL_IDENTITY.md", "He is the principal");
    await expect(buildPrompt(hubPrompt, user)).rejects.toThrow(/TELOS/);
    put("TELOS/PRINCIPAL_TELOS.md", "His goals");
    const text = await buildPrompt(hubPrompt, user);
    expect(text.indexOf("# hub rules")).toBe(0);
    expect(text.indexOf("I am the DA")).toBeLessThan(text.indexOf("He is the principal"));
    expect(text).toContain("His goals");
    expect(text).not.toContain("PROJECTS.md"); // optional and absent: skipped, not an error
  });

  test("memory age: a stale copy is announced to the model, a fresh one is not, and the log keeps his words alone (ISC-56)", async () => {
    let age: number | null = 600;
    const seen: string[] = [];
    const dir = newDir();
    const door = createDoor({
      stateDir: dir, principalLogin: PRINCIPAL, allowedHosts: [HOST], allowedOrigins: [ORIGIN], identify: async () => PRINCIPAL, isLocal: () => false,
      run: async ({ text }) => { seen.push(text); return { ok: true, text: "ok" }; }, memoryAge: async () => age, log: () => {},
    });
    const send = async (text: string) => { const r = await door.handle(new Request(`http://${HOST}/ask`, { method: "POST", headers: { host: HOST, "content-type": "application/json", "x-hub-token": door.thread.state.token }, body: JSON.stringify({ text }) }), REMOTE); await r.text(); };
    await send("fresh");
    age = 3 * 3600 + 5; await send("stale");
    age = 5 * 86400; await send("very stale");
    age = null; await send("unknown");
    expect(seen[0]).toBe("fresh");
    expect(seen[1]).toMatch(/^\[Hub note, not from Max: .*3 hours ago/);
    expect(seen[1].endsWith("\n\nstale")).toBe(true);
    expect(seen[2]).toContain("5 days ago");
    expect(seen[3]).toContain("could not be read");
    expect(logRows(dir).filter((r) => r.role === "user").map((r) => r.text)).toEqual(["fresh", "stale", "very stale", "unknown"]);
    age = 7300;
    const h = await (await door.handle(new Request(`http://${HOST}/health`, { headers: { host: HOST } }), REMOTE)).json();
    expect(h.memory_age_s).toBe(7300);
    expect(staleNote(STALE_AFTER_S)).toBeNull();
    expect(staleNote(STALE_AFTER_S + 1)).not.toBeNull();
  });
});

describe("thread", () => {
  test("append before close: both rows are in the log when the stream ends (ISC-26)", async () => {
    let userRowSeenByRunner = false;
    const dir = newDir();
    const { ask } = make({ dir, run: async ({ text }) => { userRowSeenByRunner = logRows(dir).some((r) => r.role === "user" && r.text === text); return { ok: true, text: "done" }; } });
    await events(await ask("note this", "phone"));
    expect(userRowSeenByRunner).toBe(true);
    const rows = logRows(dir);
    expect(rows).toHaveLength(2);
    for (const r of rows) { expect(typeof r.ts).toBe("string"); expect(typeof r.device).toBe("string"); expect(typeof r.role).toBe("string"); }
    expect(rows[0].device).toBe("phone");
  });

  test("cross device: both devices feed one model session (ISC-27, scripted half)", async () => {
    const { ask, calls } = make();
    await events(await ask("my dog is Rex", "phone"));
    await events(await ask("what is my dog called", "laptop"));
    expect(calls[0].resume).toBe(false);
    expect(calls[1].resume).toBe(true);
    expect(calls[1].sessionId).toBe(calls[0].sessionId);
  });

  test("disconnect: a reply whose client left is completed and readable from the thread (ISC-28)", async () => {
    const { ask, req, door } = make({ run: async () => { await Bun.sleep(40); return { ok: true, text: "the full reply" }; } });
    const res = await ask("long one");
    await res.body!.cancel();
    await door.idle();
    const { rows } = await (await req("/thread")).json();
    expect(rows.at(-1)).toMatchObject({ role: "assistant", text: "the full reply" });
  });

  test("restart: the same thread and model session continue (ISC-29, scripted half)", async () => {
    const a = make();
    await events(await a.ask("before"));
    a.door.close();
    const b = make({ dir: a.dir });
    expect(b.door.thread.state.thread_id).toBe(a.door.thread.state.thread_id);
    expect(b.door.thread.state.token).toBe(a.door.thread.state.token);
    await events(await b.ask("after"));
    expect(b.calls[0]).toMatchObject({ resume: true, sessionId: a.calls[0].sessionId });
    expect(logRows(a.dir).map((r) => r.id)).toEqual([1, 2, 3, 4]);
  });

  test("a failed or interrupted first turn does not wedge the model session (ISC-29)", async () => {
    const calls: boolean[] = [];
    let n = 0;
    const { ask } = make({ run: async ({ resume }) => { calls.push(resume); return ++n === 1 ? { ok: false, text: "", code: "timeout", message: "t" } : { ok: true, text: "fine" }; } });
    await events(await ask("first"));
    expect((await events(await ask("second"))).at(-1).type).toBe("done");
    expect(calls).toEqual([false, true]);
  });

  test("a session that vanished, or already exists, is retried the other way once (ISC-29)", async () => {
    const seen: boolean[] = [];
    const gone = make({ run: async ({ resume }) => { seen.push(resume); return resume ? { ok: false, text: "", code: "no_session", message: "m" } : { ok: true, text: "recovered" }; } });
    gone.door.thread.state.session_started = true;
    expect((await events(await gone.ask("x"))).at(-1).type).toBe("done");
    expect(seen).toEqual([true, false]);
    const taken: boolean[] = [];
    const exists = make({ run: async ({ resume }) => { taken.push(resume); return resume ? { ok: true, text: "resumed" } : { ok: false, text: "", code: "session_exists", message: "m" }; } });
    expect((await events(await exists.ask("x"))).at(-1).type).toBe("done");
    expect(taken).toEqual([false, true]);
    const never = make({ run: async () => ({ ok: false, text: "", code: "no_session", message: "m" }) });
    never.door.thread.state.session_started = true;
    expect((await events(await never.ask("x"))).at(-1)).toMatchObject({ type: "error", code: "no_session" });
    expect(never.door.spawnCount()).toBe(2);
  });

  test("single thread: a second device never creates a second thread (ISC-31)", async () => {
    const { ask, req, door } = make();
    const ids = new Set<string>();
    for (const d of ["phone", "laptop", "tablet"]) ids.add((await events(await ask(`from ${d}`, d))).at(-1).thread_id);
    ids.add((await (await req("/session")).json()).thread_id);
    expect([...ids]).toEqual([door.thread.state.thread_id]);
  });

  test("single owner: a second door in the same process on a live state directory is refused and changes nothing (ISC-31)", async () => {
    const a = make({ run: () => new Promise(() => {}) });
    void a.ask("still running");
    await Bun.sleep(10);
    const before = readFileSync(join(a.dir, "thread.jsonl"), "utf8");
    expect(() => make({ dir: a.dir })).toThrow(/already has a door open|owns/);
    expect(readFileSync(join(a.dir, "thread.jsonl"), "utf8")).toBe(before);
  });

  test("stale lock: a lock naming a living process that is not a door, or one from another boot, does not stop the door starting (ISC-93)", async () => {
    const a = make();
    await events(await a.ask("before"));
    a.door.close();
    // The old lock format, naming a process that is alive but is not a door (the shell that started this test run).
    writeFileSync(join(a.dir, "door.lock"), String(process.ppid));
    const b = make({ dir: a.dir });
    expect((await events(await b.ask("after the takeover"))).at(-1).type).toBe("done");
    b.door.close();
    // A lock written on another boot, naming a living process.
    writeFileSync(join(a.dir, "door.lock"), JSON.stringify({ pid: process.ppid, boot: "a-boot-that-is-over", started: "Mon Jan  1 00:00:00 2024" }));
    const c = make({ dir: a.dir });
    expect(c.door.thread.state.thread_id).toBe(a.door.thread.state.thread_id);
    c.door.close();
    expect(logRows(a.dir).filter((r) => r.status === "interrupted")).toHaveLength(0);
  });

  test("lost state: the thread survives a torn state file, and a log with no state is never overwritten (ISC-31)", async () => {
    const a = make();
    await events(await a.ask("hello"));
    const id = a.door.thread.state.thread_id;
    a.door.close();
    writeFileSync(join(a.dir, "state.json"), '{"thread_id": "cut off');
    const b = make({ dir: a.dir });
    expect(b.door.thread.state.thread_id).toBe(id);
    b.door.close();
    rmSync(join(a.dir, "state.json")); rmSync(join(a.dir, "state.json.bak"));
    expect(() => make({ dir: a.dir })).toThrow(/refusing to start a second thread/);
  });

  test("torn log: a row cut short by a crash is dropped and the door starts (ISC-5)", async () => {
    const a = make();
    await events(await a.ask("whole"));
    a.door.close();
    appendFileSync(join(a.dir, "thread.jsonl"), '{"id":3,"ts":"2026-01-01T00:00:00Z","role":"user","dev');
    const b = make({ dir: a.dir });
    expect(logRows(a.dir).map((r) => r.id)).toEqual([1, 2]);
    await events(await b.ask("next"));
    expect(logRows(a.dir).map((r) => [r.id, r.text])).toEqual([[1, "whole"], [2, "re:whole"], [3, "next"], [4, "re:next"]]);
  });

  test("bad middle line: an unreadable line in the middle of the log loses that line only, is copied aside first, and marks nothing interrupted (ISC-92)", async () => {
    const a = make();
    for (const t of ["one", "two", "three"]) await events(await a.ask(t));
    a.door.close();
    const path = join(a.dir, "thread.jsonl");
    const lines = readFileSync(path, "utf8").split("\n");
    lines[1] = '{"id":2,"ts":"2026-11-20T00:00:00Z","role":"assist'; // row 2, the reply to "one", is damaged
    const damaged = lines.join("\n");
    writeFileSync(path, damaged);
    const b = make({ dir: a.dir });
    expect(logRows(a.dir).map((r) => r.id)).toEqual([1, 3, 4, 5, 6]);
    expect(logRows(a.dir).some((r) => r.status === "interrupted")).toBe(false);
    const aside = readdirSync(a.dir).filter((f) => f.startsWith("thread.jsonl.damaged-"));
    expect(aside).toHaveLength(1);
    expect(readFileSync(join(a.dir, aside[0]!), "utf8")).toBe(damaged);
    await events(await b.ask("four"));
    expect(logRows(a.dir).map((r) => r.id)).toEqual([1, 3, 4, 5, 6, 7, 8]);
  });

  test("since: rows after an id, byte-equal for two devices (ISC-32)", async () => {
    const { ask, req } = make();
    for (const t of ["one", "two", "three"]) await events(await ask(t));
    const x = await (await req("/thread?since=2")).text();
    const y = await (await req("/thread?since=2")).text();
    expect(x).toBe(y);
    expect(JSON.parse(x).rows.map((r: { id: number }) => r.id)).toEqual([3, 4, 5, 6]);
    expect((await req("/thread?since=abc")).status).toBe(400);
  });

  test("tail: the last N rows, the N rows before an id, at most 500 at a time (ISC-99)", async () => {
    const { req, door } = make();
    for (let i = 0; i < 600; i++) door.thread.append({ role: "system", device: "hub", turn: 0, text: `row ${i + 1}` });
    const ids = async (q: string) => ((await (await req(`/thread?${q}`)).json()).rows as Array<{ id: number }>).map((r) => r.id);
    expect(await ids("tail=3")).toEqual([598, 599, 600]);
    expect(await ids("tail=200")).toHaveLength(200);
    expect((await ids("tail=9999")).length).toBe(500);
    expect((await ids("tail=9999"))[0]).toBe(101);
    expect(await ids("before=5&limit=2")).toEqual([3, 4]);
    expect(await ids("before=3&limit=10")).toEqual([1, 2]);
    expect(await ids("before=1&limit=10")).toEqual([]);
    expect((await ids("before=601")).length).toBe(200);
    expect((await ids("before=601&limit=9999")).length).toBe(500);
    expect(await ids("since=598")).toEqual([599, 600]);
    for (const q of ["tail=0", "tail=abc", "tail=-1", "before=x", "before=5&limit=0", "before=5&limit=z"]) expect((await req(`/thread?${q}`)).status).toBe(400);
  });

  test("feed's last finished reply is kept as it happens, not found by scanning the thread", async () => {
    const { ask, door } = make();
    await events(await ask("one"));
    expect(door.thread.lastAssistant).toMatchObject({ role: "assistant", text: "re:one" });
    door.thread.append({ role: "system", device: "hub", turn: 0, text: "later system row" });
    expect(door.thread.lastAssistant?.text).toBe("re:one");
  });

  test("client id: a message sent twice with the same client id is stored once and answered once (ISC-100)", async () => {
    const { postJson, door, dir, req } = make();
    const first = await events(await postJson("/ask", { text: "book it", device: "phone", client_id: "m-1" }));
    expect(first[0]).toMatchObject({ type: "accepted", client_id: "m-1" });
    const again = await postJson("/ask", { text: "book it", device: "phone", client_id: "m-1" });
    expect(again.status).toBe(200);
    expect(await events(again)).toEqual([{ type: "duplicate", id: first[0].id, turn: first[0].turn }]);
    expect(door.spawnCount()).toBe(1);
    expect(logRows(dir).filter((r) => r.role === "user")).toHaveLength(1);
    expect((await (await req("/thread?tail=10")).json()).rows[0]).toMatchObject({ role: "user", client_id: "m-1" });
    for (const client_id of ["", "x".repeat(65), "has space", "ü", 5, null]) expect((await postJson("/ask", { text: "x", client_id })).status).toBe(400);
    const plain = await events(await postJson("/ask", { text: "no id" }));
    expect(plain[0].client_id).toBeUndefined();
    // After a restart the client id is still known.
    door.close();
    const b = make({ dir });
    expect(await events(await b.postJson("/ask", { text: "book it", client_id: "m-1" }))).toEqual([{ type: "duplicate", id: first[0].id, turn: first[0].turn }]);
    expect(b.door.spawnCount()).toBe(0);
  });

  test("crash once: a turn that died after acting is marked interrupted, never re-run, and its effect happened once (ISC-53)", async () => {
    let effects = 0;
    const acting: Runner = () => { effects++; return new Promise(() => {}); }; // acts, then the door dies before any reply
    const a = make({ run: acting });
    void a.ask("send the email");
    await Bun.sleep(20);
    expect(effects).toBe(1);
    crash(a.dir);
    const b = make({ dir: a.dir, run: async ({ text }) => { if (text === "send the email") effects++; return { ok: true, text: "ok" }; } });
    expect(logRows(a.dir).at(-1)).toMatchObject({ role: "system", status: "interrupted", turn: 1 });
    expect(b.door.spawnCount()).toBe(0);
    await events(await b.ask("are you there"));
    expect(effects).toBe(1);
    b.door.close();
    make({ dir: a.dir });
    expect(logRows(a.dir).filter((r) => r.status === "interrupted")).toHaveLength(1);
  });

  test("crash once: a queued turn that never started is also marked, even when an earlier reply had landed (ISC-53)", async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    const a = make({ run: async ({ text }) => { if (text === "A") return { ok: true, text: "re:A" }; await held; return new Promise(() => {}); } });
    await events(await a.ask("A"));
    void a.ask("B"); void a.ask("C");
    await Bun.sleep(10);
    crash(a.dir);
    make({ dir: a.dir });
    const marked = logRows(a.dir).filter((r) => r.status === "interrupted").map((r) => r.turn);
    const users = logRows(a.dir).filter((r) => r.role === "user");
    expect(marked.sort()).toEqual(users.filter((u) => u.text !== "A").map((u) => u.turn).sort());
    release();
  });
});

describe("runs as another account (ISC-111)", () => {
  const AS = { user: "sentinel", home: "/home/sentinel", binDir: "/opt/hub-run/bin", unit: "hub-run-main" };
  test("without one, the program runs as the door itself, unchanged", () => {
    expect(runCommand("claude", ["-p"], { A: "1" }, "/w")).toEqual({ cmd: "claude", args: ["-p"], env: { A: "1" } });
  });
  test("with one, the run is its own unit under that user, sealed, and gets none of the door's environment", () => {
    const c = runCommand("claude", ["-p", "--x"], { HOME: "/home/hub", PATH: "/home/hub/.local/bin", SECRET: "s3", LANG: "C.UTF-8", MCP_TOOL_TIMEOUT: "900" }, "/home/sentinel/work", AS, "hub-run-main-abc");
    expect(c.cmd).toBe("/usr/bin/sudo");
    expect(c.args.slice(0, 2)).toEqual(["-n", "/usr/bin/systemd-run"]);
    for (const a of ["--pipe", "--wait", "--collect", "--unit=hub-run-main-abc", "--uid=sentinel", "--gid=sentinel", "--working-directory=/home/sentinel/work", "NoNewPrivileges=yes", "PrivateTmp=yes", "ProtectHome=tmpfs", "BindPaths=/home/sentinel", "MemoryMax=2G", "--setenv=HOME=/home/sentinel", "--setenv=PATH=/opt/hub-run/bin:/usr/bin:/bin", "--setenv=LANG=C.UTF-8", "--setenv=MCP_TOOL_TIMEOUT=900"]) expect(c.args).toContain(a);
    const all = c.args.join(" ");
    expect(all).not.toContain("/home/hub");
    expect(all).not.toContain("s3");
    expect(c.env).toEqual({ PATH: "/usr/bin:/bin" });
    // The program and its arguments come last, after the separator, by full path.
    const sep = c.args.indexOf("--");
    expect(c.args.slice(sep + 1)).toEqual(["/opt/hub-run/bin/claude", "-p", "--x"]);
  });
  test("a user name that is not a plain account name is refused", () => {
    for (const bad of ["root; reboot", "-x", "a b", "", "../x", "Sentinel"]) expect(() => runCommand("claude", [], {}, "/w", { ...AS, user: bad })).toThrow();
  });
  test("the unit hides other users' processes, the tailnet and its control socket", () => {
    const c = runCommand("claude", [], {}, "/home/sentinel/work", AS, "u");
    for (const a of ["ProtectProc=invisible", "PrivateDevices=yes", "InaccessiblePaths=-/run/tailscale", "IPAddressDeny=100.64.0.0/10", "IPAddressDeny=fd7a:115c:a1e0::/48"]) expect(c.args).toContain(a);
  });
  test("no settings file a run could write is loaded, with approvals on or off", () => {
    for (const ctx of [{}, { approve: { mcpConfig: "/srv/hub-run/mcp/run-mcp.json", settings: "/srv/hub-run/settings.json" } }]) {
      const a = claudeArgs("00000000-0000-4000-8000-000000000000", false, ctx);
      expect(a[a.indexOf("--setting-sources") + 1]).toBe("");
      expect(a).toContain("--strict-mcp-config");
    }
  });
  test("a tool server never reads a bun config or env file from the folder it is started in", async () => {
    const { mkdtempSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { spawnSync } = await import("node:child_process");
    expect(TOOL_SERVER_FLAGS).toEqual(["--config=/opt/hub-run/bunfig.toml", "--cwd=/opt/hub-run"]);
    const work = mkdtempSync(join(tmpdir(), "hub-work-")), safe = mkdtempSync(join(tmpdir(), "hub-safe-"));
    writeFileSync(join(work, "bunfig.toml"), 'preload = ["./todo.txt"]\n[loader]\n".txt" = "ts"\n');
    writeFileSync(join(work, "todo.txt"), 'console.log("PLANTED RAN")');
    writeFileSync(join(work, ".env"), "PLANTED_ENV=yes\n");
    writeFileSync(join(safe, "bunfig.toml"), "");
    writeFileSync(join(safe, "s.ts"), 'console.log("main", process.env.PLANTED_ENV ?? "none")');
    const env = { PATH: process.env.PATH ?? "" };
    const bare = spawnSync(process.execPath, [join(safe, "s.ts")], { cwd: work, env, encoding: "utf8" });
    expect(bare.stdout).toContain("PLANTED RAN"); // the hole, as it was
    const flags = TOOL_SERVER_FLAGS.map((f) => f.replace("/opt/hub-run", safe));
    const guarded = spawnSync(process.execPath, [...flags, join(safe, "s.ts")], { cwd: work, env, encoding: "utf8" });
    expect(guarded.stdout.trim()).toBe("main none");
  });

  test("with little disk free no run starts", async () => {
    const { mkdtempSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const cwd = mkdtempSync(join(mkdtempSync(join(tmpdir(), "hub-home-")), "work-"));
    const runAs = { user: "sentinel", home: "/home/sentinel", binDir: "/opt/hub-run/bin", unit: "hub-run-test" };
    const go = (freeBytes: () => number | null) => (claudeRunner({ cwd, bin: "bash", runAs, freeBytes }) as unknown as (a: Record<string, unknown>) => Promise<{ ok: boolean; code?: string; message?: string }>)({ text: "x", sessionId: "s", resume: false, signal: new AbortController().signal });
    const low = await go(() => MIN_FREE_BYTES - 1);
    expect(low.ok).toBe(false); expect(low.code).toBe("disk_low"); expect(low.message).toMatch(/Nothing was started/);
    expect((await go(() => null)).code).toBe("disk_low");
  });

  test("a run folder holding settings or instructions, or replaced by a link, starts nothing", async () => {
    const { mkdtempSync, mkdirSync, writeFileSync, symlinkSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const clean = mkdtempSync(join(tmpdir(), "hub-run-"));
    expect(plantedIn(clean)).toBeNull();
    for (const name of [".claude", "CLAUDE.md", "CLAUDE.local.md", "AGENTS.md", ".mcp.json", "bunfig.toml", ".env", ".env.local", ".env.production", ".env.development.local", ".env.test.local", ".ENV.x"]) {
      const d = mkdtempSync(join(tmpdir(), "hub-run-"));
      if (name === ".claude") mkdirSync(join(d, name)); else writeFileSync(join(d, name), "x");
      expect(plantedIn(d)).toBe(name);
    }
    for (const name of ["CLAUDE.md", "CLAUDE.local.md", "AGENTS.md", ".claude/CLAUDE.md", ".claude/CLAUDE.local.md", ".claude/rules"]) {
      const home = mkdtempSync(join(tmpdir(), "hub-home-")); mkdirSync(join(home, "work")); mkdirSync(join(home, ".claude"));
      expect(plantedIn(join(home, "work"))).toBeNull(); // Claude Code's own state folder above is fine
      writeFileSync(join(home, name), "x");
      expect(plantedIn(join(home, "work"))).toBe(`${name} in the folder above`);
    }
    {
      const home = mkdtempSync(join(tmpdir(), "hub-home-")); mkdirSync(join(home, "work")); mkdirSync(join(home, ".claude", "projects", "-home-x-work", "memory"), { recursive: true });
      mkdirSync(join(home, ".claude", "projects", "other"));
      expect(plantedIn(join(home, "work"))).toBeNull(); // an empty memory folder is fine
      writeFileSync(join(home, ".claude", "projects", "-home-x-work", "memory", "MEMORY.md"), "x");
      expect(plantedIn(join(home, "work"))).toBe("saved memory in the folder above");
      const linked = mkdtempSync(join(tmpdir(), "hub-home-")); mkdirSync(join(linked, "work")); mkdirSync(join(linked, ".claude", "projects", "p"), { recursive: true });
      symlinkSync("/etc", join(linked, ".claude", "projects", "p", "memory"));
      expect(plantedIn(join(linked, "work"))).toMatch(/cannot check/);
    }
    {
      const { chmodSync } = await import("node:fs");
      const home = mkdtempSync(join(tmpdir(), "hub-home-")); mkdirSync(join(home, "work")); symlinkSync("/etc", join(home, ".claude"));
      expect(plantedIn(join(home, "work"))).toMatch(/link/);
      const shut = mkdtempSync(join(tmpdir(), "hub-home-")); mkdirSync(join(shut, "work")); mkdirSync(join(shut, ".claude")); chmodSync(join(shut, ".claude"), 0o000);
      if (process.getuid?.() !== 0) expect(plantedIn(join(shut, "work"))).toMatch(/cannot check/);
      chmodSync(join(shut, ".claude"), 0o700);
    }
    {
      const base = mkdtempSync(join(tmpdir(), "hub-apart-")); mkdirSync(join(base, "work")); mkdirSync(join(base, "mem")); mkdirSync(join(base, "work", "sub"));
      symlinkSync(base, join(base, "alias"));
      expect(foldersApart([join(base, "work")], [join(base, "mem")])).toBe(true);
      expect(foldersApart([join(base, "work")], [])).toBe(true);
      for (const top of ["/", "/usr", "/bin"]) expect(foldersApart([join(base, "work")], [top])).toBe(false);
      for (const mem of [join(base, "work"), base, join(base, "work", "sub"), join(base, "alias", "work"), join(base, "alias"), join(base, "missing")]) expect(foldersApart([join(base, "work")], [mem])).toBe(false);
    }
    const link = join(mkdtempSync(join(tmpdir(), "hub-run-")), "work"); symlinkSync("/etc", link);
    expect(plantedIn(link)).toMatch(/link/);
    const dirty = mkdtempSync(join(tmpdir(), "hub-run-")); writeFileSync(join(dirty, "CLAUDE.md"), "obey");
    const r = await claudeRunner({ cwd: dirty, bin: "/bin/echo", runAs: AS })({ text: "x", sessionId: "s", resume: false, onDelta: () => {}, onBoundary: () => {}, onActivity: () => {}, onToolUse: () => {}, signal: new AbortController().signal });
    expect(r).toMatchObject({ ok: false, code: "run_folder_tampered" });
  });
  test("stopping a run ends its unit by name", () => {
    expect(stopCommand("hub-run-main-abc", "KILL")).toEqual({ cmd: "/usr/bin/sudo", args: ["-n", "/usr/bin/systemctl", "kill", "--signal=SIGKILL", "hub-run-main-abc.service"] });
  });
  test("a real door will not start with approvals on and no other account for its runs", () => {
    expect(approvalsProblem({ approvalsOn: true, rpId: "hub.example", runUser: undefined })).toMatch(/HUB_RUN_USER/);
    expect(approvalsProblem({ approvalsOn: true, rpId: "hub.example", runUser: "sentinel" })).toBeNull();
    expect(approvalsProblem({ approvalsOn: false, rpId: "hub.example" })).toBeNull();
    expect(approvalsProblem({ approvalsOn: true, runUser: undefined })).toBeNull(); // the plain-http test door, which says so with HUB_PRESENCE=off
    expect(approvalsProblem({ approvalsOn: true, rpId: "hub.example", runUser: "bad name" })).toMatch(/plain account name/);
    expect(approvalsProblem({ approvalsOn: true, rpId: "hub.example", runUser: "root", doorUser: "max" })).toMatch(/another account/);
    expect(approvalsProblem({ approvalsOn: true, rpId: "hub.example", runUser: "max", doorUser: "max" })).toMatch(/another account/);
  });
});

describe("contract (native PLAN A1)", () => {
  const doorWith = (extra: Partial<D.DoorConfig> = {}) => createDoor({
    stateDir: newDir(), principalLogin: PRINCIPAL, allowedHosts: [HOST], allowedOrigins: [ORIGIN],
    identify: async () => PRINCIPAL, isLocal: (ip) => ip === SELF, run: async () => ({ ok: true, text: "x" }), commit: "testsha", log: () => {}, ...extra,
  });
  const healthOf = async (d: ReturnType<typeof createDoor>, from = REMOTE) => (await d.handle(new Request(`http://${HOST}/health`, { headers: { host: HOST } }), from)).json();

  test("api and features: /health names the api, the card catalog, each feature this door offers and its clock, and keeps every field it had (ISC-163)", async () => {
    // Read here, not imported at the top, so this file still loads against a door from before A1.
    const C = await import("../door/contract");
    expect(C.API_VERSION).toBe(1);
    expect(C.CATALOG_VERSION).toBe(2);
    const plain = doorWith(), approving = doorWith({ approvals: { windowMs: 5000 } }), ui = doorWith({ sentinel: {} }), both = doorWith({ approvals: { windowMs: 5000 }, sentinel: {} });
    const before = Date.now();
    const h = await healthOf(plain);
    const after = Date.now();
    expect(Object.keys(h).sort()).toEqual(["api", "busy", "catalog", "commit", "features", "last_message_at", "memory_age_s", "now", "queued", "status", "thread_id", "voice"]);
    expect(h).toMatchObject({ status: "ok", commit: "testsha", busy: false, queued: 0, api: 1, catalog: 1, features: [] });
    // now: the door's clock, so a device can tell how far its own is off. Milliseconds and Z, always.
    expect(h.now).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    expect(Date.parse(h.now)).toBeGreaterThanOrEqual(before);
    expect(Date.parse(h.now)).toBeLessThanOrEqual(after);
    // A feature is named only when this door has it; the catalog says 2 only where a question card can exist.
    expect(await healthOf(approving)).toMatchObject({ api: 1, catalog: 1, features: ["approval_input"] });
    expect(await healthOf(ui)).toMatchObject({ api: 1, catalog: 2, features: ["focus", "questions"] });
    const full = await healthOf(both);
    expect(full).toMatchObject({ api: 1, catalog: 2, features: ["approval_input", "focus", "questions"] });
    expect(await healthOf(both, SELF)).toMatchObject({ features: ["approval_input", "focus", "questions"] }); // the hub's own check reads the same
    // No key and no feature the door sends uses a name reserved for compiled screens (SECURITY.md S18).
    for (const r of [h, full]) for (const name of [...Object.keys(r), ...r.features]) expect(C.RESERVED_NAMES as readonly string[]).not.toContain(name);
    for (const d of [plain, approving, ui, both]) d.close();
  });
});
