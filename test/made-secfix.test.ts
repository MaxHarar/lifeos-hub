/**
 * The security read of the made door (SECURITY-MADE-DOOR.md, 2026-12-08), each finding held by a test that failed
 * on the code it was read against (18e4c37):
 *
 *   HIGH-1    over a real socket, a client that reads nothing costs the door almost no memory, keeps its stream
 *             slot until its request really ends, and a third stream to the device is refused; bytes count as
 *             served (the Post… gate) only when they drained, never after a hang-up; streamed answers carry a
 *             content-length. Over plain HTTP and over TLS.
 *   MEDIUM-1  a note with a lone surrogate is refused, and one stored before the fix leaves only itself out of a view.
 *   MEDIUM-2  an upsert that changes nothing writes nothing, a note's rows are coalesced, and each device has a write budget.
 *   L6, L7    asks to hub-made never exceed what it keeps open; a link on the way to an object is never followed.
 *
 * The clients that must not read are separate processes (bash with /dev/tcp, openssl s_client): an in-process
 * node:net client paused under Bun still reads the socket into its own memory, which hides what the door does.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { decodeMadeView } from "../door/contract";
import { serveDoor } from "../door/door";
import { MEDIA_BODY_MAX } from "../door/made";
import { objectPath } from "../door/made-ingest";
import { doorFor, HOST, madeFixture, PIECE, type Fixture } from "./made-door-fixture";

let fx: Fixture | null = null;
const closers: Array<() => void> = [];
afterEach(() => { for (const c of closers.splice(0).reverse()) { try { c(); } catch { /* already gone */ } } fx?.close(); fx = null; });

function setup(o: { fixture?: Parameters<typeof madeFixture>[0]; made?: Record<string, unknown> } = {}) {
  fx = madeFixture(o.fixture);
  const d = doorFor({ socket: fx.socket, mediaRoot: fx.root, ...o.made });
  closers.push(d.close);
  return { fx, d };
}
function listen(d: ReturnType<typeof doorFor>, tls?: { cert: ReturnType<typeof Bun.file>; key: ReturnType<typeof Bun.file> }) {
  const srv = serveDoor(d.door, { hostname: "127.0.0.1", port: 0, ...(tls ? { tls } : {}) });
  closers.push(() => srv.stop(true));
  return srv;
}
const until = async (ok: () => boolean, ms = 3000) => { const end = Date.now() + ms; while (Date.now() < end) { if (ok()) return true; await Bun.sleep(20); } return ok(); };
const rawRequest = (path: string, extra: Record<string, string> = {}) =>
  `GET ${path} HTTP/1.1\r\nHost: ${HOST}\r\n${Object.entries(extra).map(([k, v]) => `${k}: ${v}\r\n`).join("")}\r\n`;
const sh = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * A plain-HTTP client in its own process: sends the request, reads `take` bytes (0: none), then holds the socket
 * unread for `holdS` seconds and exits. The sleep replaces the shell, so killing the process closes the socket.
 */
function stallingClient(port: number, request: string, take: number, holdS: number) {
  const read = take > 0 ? `head -c ${take} <&3 >/dev/null;` : "";
  const p = Bun.spawn(["bash", "-c", `exec 3<>/dev/tcp/127.0.0.1/${port}; printf %s ${sh(request)} >&3; ${read} exec sleep ${holdS}`], { stdout: "ignore", stderr: "ignore" });
  closers.push(() => p.kill());
  return p;
}
/**
 * The same over TLS: s_client writes into a pipe that is read for `take` bytes and then left unread, so s_client
 * stops reading the socket; after `holdS` seconds s_client is killed, which is the hang-up. (Letting the pipe close
 * instead is not one: s_client ignores SIGPIPE and goes on reading the socket to its end, which is delivery.)
 */
