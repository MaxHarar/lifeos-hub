/**
 * His half of made things at the door (MEDIA-DESIGN § 6.1, § 7.2; build step 2.4): notes (upsert on client_id),
 * withdraw, whole, watched, seen, later. The door's own review log, its checks, and what the view shows of it.
 * Answer, post, stop and drop are not here: they are not built.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeMadeActive, decodeMadeView } from "../door/contract";
import { deviceName, mergeSpans, noteText, ReviewLog, WATCHED_WRITE_MS } from "../door/made-review";
import { doorFor, HOST, madeFixture, PIECE, type Fixture } from "./made-door-fixture";

let fx: Fixture | null = null;
const closers: Array<() => void> = [];
afterEach(() => { for (const c of closers.splice(0)) c(); fx?.close(); fx = null; });

const T0 = Date.parse("2026-12-08T03:00:00.000Z");
type Made = Parameters<typeof doorFor>[0];
/** A door on the fixture, with a clock the test moves, and helpers that send what the web app sends. */
function setup(o: { made?: Partial<NonNullable<Made>>; fixture?: Parameters<typeof madeFixture>[0] } = {}) {
  fx = madeFixture(o.fixture);
  let clock = T0 + 60_000;
  const d = doorFor({ socket: fx.socket, mediaRoot: fx.root, now: () => new Date(clock), ...o.made });
  closers.push(d.close);
  let token = "";
  const session = async () => { token = ((await (await d.req("/session")).json()) as { token: string }).token; };
  const post = (path: string, body: unknown, init: { node?: string; token?: string | null; origin?: string; raw?: string; type?: string } = {}) => {
    const headers: Record<string, string> = { "content-type": init.type ?? "application/json", origin: init.origin ?? `https://${HOST}` };
    const t = init.token === undefined ? token : init.token;
    if (t !== null) headers["x-hub-token"] = t;
    return d.req(path, { method: "POST", headers, body: init.raw ?? JSON.stringify(body), node: init.node });
  };
  const note = (body: Record<string, unknown>, init: Parameters<typeof post>[2] = {}) =>
    post(`/made/${PIECE}/notes`, { role: "draft", v: 1, at: { ms: 1200 }, text: "Cut the pause", via: "typed", client_id: "c1", ...body }, init);
  const view = async (node?: string) => decodeMadeView(await (await d.req(`/made/${PIECE}`, { node })).json());
  const reviewRows = () => {
    const path = join(d.stateDir, "review.jsonl");
    try { return readFileSync(path, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { ev: string }); } catch { return []; }
  };
  return { fx: fx!, d, session, post, note, view, reviewRows, tick: (ms: number) => { clock += ms; }, setClock: (ms: number) => { clock = ms; } };
}
const err = async (r: Response) => ({ status: r.status, code: ((await r.json()) as { error: { code: string } }).error.code });

