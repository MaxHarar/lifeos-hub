/**
 * The door's made views (MEDIA-DESIGN § 3.3, § 6.1; build step 2.3): inert without hub-made, identity first,
 * board rows with the door's words, the piece view through the allow-list, the text route for scripts only.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeMadeActive, decodeMadeView, features } from "../door/contract";
import { buildView, dayStart, stageWords } from "../door/made";
import { objectPath } from "../door/made-ingest";
import { doorRequest } from "../door/made-record";
import { doorFor, madeFixture, PIECE, SELF, type Fixture } from "./made-door-fixture";

let fx: Fixture | null = null;
const closers: Array<() => void> = [];
afterEach(() => { for (const c of closers.splice(0)) c(); fx?.close(); fx = null; });
const door = (made: Parameters<typeof doorFor>[0], o: Parameters<typeof doorFor>[1] = {}) => { const d = doorFor(made, o); closers.push(d.close); return d; };
const body = async (r: Response) => ({ status: r.status, json: await r.json() as any });

const MADE_PATHS = (sha: string) => ["/made/active", `/made/${PIECE}`, `/made/${PIECE}/text/${sha}`, `/media/${sha}`, `/hls/${sha}.m3u8`, `/hls/${sha}/media.m3u8`, "/made", "/made/nothing"];

describe("inert without hub-made", () => {
  test("no made config: every made path is 503 made_unavailable, /health names no made feature", async () => {
    const d = door(null);
    for (const p of MADE_PATHS("a".repeat(64))) {
      for (const method of ["GET", "HEAD", "POST"]) {
        const r = await d.req(p, { method });
        expect(r.status).toBe(503);
        if (method !== "HEAD") expect((await r.json()).error.code).toBe("made_unavailable");
      }
    }
    expect((await (await d.req("/health")).json()).features).toEqual([]);
  });

  test("made configured but no socket: the same, and the door's other routes answer as before", async () => {
    const root = mkdtempSync(join(tmpdir(), "made-none-"));
    try {
      const d = door({ socket: join(root, "door.sock"), mediaRoot: root });
      for (const p of MADE_PATHS("a".repeat(64))) expect((await d.req(p)).status).toBe(503);
      const h = await (await d.req("/health")).json();
      expect(h.features).toEqual([]);
      expect(h.catalog).toBe(1);
      expect((await d.req("/session")).status).toBe(200);
      expect((await d.req("/no-such-route")).status).toBe(404);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  test("with hub-made's socket there, /health names made, and the hub's own check reads the same", async () => {
    fx = madeFixture();
    const d = door({ socket: fx.socket, mediaRoot: fx.root });
    expect((await (await d.req("/health")).json()).features).toEqual(["made"]);
    expect((await (await d.req("/health", { from: SELF })).json()).features).toEqual(["made"]);
    // The socket goes away: the feature goes with it, and the routes answer 503.
    fx.sock.stop();
    expect((await (await d.req("/health")).json()).features).toEqual([]);
    expect((await d.req("/made/active")).status).toBe(503);
    expect(features({ approvals: false, sentinelUi: false, made: true })).toEqual(["made"]);
  });

  test("identity comes first: a caller who is not the principal gets 403, the hub itself gets 403, whether or not hub-made is there", async () => {
    fx = madeFixture();
    for (const made of [null, { socket: fx.socket, mediaRoot: fx.root }]) {
      const nobody = door(made, { login: null }), other = door(made, { login: "someone@example.com" }), self = door(made);
      for (const p of MADE_PATHS(fx.rendition.sha256)) {
        expect((await nobody.req(p)).status).toBe(403);
        expect((await other.req(p)).status).toBe(403);
        expect((await self.req(p, { from: SELF })).status).toBe(403);
      }
    }
  });
});

describe("GET /made/active", () => {
  test("board rows carry the record's numbers and the door's words, and decode against the contract", async () => {
    fx = madeFixture();
    const d = door({ socket: fx.socket, mediaRoot: fx.root });
    const r = await body(await d.req("/made/active"));
    expect(r.status).toBe(200);
    expect(Object.keys(r.json)).toEqual(["rows"]);
    expect(decodeMadeActive(r.json.rows)).toEqual(r.json.rows);
    expect(r.json.rows).toEqual([{ piece: PIECE, title: "The Iron Cowboy", stage: "ready", since: "2026-12-08T03:00:00.000Z", words: "Waiting for you: The Iron Cowboy", due: null }]);
  });

  test("stage words follow the one table, counts only from numbers", () => {
    expect(stageWords({ title: "T", stage: "rendering", done: 14, total: 31, unit: "shot" })).toBe("Rendering T · shot 14 of 31");
    expect(stageWords({ title: "T", stage: "sending", done: 240, total: 612, unit: "mb" })).toBe("Sending T to the hub · 240 of 612 MB");
    expect(stageWords({ title: "T", stage: "waiting_mac" })).toBe("Waiting for the Mac: T");
    expect(stageWords({ title: "T", stage: "public" })).toBe("Published: T");
  });

  test("the board's day starts at midnight in his time zone, across a change of clocks", () => {
    expect(dayStart(new Date("2026-12-08T15:00:00.000Z"), "America/New_York")).toBe("2026-12-08T05:00:00.000Z");
    expect(dayStart(new Date("2026-12-08T03:00:00.000Z"), "America/New_York")).toBe("2026-12-07T05:00:00.000Z");
    expect(dayStart(new Date("2026-07-01T12:00:00.000Z"), "America/New_York")).toBe("2026-07-01T04:00:00.000Z");
    // 2026-03-08 springs forward at 2:00 local: that day's midnight is still EST.
    expect(dayStart(new Date("2026-03-08T20:00:00.000Z"), "America/New_York")).toBe("2026-03-08T05:00:00.000Z");
  });
});

describe("GET /made/<piece>", () => {
  test("the view of a draft open to be watched: the version, its renditions and poster, and nothing the contract does not declare", async () => {
    fx = madeFixture();
    const d = door({ socket: fx.socket, mediaRoot: fx.root });
    const r = await body(await d.req(`/made/${PIECE}`));
    expect(r.status).toBe(200);
    const v = decodeMadeView(r.json);
    expect(v).toEqual(r.json);
    expect(v.ask).toEqual({ id: 1, ask: "watch", role: "draft", v: 1, verb: "render_final", code: null });
    expect(v.current).toEqual({
      role: "draft", v: 1, pkg: 0, presenter: "video", made_at: "2026-12-08T03:00:00.000Z",
      video: { renditions: [{ sha256: fx.rendition.sha256, kind: "rendition", mime: "video/mp4", bytes: 10_000, w: 1280, h: 720, ms: 4000 }], ms: 4000 },
      poster: { sha256: fx.poster.sha256, kind: "poster", mime: "image/jpeg", bytes: 500, w: 1280, h: 720 },
    });
    // The segment table, codecs and bandwidth are for playlists only: never in the view.
    const text = JSON.stringify(r.json);
    for (const k of ["segments", "codecs", "bandwidth", "segs"]) expect(text).not.toContain(`"${k}"`);
    expect(v.can).toEqual({ stop: false, drop: true, retry: false });
    expect(v.record.at(-1)).toEqual({ stage: "ready", at: "2026-12-08T03:00:00.000Z", state: "running" });
  });

  test("once the ask settles, current is null and the view says where it was settled", async () => {
    fx = madeFixture();
    fx.rec.append({ ev: "settle", piece: PIECE, id: 1, closing: "decided", device: "iPhone" });
    const d = door({ socket: fx.socket, mediaRoot: fx.root });
    const v = decodeMadeView((await body(await d.req(`/made/${PIECE}`))).json);
    expect(v.ask).toBeNull();
    expect(v.current).toBeNull();
    expect(v.settled).toEqual({ closing: "decided", device: "iPhone", at: "2026-12-08T03:00:00.000Z" });
    expect(v.history).toEqual([{ role: "draft", v: 1, at: "2026-12-08T03:00:00.000Z", line: "Draft cut v1: Decided on iPhone." }]);
  });

  test("an unknown piece is 404; a malformed id is no route", async () => {
    fx = madeFixture();
    const d = door({ socket: fx.socket, mediaRoot: fx.root });
    expect((await d.req("/made/01JF8Z0000000000000000ZZZZ")).status).toBe(404);
    for (const p of ["/made/01jf8z0000000000000000p1ec", "/made/01JF8Z0000000000000000P1E", `/made/${PIECE}x`, `/made/${PIECE}/`]) {
      const r = await body(await d.req(p));
      expect(r.status).toBe(404);
      expect(r.json.error.code).toBe("no_such_route");
    }
  });

  test("a key hub-made sends that the door does not name is dropped: no thumbnail_url, URL or uri reaches the app", async () => {
    fx = madeFixture();
    const dir = mkdtempSync(join(tmpdir(), "made-extra-"));
    const path = join(dir, "s.sock");
    // A hub-made that adds address-shaped keys at every level of its answer.
    const hostile = Bun.listen({ unix: path, socket: { data(s, c) {
      const ans = doorRequest(fx!.rec.index, JSON.parse(new TextDecoder().decode(c))) as any;
      ans.thumbnail_url = "https://evil.example/a";
      if (ans.view) { ans.view.URL = "https://evil.example/b"; ans.view.current.uri = "https://evil.example/c"; for (const m of ans.view.current.media) m.thumbnail_url = "https://evil.example/d"; }
      s.write(JSON.stringify(ans) + "\n");
    } } });
    closers.push(() => { hostile.stop(true); rmSync(dir, { recursive: true, force: true }); });
    const d = door({ socket: path, mediaRoot: fx.root });
    const r = await d.req(`/made/${PIECE}`);
    expect(r.status).toBe(200);
    const text = await r.text();
    expect(text).not.toContain("evil.example");
    for (const k of ["thumbnail_url", "URL", "uri"]) expect(text).not.toContain(`"${k}"`);
    expect(decodeMadeView(JSON.parse(text)).current?.v).toBe(1);
  });

  test("an answer hub-made cannot have meant (a bad hash, another piece, not JSON) is 503, never passed on", async () => {
    fx = madeFixture();
    const dir = mkdtempSync(join(tmpdir(), "made-bad-"));
    const path = join(dir, "s.sock");
    let mutate: (a: any) => string = (a) => JSON.stringify(a);
    const bad = Bun.listen({ unix: path, socket: { data(s, c) { s.write(mutate(doorRequest(fx!.rec.index, JSON.parse(new TextDecoder().decode(c)))) + "\n"); } } });
    closers.push(() => { bad.stop(true); rmSync(dir, { recursive: true, force: true }); });
    const d = door({ socket: path, mediaRoot: fx.root });
    const cases: Array<(a: any) => string> = [
      (a) => { a.view.current.media[0].sha256 += "\n"; return JSON.stringify(a); },
      (a) => { a.view.piece = "01JF8Z0000000000000000ZZZZ"; return JSON.stringify(a); },
      (a) => { a.view.title = "two\nlines"; return JSON.stringify(a); },
      () => "{not json",
      () => JSON.stringify({ ok: true, rows: [] }),
    ];
    for (const c of cases) { mutate = c; expect((await d.req(`/made/${PIECE}`)).status).toBe(503); }
    expect(d.lines.length).toBeGreaterThan(0);
  });

  test("a hostile title is sent as text, as typed, in JSON", async () => {
    fx = madeFixture({ ask: false });
    const hostileTitle = "<video src=x>[a](javascript:alert(1)) https://evil.example";
    const other = "01JF8Z0000000000000000H0ST";
    fx.rec.append({ ev: "piece", piece: other, title: hostileTitle, series: null, template: false });
    const d = door({ socket: fx.socket, mediaRoot: fx.root });
    const r = await d.req(`/made/${other}`);
    expect(r.headers.get("content-type")).toBe("application/json");
    expect(decodeMadeView(await r.json()).title).toBe(hostileTitle);
  });

  test("buildView never names a hash the record's current version does not hold", () => {
    fx = madeFixture();
    const rv = (doorRequest(fx.rec.index, { op: "view", piece: PIECE }) as any).view;
    const v = buildView({ ...rv, posted: null, youtube: null, current: { ...rv.current, text: null } });
    const shas = JSON.stringify(v).match(/[0-9a-f]{64}/g) ?? [];
    for (const s of shas) expect([fx.rendition.sha256, fx.poster.sha256]).toContain(s);
  });
});

describe("GET /made/<piece>/text/<sha>", () => {
  test("a script of the piece: its words; anything else of the piece, or of no piece, is 404 (F16)", async () => {
    fx = madeFixture();
    const d = door({ socket: fx.socket, mediaRoot: fx.root });
    const ok = await d.req(`/made/${PIECE}/text/${fx.script.sha256}`);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ text: fx.script.body });
    expect(ok.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
    expect(ok.headers.get("x-frame-options")).toBe("DENY");
    for (const s of [fx.rendition.sha256, fx.poster.sha256, "c".repeat(64)]) expect((await d.req(`/made/${PIECE}/text/${s}`)).status).toBe(404);
    expect((await d.req(`/made/01JF8Z0000000000000000ZZZZ/text/${fx.script.sha256}`)).status).toBe(404);
  });

  test("bytes swapped under the hash are never sent as his script", async () => {
    fx = madeFixture();
    const d = door({ socket: fx.socket, mediaRoot: fx.root });
    const path = objectPath(fx.objects, fx.script.sha256);
    writeFileSync(path, "X".repeat(fx.script.bytes));
    const r = await d.req(`/made/${PIECE}/text/${fx.script.sha256}`);
    expect(r.status).toBe(404);
    expect(await r.text()).not.toContain("XXXX");
  });

  test("a script over 64 KiB is refused, not cut", async () => {
    fx = madeFixture();
    const big = "word ".repeat(14_000);
    fx.rec.append({ ev: "version", piece: PIECE, role: "script", v: 2, text: { sha256: fx.put(big), bytes: big.length, words: 14_000 } });
    const d = door({ socket: fx.socket, mediaRoot: fx.root });
    expect((await d.req(`/made/${PIECE}/text/${(await import("./made-door-fixture")).sha256(big)}`)).status).toBe(413);
  });
});

describe("logs", () => {
  test("nothing the made routes log names a hash, a piece or a query string", async () => {
    fx = madeFixture();
    const d = door({ socket: fx.socket, mediaRoot: fx.root });
    rmSync(objectPath(fx.objects, fx.poster.sha256));
    await d.req(`/media/${fx.poster.sha256}?k=secretticket`);
    await d.req(`/made/${PIECE}?q=secretquery`);
    // hub-made answering in a shape the door does not read: that is logged too, by event name only.
    rmSync(fx.socket);
    const dir = mkdtempSync(join(tmpdir(), "made-log-"));
    const odd = Bun.listen({ unix: fx.socket, socket: { data(s) { s.write(`{"ok":true,"view":{"piece":"${PIECE}"}}\n`); } } });
    closers.push(() => { odd.stop(true); rmSync(dir, { recursive: true, force: true }); });
    expect((await d.req(`/made/${PIECE}?q=secretquery`)).status).toBe(503);
    expect(d.lines.length).toBeGreaterThan(0);
    for (const l of d.lines) for (const s of [fx.poster.sha256, PIECE, "secretticket", "secretquery"]) expect(l).not.toContain(s);
  });
});