async function stallingTlsClient(port: number, request: string, take: number, holdS: number): Promise<void> {
  const p = Bun.spawn(["bash", "-c", `(printf %s ${sh(request)}; exec sleep 30) | openssl s_client -quiet -connect 127.0.0.1:${port} 2>/dev/null | (head -c ${take} >/dev/null; exec sleep 30)`], { stdout: "ignore", stderr: "ignore" });
  const killAll = () => { Bun.spawnSync(["pkill", "-9", "-f", `s_client -quiet -connect 127.0.0.1:${port}`]); p.kill(); };
  closers.push(killAll);
  await Bun.sleep(holdS * 1000);
  Bun.spawnSync(["pkill", "-9", "-f", `s_client -quiet -connect 127.0.0.1:${port}`]);
}
const viewOf = async (d: ReturnType<typeof doorFor>) => decodeMadeView(await (await d.req(`/made/${PIECE}`)).json());

describe("HIGH-1: /media over a real socket", () => {
  test("clients that read nothing: bounded memory, the slot held while the request lives, a third stream refused, the slot back when it ends", async () => {
    const { fx, d } = setup({ fixture: { videoBytes: 64 * 1024 * 1024 } });
    const srv = listen(d);
    const path = `/media/${fx.rendition.sha256}`;
    Bun.gc(true);
    const before = process.memoryUsage().rss;
    // One whole-file GET (the file's own slice) and one open range (a buffered 8 MiB), neither ever read.
    const a = stallingClient(srv.port, rawRequest(path), 0, 30);
    const b = stallingClient(srv.port, rawRequest(path, { range: "bytes=0-" }), 0, 30);
    expect(await until(() => d.door.made!.streams().get("iPhone") === 2)).toBe(true);
    await Bun.sleep(1500);
    // The bytes did not move into the door: the old code pulled both whole ranges (64 MiB each) at once.
    expect(process.memoryUsage().rss - before).toBeLessThan(40 * 1024 * 1024);
    // Both requests are still open, so both slots are still held, and a third stream to the device is refused.
    expect(d.door.made!.streams().get("iPhone")).toBe(2);
    const third = await fetch(`http://127.0.0.1:${srv.port}${path}`, { headers: { host: HOST, range: "bytes=0-99" } });
    expect(third.status).toBe(429);
    expect((await third.json()).error.code).toBe("too_many_streams");
    // Another device is not counted against it.
    const other = await fetch(`http://127.0.0.1:${srv.port}${path}`, { headers: { host: HOST, range: "bytes=0-99", "x-test-node": "Mac" } });
    expect(other.status).toBe(206);
    expect((await other.arrayBuffer()).byteLength).toBe(100);
    // The buffered body's client goes away: its request aborts and its slot comes back.
    b.kill();
    expect(await until(() => d.door.made!.streams().get("iPhone") === 1, 5000)).toBe(true);
    a.kill();
  }, 20_000);

  test("the Post… gate counts drained bytes only: a client that took 196 KB of the last segment and hung up does not set it; one that read it all does", async () => {
    const { fx, d } = setup({ fixture: { videoBytes: 16 * 1024 * 1024 } });
    const srv = listen(d);
    const last = fx.rendition.segments!.segs.at(-1)!;
    expect(last[1]).toBeLessThanOrEqual(MEDIA_BODY_MAX);
    const path = `/media/${fx.rendition.sha256}`;
    expect((await viewOf(d)).gate).toEqual({ end_served: false });
    const quitter = stallingClient(srv.port, rawRequest(path, { range: `bytes=${last[0]}-` }), 196_608, 0.4);
    await quitter.exited;
    expect(await until(() => (d.door.made!.streams().get("iPhone") ?? 0) === 0, 5000)).toBe(true);
    await Bun.sleep(150);
    const after = await viewOf(d);
    expect(after.gate).toEqual({ end_served: false });
    expect(after.played?.served_ms ?? 0).toBe(0);
    // A client that reads the last segment to its end sets it.
    const full = await fetch(`http://127.0.0.1:${srv.port}${path}`, { headers: { host: HOST, range: `bytes=${last[0]}-` } });
    expect(full.status).toBe(206);
    expect(new Uint8Array(await full.arrayBuffer())).toEqual(fx.video.slice(last[0]));
    expect(await until(() => (d.door.made!.streams().get("iPhone") ?? 0) === 0)).toBe(true);
    await Bun.sleep(150);
    expect((await viewOf(d)).gate).toEqual({ end_served: true });
  }, 20_000);

  test("the same over TLS, the door's own 8443 path", async () => {
    const dir = mkdtempSync(join(tmpdir(), "made-tls-"));
    closers.push(() => rmSync(dir, { recursive: true, force: true }));
    const gen = Bun.spawnSync(["openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem"), "-days", "1", "-subj", "/CN=localhost"], { stdout: "ignore", stderr: "ignore" });
    expect(gen.exitCode).toBe(0);
    const { fx, d } = setup({ fixture: { videoBytes: 16 * 1024 * 1024 } });
    const srv = listen(d, { cert: Bun.file(join(dir, "cert.pem")), key: Bun.file(join(dir, "key.pem")) });
    const last = fx.rendition.segments!.segs.at(-1)!;
    const path = `/media/${fx.rendition.sha256}`;
    await stallingTlsClient(srv.port, rawRequest(path, { range: `bytes=${last[0]}-` }), 196_608, 1);
    expect(await until(() => (d.door.made!.streams().get("iPhone") ?? 0) === 0, 5000)).toBe(true);
    await Bun.sleep(150);
    expect((await viewOf(d)).gate).toEqual({ end_served: false });
    const full = await fetch(`https://127.0.0.1:${srv.port}${path}`, { headers: { host: HOST, range: `bytes=${last[0]}-` }, tls: { rejectUnauthorized: false } });
    expect(full.status).toBe(206);
    expect(full.headers.get("content-length")).toBe(String(last[1]));
    expect((await full.arrayBuffer()).byteLength).toBe(last[1]);
    expect(await until(() => (d.door.made!.streams().get("iPhone") ?? 0) === 0)).toBe(true);
    await Bun.sleep(150);
    expect((await viewOf(d)).gate).toEqual({ end_served: true });
  }, 20_000);

  test("answers carry content-length on the wire, never chunked; an open range past the buffer is a shorter 206; a long closed range is exact", async () => {
    const { fx, d } = setup({ fixture: { videoBytes: 10 * 1024 * 1024 } });
    const srv = listen(d);
    const path = `/media/${fx.rendition.sha256}`;
    const head = async (extra: Record<string, string>) => {
      // Spawned, never spawnSync: the door answers on this same event loop.
      const s = Bun.spawn(["bash", "-c", `exec 3<>/dev/tcp/127.0.0.1/${srv.port}; printf %s ${sh(rawRequest(path, { ...extra, connection: "close" }))} >&3; head -c 2000 <&3`], { stdout: "pipe", stderr: "ignore" });
      const out = new Uint8Array(await new Response(s.stdout).arrayBuffer());
      return new TextDecoder("latin1").decode(out).split("\r\n\r\n")[0]!.toLowerCase();
    };
    const small = await head({ range: "bytes=100-5000" });
    expect(small).toContain("content-length: 4901");
    expect(small).not.toContain("transfer-encoding");
    const whole = await head({});
    expect(whole).toContain(`content-length: ${10 * 1024 * 1024}`);
    expect(whole).not.toContain("transfer-encoding");
    // Those two clients hung up after the head: their slots come back.
    expect(await until(() => (d.door.made!.streams().get("iPhone") ?? 0) === 0)).toBe(true);
    const open = await fetch(`http://127.0.0.1:${srv.port}${path}`, { headers: { host: HOST, range: "bytes=1000-" } });
    expect(open.status).toBe(206);
    expect(open.headers.get("content-range")).toBe(`bytes 1000-${1000 + MEDIA_BODY_MAX - 1}/${10 * 1024 * 1024}`);
    expect(new Uint8Array(await open.arrayBuffer())).toEqual(fx.video.slice(1000, 1000 + MEDIA_BODY_MAX));
    // A slot is held until the door sees the request end (a poll tick or two after the last byte).
    expect(await until(() => (d.door.made!.streams().get("iPhone") ?? 0) === 0)).toBe(true);
    const a = 777, b = a + MEDIA_BODY_MAX + 4096;
    const closed = await fetch(`http://127.0.0.1:${srv.port}${path}`, { headers: { host: HOST, range: `bytes=${a}-${b}` } });
    expect(closed.status).toBe(206);
    expect(closed.headers.get("content-range")).toBe(`bytes ${a}-${b}/${10 * 1024 * 1024}`);
    expect(new Uint8Array(await closed.arrayBuffer())).toEqual(fx.video.slice(a, b + 1));
    expect(await until(() => (d.door.made!.streams().get("iPhone") ?? 0) === 0)).toBe(true);
    // A short range at an offset still ends (Bun 1.3.6 never ended one streamed through slice().stream()).
    const short = await fetch(`http://127.0.0.1:${srv.port}${path}`, { headers: { host: HOST, range: "bytes=5000000-5000099" }, signal: AbortSignal.timeout(3000) });
    expect(new Uint8Array(await short.arrayBuffer())).toEqual(fx.video.slice(5_000_000, 5_000_100));
    expect(await until(() => (d.door.made!.streams().get("iPhone") ?? 0) === 0)).toBe(true);
  }, 20_000);
});