describe("inert without hub-made", () => {
  test("no made config: every review route is 503 made_unavailable, token or not", async () => {
    const d = doorFor(null);
    closers.push(d.close);
    const token = ((await (await d.req("/session")).json()) as { token: string }).token;
    for (const p of [`/made/${PIECE}/notes`, `/made/${PIECE}/notes/1/withdraw`, `/made/${PIECE}/notes/1/whole`, `/made/${PIECE}/watched`, `/made/${PIECE}/seen`, `/made/${PIECE}/later`]) {
      for (const t of [null, token]) {
        const r = await d.req(p, { method: "POST", headers: { "content-type": "application/json", ...(t ? { "x-hub-token": t } : {}) }, body: "{}" });
        expect(await err(r)).toEqual({ status: 503, code: "made_unavailable" });
      }
    }
    expect((await (await d.req("/health")).json()).features).toEqual([]);
  });

  test("made configured, socket gone: a note is 503 and nothing is written", async () => {
    const root = mkdtempSync(join(tmpdir(), "made-review-none-"));
    try {
      const d = doorFor({ socket: join(root, "door.sock"), mediaRoot: root });
      closers.push(d.close);
      const token = ((await (await d.req("/session")).json()) as { token: string }).token;
      const r = await d.req(`/made/${PIECE}/notes`, { method: "POST", headers: { "content-type": "application/json", "x-hub-token": token }, body: JSON.stringify({ role: "draft", v: 1, at: null, text: "x", via: "typed", client_id: "a" }) });
      expect(await err(r)).toEqual({ status: 503, code: "made_unavailable" });
      expect(readFileSync(join(d.stateDir, "review.jsonl"), { flag: "a+" }).length).toBe(0);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe("the door's checks come first", () => {
  test("no session token, a wrong one, or another page's origin: 403 before the body is read", async () => {
    const h = setup();
    await h.session();
    expect(await err(await h.note({}, { token: null }))).toEqual({ status: 403, code: "token_missing" });
    expect(await err(await h.note({}, { token: "nope" }))).toEqual({ status: 403, code: "token_missing" });
    expect(await err(await h.note({}, { origin: "https://evil.example" }))).toEqual({ status: 403, code: "origin_not_allowed" });
    expect(h.reviewRows()).toEqual([]);
  });

  test("GET on a review route is 405; a body that is not JSON, too large, or not sent as JSON is refused", async () => {
    const h = setup();
    await h.session();
    expect((await h.d.req(`/made/${PIECE}/notes`)).status).toBe(405);
    expect(await err(await h.note({}, { raw: "{" }))).toEqual({ status: 400, code: "bad_json" });
    expect(await err(await h.note({}, { type: "text/plain" }))).toEqual({ status: 415, code: "json_only" });
    expect(await err(await h.note({}, { raw: JSON.stringify({ pad: "x".repeat(40_000) }) }))).toEqual({ status: 413, code: "too_large" });
    expect(await err(await h.post(`/made/01JF8Z0000000000000000P1ED/notes`, {}))).toEqual({ status: 404, code: "not_found" });
  });
});

describe("notes", () => {
  test("a note is saved at the playhead with the door's name for the device, and the view shows it", async () => {
    const h = setup();
    await h.session();
    const r = await h.note({}, { node: "Max's iPhone" });
    expect(r.status).toBe(201);
    const n = await r.json();
    expect(n).toEqual({ n: 1, role: "draft", v: 1, at: { ms: 1200 }, text: "Cut the pause", via: "typed", device: "Max's iPhone", made: "2026-12-08T03:01:00.000Z", state: "open" });
    expect((await h.view()).notes).toEqual([n]);
  });

  test("the device comes from the door's record of the caller, never from the body", async () => {
    const h = setup();
    await h.session();
    expect(await err(await h.note({ device: "Forged device" }, { node: "iPad" }))).toEqual({ status: 400, code: "bad_request" });
    const n = await (await h.note({}, { node: "iPad" })).json();
    expect(n.device).toBe("iPad");
    // A node name with markup or hidden characters is cut to plain words, never passed through.
    expect(deviceName("<b>iPad</b>​")).toBe("biPadb");
    expect(deviceName(null)).toBe("unknown device");
    expect(deviceName("x".repeat(80)).length).toBe(40);
  });

  test("upsert on client_id: the same device updates in place, another device may not", async () => {
    const h = setup();
    await h.session();
    const a = await (await h.note({ text: "first" }, { node: "iPhone" })).json();
    h.tick(5_000);
    const b = await h.note({ text: "first, then more", at: { ms: 1300 } }, { node: "iPhone" });
    expect(b.status).toBe(200);
    expect(await b.json()).toEqual({ ...a, text: "first, then more", at: { ms: 1300 } });
    expect(await err(await h.note({ text: "hijack" }, { node: "Mac" }))).toEqual({ status: 409, code: "client_id_taken" });
    expect((await h.view()).notes.map((x) => x.text)).toEqual(["first, then more"]);
  });

  test("a moment must be inside the version: 0 <= ms <= length; a place must fit the version's kind", async () => {
    const h = setup();
    await h.session();
    expect((await h.note({ at: { ms: 0 }, client_id: "z0" })).status).toBe(201);
    expect((await h.note({ at: { ms: 4000 }, client_id: "z1" })).status).toBe(201);
    expect(await err(await h.note({ at: { ms: 4001 }, client_id: "z2" }))).toEqual({ status: 400, code: "out_of_range" });
    expect(await err(await h.note({ at: { ms: -1 }, client_id: "z3" }))).toEqual({ status: 400, code: "bad_request" });
    expect(await err(await h.note({ at: { ms: 1.5 }, client_id: "z4" }))).toEqual({ status: 400, code: "bad_request" });
    expect(await err(await h.note({ at: { frame: 1 }, client_id: "z5" }))).toEqual({ status: 400, code: "bad_request" });
    expect(await err(await h.note({ at: { ms: 1, para: 1 }, client_id: "z6" }))).toEqual({ status: 400, code: "bad_request" });
    expect((await h.note({ at: null, client_id: "z7" })).status).toBe(201);
  });

  test("his words: hidden characters removed, one line, 1 to 280 characters; markup is kept as text", async () => {
    const h = setup();
    await h.session();
    const hostile = "<img src=x onerror=alert(1)>‮​<script>x</script>";
    const n = await (await h.note({ text: hostile, client_id: "h1" })).json();
    expect(n.text).toBe("<img src=x onerror=alert(1)><script>x</script>");
    expect((await (await h.note({ text: "two\nlines", client_id: "h2" })).json()).text).toBe("two lines");
    expect(await err(await h.note({ text: "   ", client_id: "h3" }))).toEqual({ status: 400, code: "bad_text" });
    expect(await err(await h.note({ text: "​​", client_id: "h4" }))).toEqual({ status: 400, code: "bad_text" });
    expect(await err(await h.note({ text: "x".repeat(281), client_id: "h5" }))).toEqual({ status: 400, code: "bad_text" });
    expect((await h.note({ text: "x".repeat(280), client_id: "h6" })).status).toBe(201);
    expect(await err(await h.note({ text: 7, client_id: "h7" }))).toEqual({ status: 400, code: "bad_text" });
    expect(await err(await h.note({ client_id: "../x" }))).toEqual({ status: 400, code: "bad_request" });
    // The view the app reads decodes against the contract with the hostile note in it.
    expect((await h.view()).notes.find((x) => x.n === n.n)!.text).toBe(n.text);
    expect(noteText("a\r\nb")).toEqual({ text: "a b", hidden: 0 });
  });

  test("at most 30 notes on one version, withdrawn ones counted", async () => {
    const h = setup();
    await h.session();
    for (let i = 0; i < 30; i++) expect((await h.note({ client_id: `n${i}`, text: `note ${i}` })).status).toBe(201);
    expect((await h.post(`/made/${PIECE}/notes/1/withdraw`, {})).status).toBe(200);
    expect(await err(await h.note({ client_id: "n30" }))).toEqual({ status: 409, code: "too_many_notes" });
    // An upsert of one of the thirty still lands.
    expect((await h.note({ client_id: "n2", text: "edited" })).status).toBe(200);
  });

  test("only the version open now, or one superseded under 30 minutes ago", async () => {
    const h = setup();
    await h.session();
    expect(await err(await h.note({ v: 2, client_id: "v2" }))).toEqual({ status: 409, code: "not_current" });
    expect(await err(await h.note({ role: "final", client_id: "f1" }))).toEqual({ status: 409, code: "not_current" });
    // A new cut is asked about at 03:00; v1's ask is superseded then.
    h.fx.rec.append({ ev: "version", piece: PIECE, role: "draft", v: 2, media: [{ ...h.fx.rendition, ms: 3000 }, h.fx.poster] });
    h.fx.rec.append({ ev: "ask", piece: PIECE, id: 2, ask: "watch", role: "draft", v: 2, verb: "render_final" });
    h.setClock(T0 + 29 * 60_000);
    expect((await h.note({ client_id: "late1", at: { ms: 3500 } })).status).toBe(201);
    // Held to v1's own length (4000), not v2's (3000).
    expect(await err(await h.note({ client_id: "late2", at: { ms: 4001 } }))).toEqual({ status: 400, code: "out_of_range" });
    expect((await h.note({ v: 2, client_id: "now1", at: { ms: 3000 } })).status).toBe(201);
    expect(await err(await h.note({ v: 2, client_id: "now2", at: { ms: 3001 } }))).toEqual({ status: 400, code: "out_of_range" });
    h.setClock(T0 + 30 * 60_000);
    expect(await err(await h.note({ client_id: "late3" }))).toEqual({ status: 409, code: "not_current" });
  });

  test("withdraw and whole: open notes only, by number on this piece", async () => {
    const h = setup();
    await h.session();
    await h.note({});
    const whole = await h.post(`/made/${PIECE}/notes/1/whole`, {});
    expect(whole.status).toBe(200);
    expect((await whole.json()).at).toBeNull();
    const w = await (await h.post(`/made/${PIECE}/notes/1/withdraw`, {})).json();
    expect(w.state).toBe("withdrawn");
    expect(await err(await h.post(`/made/${PIECE}/notes/1/withdraw`, {}))).toEqual({ status: 409, code: "note_closed" });
    expect(await err(await h.post(`/made/${PIECE}/notes/1/whole`, {}))).toEqual({ status: 409, code: "note_closed" });
    expect(await err(await h.note({ text: "again" }))).toEqual({ status: 409, code: "note_closed" });
    expect(await err(await h.post(`/made/${PIECE}/notes/9/withdraw`, {}))).toEqual({ status: 404, code: "no_such_note" });
    expect(await err(await h.post(`/made/${PIECE}/notes/1/withdraw`, { n: 2 }))).toEqual({ status: 400, code: "bad_request" });
    expect((await h.post(`/made/${PIECE}/notes/0/withdraw`, {})).status).toBe(404);
    expect((await h.view()).notes.map((x) => x.state)).toEqual(["withdrawn"]);
  });

  test("a note starts no turn: the thread and the feed are unchanged", async () => {
    const h = setup();
    await h.session();
    const before = await (await h.d.req("/thread?tail=50")).text();
    const feed = await (await h.d.req("/feed")).text();
    for (let i = 0; i < 3; i++) await h.note({ client_id: `t${i}` });
    await h.post(`/made/${PIECE}/later`, {});
    expect(await (await h.d.req("/thread?tail=50")).text()).toBe(before);
    expect(await (await h.d.req("/feed")).text()).toBe(feed);
  });

  test("the log names events, never his words, the device, or a query string", async () => {
    const h = setup();
    await h.session();
    await h.post(`/made/${PIECE}/notes?secret=QQQ`, { role: "draft", v: 1, at: null, text: "WORDS-ZZZ", via: "typed", client_id: "q1" }, { node: "NodeYYY" });
    await h.post(`/made/${PIECE}/notes/1/withdraw?secret=QQQ`, {});
    const all = h.d.lines.join("\n");
    expect(all).toContain("made: a note was saved");
    expect(all).not.toContain("QQQ");
    expect(all).not.toContain("WORDS-ZZZ");
    expect(all).not.toContain("NodeYYY");
  });
});

describe("watched, the served count, and the gate", () => {
  test("position, spans and version are checked against the version's length", async () => {
    const h = setup();
    await h.session();
    const w = (b: unknown) => h.post(`/made/${PIECE}/watched`, b);
    expect((await w({ v: 1, position_ms: 4000, spans: [[0, 4000]] })).status).toBe(204);
    expect(await err(await w({ v: 1, position_ms: 4001, spans: [] }))).toEqual({ status: 400, code: "bad_request" });
    expect(await err(await w({ v: 1, position_ms: 10, spans: [[0, 4001]] }))).toEqual({ status: 400, code: "bad_request" });
    expect(await err(await w({ v: 1, position_ms: 10, spans: [[30, 20]] }))).toEqual({ status: 400, code: "bad_request" });
    expect(await err(await w({ v: 1, position_ms: 10, spans: Array.from({ length: 201 }, () => [0, 1]) }))).toEqual({ status: 400, code: "bad_request" });
    expect(await err(await w({ v: 2, position_ms: 10, spans: [] }))).toEqual({ status: 409, code: "not_current" });
    expect(await err(await w({ v: 1, position_ms: 10, spans: [], device: "x" }))).toEqual({ status: 400, code: "bad_request" });
  });

  test("written at most once a minute per version per device; folded in memory at once", async () => {
    const h = setup();
    await h.session();
    for (let i = 0; i < 1000; i++) await h.post(`/made/${PIECE}/watched`, { v: 1, position_ms: i, spans: [[0, i]] }, { node: "iPhone" });
    expect(h.reviewRows().filter((r) => r.ev === "watched").length).toBe(1);
    // The view has the newest position even though only one row was written.
    expect((await h.view()).position).toEqual({ ms: 999, device: "iPhone", at: "2026-12-08T03:01:00.000Z" });
    await h.post(`/made/${PIECE}/watched`, { v: 1, position_ms: 5, spans: [] }, { node: "Mac" });
    expect(h.reviewRows().filter((r) => r.ev === "watched").length).toBe(2);
    h.tick(WATCHED_WRITE_MS - 1);
    await h.post(`/made/${PIECE}/watched`, { v: 1, position_ms: 7, spans: [] }, { node: "iPhone" });
    expect(h.reviewRows().filter((r) => r.ev === "watched").length).toBe(2);
    h.tick(1);
    await h.post(`/made/${PIECE}/watched`, { v: 1, position_ms: 8, spans: [] }, { node: "iPhone" });
    expect(h.reviewRows().filter((r) => r.ev === "watched").length).toBe(3);
  });

  test("played: what he claims and what the door served; the gate opens only when the last fragment was served", async () => {
    const h = setup();
    await h.session();
    const v0 = await h.view();
    expect(v0.played).toBeNull();
    expect(v0.gate).toEqual({ end_served: false });
    // A claim alone does not open the gate.
    await h.post(`/made/${PIECE}/watched`, { v: 1, position_ms: 4000, spans: [[0, 4000]] }, { node: "iPhone" });
    const v1 = await h.view();
    expect(v1.played).toEqual({ claimed_ms: 4000, served_ms: 0, end_at: "2026-12-08T03:01:00.000Z", device: "iPhone" });
    expect(v1.gate).toEqual({ end_served: false });
    // The first fragment's bytes, streamed whole: half the film served.
    const [s0] = h.fx.rendition.segments!.segs;
    const r = await h.d.req(`/media/${h.fx.rendition.sha256}`, { node: "iPhone", headers: { range: `bytes=${s0![0]}-${s0![0] + s0![1] - 1}` } });
    expect(r.status).toBe(206);
    await r.arrayBuffer();
    expect((await h.view()).played!.served_ms).toBe(2000);
    expect((await h.view()).gate).toEqual({ end_served: false });
    // The whole file: the last fragment is served, and the gate's server half opens.
    await (await h.d.req(`/media/${h.fx.rendition.sha256}`, { node: "iPhone" })).arrayBuffer();
    const v2 = await h.view();
    expect(v2.played!.served_ms).toBe(4000);
    expect(v2.gate).toEqual({ end_served: true });
  });
});

describe("seen and later", () => {
  test("seen is for a final with a package open now; a draft is refused, and so is an unknown claim", async () => {
    const h = setup();
    await h.session();
    expect(await err(await h.post(`/made/${PIECE}/seen`, { v: 1, what: "thumb" }))).toEqual({ status: 409, code: "not_current" });
    expect(await err(await h.post(`/made/${PIECE}/seen`, { v: 1, what: "everything" }))).toEqual({ status: 400, code: "bad_request" });
  });

  test("later moves the open ask to the board: the row carries due until another ask opens", async () => {
    const h = setup();
    await h.session();
    const r = await h.post(`/made/${PIECE}/later`, {});
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ due: "2026-12-08T03:01:00.000Z" });
    const rows = decodeMadeActive((await (await h.d.req("/made/active")).json()).rows);
    expect(rows[0]!.due).toBe("2026-12-08T03:01:00.000Z");
    // Again: the same time, and no second row.
    h.tick(60_000);
    expect(await (await h.post(`/made/${PIECE}/later`, {})).json()).toEqual({ due: "2026-12-08T03:01:00.000Z" });
    expect(h.reviewRows().filter((x) => x.ev === "later").length).toBe(1);
    h.fx.rec.append({ ev: "version", piece: PIECE, role: "draft", v: 2, media: [h.fx.rendition, h.fx.poster] });
    h.fx.rec.append({ ev: "ask", piece: PIECE, id: 2, ask: "watch", role: "draft", v: 2, verb: "render_final" });
    expect(decodeMadeActive((await (await h.d.req("/made/active")).json()).rows)[0]!.due).toBeNull();
    expect(await err(await h.post(`/made/${PIECE}/later`, { when: "tomorrow" }))).toEqual({ status: 400, code: "bad_request" });
  });

  test("later with nothing waiting is 409", async () => {
    const h = setup({ fixture: { ask: false } });
    await h.session();
    expect(await err(await h.post(`/made/${PIECE}/later`, {}))).toEqual({ status: 409, code: "no_ask" });
  });
});

describe("the review log", () => {
  test("past its cap every write is 507 and nothing is saved; the log says so once", async () => {
    const h = setup({ made: { reviewCapBytes: 700 } });
    await h.session();
    let full = 0;
    for (let i = 0; i < 6; i++) { const r = await h.note({ client_id: `cap${i}` }); if (r.status === 507) { full++; expect((await r.json()).error.code).toBe("review_full"); } }
    expect(full).toBeGreaterThan(0);
    const saved = (await h.view()).notes.length;
    expect(saved).toBe(6 - full);
    expect(h.d.lines.filter((l) => l.includes("review log is full")).length).toBe(1);
  });

  test("reopened, it folds to the same notes; a torn last line is dropped, not glued", () => {
    const dir = mkdtempSync(join(tmpdir(), "made-review-log-"));
    try {
      const path = join(dir, "review.jsonl");
      let t = T0;
      const a = ReviewLog.open(path, { now: () => t });
      a.upsertNote(PIECE, { role: "draft", v: 1, at: { ms: 5 }, text: "one", hidden: 0, via: "typed", client_id: "a", node: "n", device: "iPhone" });
      a.upsertNote(PIECE, { role: "draft", v: 1, at: { ms: 6 }, text: "two", hidden: 0, via: "voice", client_id: "b", node: "n", device: "iPhone" });
      a.closeNote(PIECE, 1, "withdraw", "n", "iPhone");
      t += 1000;
      a.watched(PIECE, { role: "draft", v: 1, node: "n", device: "iPhone", position_ms: 900, spans: [[0, 900]], ended: false });
      appendFileSync(path, '{"ev":"note","piece":"');
      const b = ReviewLog.open(path, { now: () => t });
      expect(b.notesOf(PIECE)).toEqual(a.notesOf(PIECE));
      expect(b.position(PIECE, "draft", 1)).toEqual(a.position(PIECE, "draft", 1));
      expect(readFileSync(path, "utf8").endsWith("\n")).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test("spans merge into sorted disjoint ones and never grow past their cap", () => {
    expect(mergeSpans([[5, 9], [0, 3], [2, 6], [20, 20]])).toEqual([[0, 9]]);
    const many = Array.from({ length: 1000 }, (_, i) => [i * 10, i * 10 + 1] as [number, number]);
    expect(mergeSpans(many).length).toBe(400);
  });
});