describe("MEDIUM-1: ill-formed text", () => {
  async function session(d: ReturnType<typeof doorFor>) { return ((await (await d.req("/session")).json()) as { token: string }).token; }
  const post = (d: ReturnType<typeof doorFor>, token: string, path: string, raw: string) =>
    d.req(path, { method: "POST", headers: { "content-type": "application/json", "x-hub-token": token, origin: `https://${HOST}` }, body: raw });

  test("a note with a lone surrogate is refused with 400, nothing is written, and the view stays up", async () => {
    const { d } = setup();
    const token = await session(d);
    for (const t of ["hello \\ud800 there", "\\udfff", "a\\ud83d"]) {
      const r = await post(d, token, `/made/${PIECE}/notes`, `{"role":"draft","v":1,"at":{"ms":100},"text":"${t}","via":"typed","client_id":"abc"}`);
      expect(r.status).toBe(400);
      expect((await r.json()).error.code).toBe("bad_text");
    }
    let rows = "";
    try { rows = readFileSync(join(d.stateDir, "review.jsonl"), "utf8"); } catch { /* never made */ }
    expect(rows).toBe("");
    expect((await d.req(`/made/${PIECE}`)).status).toBe(200);
    // A well-formed pair is his words, and saves.
    const ok = await post(d, token, `/made/${PIECE}/notes`, `{"role":"draft","v":1,"at":{"ms":100},"text":"hold \\ud83d\\ude00 here","via":"typed","client_id":"abc"}`);
    expect(ok.status).toBe(201);
    expect((await viewOf(d)).notes.map((n) => n.text)).toEqual(["hold \u{1F600} here"]);
  });

  test("a note stored before the fix is left out of the view, alone: the view answers 200 with the others, and says so in the log", async () => {
    const f = madeFixture();
    fx = f;
    const stateDir = mkdtempSync(join(tmpdir(), "made-door-state-pre-"));
    closers.push(() => rmSync(stateDir, { recursive: true, force: true }));
    const row = (n: number, text: string) => `{"ev":"note","piece":"${PIECE}","n":${n},"role":"draft","v":1,"at":{"ms":100},"text":"${text}","via":"typed","device":"iPhone","node":"iPhone","client_id":"c${n}","made":"2026-12-08T03:00:00.000Z","hidden":0}\n`;
    appendFileSync(join(stateDir, "review.jsonl"), row(1, "good one") + row(2, "bad \\ud800 one") + row(3, "good two"));
    const d = doorFor({ socket: f.socket, mediaRoot: f.root, reviewFile: join(stateDir, "review.jsonl") });
    closers.push(d.close);
    const r = await d.req(`/made/${PIECE}`);
    expect(r.status).toBe(200);
    expect(decodeMadeView(await r.json()).notes.map((n) => n.text)).toEqual(["good one", "good two"]);
    expect(d.lines).toContain("made: 1 stored notes failed the contract and were left out of a view");
  });
});

describe("MEDIUM-2: how often the review log is written", () => {
  async function session(d: ReturnType<typeof doorFor>) { return ((await (await d.req("/session")).json()) as { token: string }).token; }
  const send = (d: ReturnType<typeof doorFor>, token: string, path: string, body: unknown, node = "iPhone") =>
    d.req(path, { method: "POST", node, headers: { "content-type": "application/json", "x-hub-token": token, origin: `https://${HOST}` }, body: JSON.stringify(body) });
  const note = (text: string, client_id = "same") => ({ role: "draft", v: 1, at: { ms: 100 }, text, via: "typed", client_id });
  const rows = (d: ReturnType<typeof doorFor>) => { try { return readFileSync(join(d.stateDir, "review.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { ev: string; text?: string }); } catch { return []; } };

  test("1,000 identical upserts write one row", async () => {
    const { d } = setup();
    const token = await session(d);
    const codes: Record<number, number> = {};
    for (let i = 0; i < 1000; i++) { const r = await send(d, token, `/made/${PIECE}/notes`, note("x".repeat(280))); codes[r.status] = (codes[r.status] ?? 0) + 1; }
    expect(codes).toEqual({ 200: 999, 201: 1 });
    expect(rows(d).length).toBe(1);
  });

  test("a note being typed: every answer is his newest words at once, its rows are coalesced, and the last words reach the log", async () => {
    const { d } = setup({ made: { reviewLimits: { noteWriteMs: 300 } } });
    const token = await session(d);
    for (let i = 1; i <= 50; i++) {
      const r = await send(d, token, `/made/${PIECE}/notes`, note(`draft ${i}`));
      expect([200, 201]).toContain(r.status);
      expect((await r.json()).text).toBe(`draft ${i}`);
      expect((await viewOf(d)).notes[0]!.text).toBe(`draft ${i}`);
    }
    expect(rows(d).length).toBeLessThanOrEqual(2);
    expect(await until(() => rows(d).at(-1)?.text === "draft 50", 2000)).toBe(true);
    expect(rows(d).length).toBeLessThanOrEqual(3);
  });

  test("a withdraw writes the note's waiting words first, so the log replays to the same state; the door's close writes what waits", async () => {
    const { fx, d } = setup({ made: { reviewLimits: { noteWriteMs: 60_000 } } });
    const token = await session(d);
    const n = (await (await send(d, token, `/made/${PIECE}/notes`, note("first"))).json()).n;
    await send(d, token, `/made/${PIECE}/notes`, note("second"));
    expect(rows(d).map((r) => r.text ?? r.ev)).toEqual(["first"]);
    expect((await send(d, token, `/made/${PIECE}/notes/${n}/withdraw`, {})).status).toBe(200);
    expect(rows(d).map((r) => r.text ?? r.ev)).toEqual(["first", "second", "withdraw"]);
    await send(d, token, `/made/${PIECE}/notes`, note("other", "c2"));
    await send(d, token, `/made/${PIECE}/notes`, note("other, edited", "c2"));
    expect(rows(d).at(-1)!.text).toBe("other");
    d.door.close();
    expect(rows(d).at(-1)!.text).toBe("other, edited");
    // Reopened from the log: the same notes.
    const again = doorFor({ socket: fx.socket, mediaRoot: fx.root, reviewFile: join(d.stateDir, "review.jsonl") });
    closers.push(again.close);
    expect((await viewOf(again)).notes.map((x) => [x.text, x.state])).toEqual([["second", "withdrawn"], ["other, edited", "open"]]);
  });

  test("each device has a write budget: past it a new note is 429 and nothing is written; watched folds in memory; the budget refills; another device has its own", async () => {
    const { d } = setup({ made: { reviewLimits: { deviceBurst: 5, deviceRefillMs: 400 } } });
    const token = await session(d);
    for (let i = 0; i < 5; i++) expect((await send(d, token, `/made/${PIECE}/notes`, note(`n${i}`, `k${i}`))).status).toBe(201);
    const over = await send(d, token, `/made/${PIECE}/notes`, note("one too many", "k9"));
    expect(over.status).toBe(429);
    expect((await over.json()).error.code).toBe("too_many_writes");
    expect(rows(d).length).toBe(5);
    expect((await send(d, token, `/made/${PIECE}/watched`, { v: 1, position_ms: 10, spans: [[0, 10]] })).status).toBe(204);
    expect(rows(d).length).toBe(5);
    expect((await viewOf(d)).position?.ms).toBe(10);
    expect((await send(d, token, `/made/${PIECE}/notes`, note("from the Mac", "m1"), "Mac")).status).toBe(201);
    await Bun.sleep(450);
    expect((await send(d, token, `/made/${PIECE}/notes`, note("one too many", "k9"))).status).toBe(201);
  });
});

describe("L6 and L7", () => {
  test("30 views at once all answer: asks to hub-made never open more connections than it keeps", async () => {
    const { d } = setup();
    const statuses = await Promise.all(Array.from({ length: 30 }, () => d.req(`/made/${PIECE}`).then((r) => r.status)));
    expect(statuses.filter((s) => s !== 200)).toEqual([]);
  });

  test("a link on the way to an object (its folder) is never followed", async () => {
    const { fx, d } = setup();
    const path = objectPath(fx.objects, fx.rendition.sha256);
    const dir = dirname(path), moved = `${dir}-real`;
    renameSync(dir, moved);
    symlinkSync(moved, dir);
    expect((await d.req(`/media/${fx.rendition.sha256}`)).status).toBe(404);
    expect(d.lines).toContain("made: an object is missing or not the size the record holds");
  });
});

// ── The commit review of 10d9180 ─────────────────────────────────────────────────────────────────────────
describe("commit review of 10d9180", () => {
  let dirs: string[] = [];
  afterEach(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); dirs = []; });

  test("closing a note pays for every row it writes: over the budget nothing is written, the waiting row included", async () => {
    const { ReviewLog, TooManyWrites } = await import("../door/made-review");
    const dir = mkdtempSync(join(tmpdir(), "made-close-")); dirs.push(dir);
    const path = join(dir, "review.jsonl");
    let t = Date.parse("2026-12-08T10:00:00Z");
    // Three rows of budget, no refill in the test's time, and a long hold on a note's later words.
    const log = ReviewLog.open(path, { now: () => t, limits: { deviceBurst: 3, deviceRefillMs: 3_600_000, noteWriteMs: 3_600_000 } });
    const rows = () => { try { return readFileSync(path, "utf8").split("\n").filter(Boolean).length; } catch { return 0; } };
    const note = (id: string, text: string) => log.upsertNote("${PIECE}", { role: "draft", v: 1, at: { ms: 5 }, text, hidden: 0, via: "typed", client_id: id, node: "n", device: "iPhone" });
    note("a", "one");            // row 1
    note("b", "two");            // row 2
    t += 10;
    note("a", "one, edited");    // waits in memory: no row yet
    expect(rows()).toBe(2);
    // One row of budget is left; closing note 1 would write two (its waiting words and the withdraw). Refused whole.
    expect(() => log.closeNote("${PIECE}", 1, "withdraw", "n", "iPhone")).toThrow(TooManyWrites);
    expect(rows()).toBe(2);
    expect(log.noteOf("${PIECE}", 1)!.state).toBe("open");
    // Note 2 has nothing waiting: closing it costs the one row that is left.
    expect(log.closeNote("${PIECE}", 2, "withdraw", "n", "iPhone").ok).toBe(true);
    expect(rows()).toBe(3);
    // And now the budget is spent: the loop the review described (edit, close, edit, close) writes nothing more.
    for (let i = 0; i < 50; i++) { try { note("c" + i, "x" + i); log.closeNote("${PIECE}", 3 + i, "withdraw", "n", "iPhone"); } catch (e) { if (!(e instanceof TooManyWrites)) throw e; } }
    expect(rows()).toBe(3);
  });

  test("a long body is served only while the path still names the file the door opened and checked", async () => {
    const src = readFileSync(join(import.meta.dir, "..", "door", "made.ts"), "utf8");
    const at = src.indexOf("body = Bun.file(file.path).slice(");
    expect(at).toBeGreaterThan(0);
    const before = src.slice(at - 420, at);
    expect(before).toContain("lstat(file.path");
    expect(before).toContain("named.ino !== held.ino");
    expect(before).toContain("!named.isFile()");
    // And there is one such reopen in the file, not two.
    expect(src.split("Bun.file(file.path)").length).toBe(2);
  });
});
