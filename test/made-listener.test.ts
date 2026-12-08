/**
 * made-listener.test.ts: hub-made's listener, as pure request handling (MEDIA-DESIGN § 10 step 1.3; § 6.3;
 * § 9 M16, M21; INTEGRATION-TODO § B).
 *
 * The step's filters: `-t "traversal"` (raw and encoded: refused before anything is matched, and no file
 * appears anywhere), `-t "symlink in partial"` (a link or a shared inode in the upload folder is never
 * written through), `-t "renamed node"` (identity is the pinned StableID, never a name), `-t "node param
 * ignored"` (a `node` in a query or a body never stands for the caller). Around them: M21 (a byte past the
 * reservation is 507, a 9 MiB chunk is 413), a second writer on one bundle, the input route's Range grammar,
 * and the record lines each listener event writes.
 *
 * No socket is opened: every request goes straight to `Listener.handle`. The tests that need real media make
 * it with ffmpeg and skip as "ffmpeg unavailable" without it.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Listener, objectPath, parseRange, parseWhois, recordHooks, route, type Prober } from "../door/made-ingest";
import { CHUNK_MAX, LEASE_S, RenderQueue } from "../door/made-queue";
import { MadeRecord, newUlid, Refused } from "../door/made-record";
import { hubRig, mediaKit, PINNED_ID, sha256, type HubRig } from "../door/made-testkit";

const media = mediaKit("made-listener-");
const kit = media.kit;
const SKIP = kit ? "" : ` (skipped: ${media.why})`;
const tm = kit ? test : test.skip;
const rigs: HubRig[] = [];
const dirs: string[] = [];
afterAll(() => { kit?.cleanup(); for (const r of rigs) r.close(); for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

const piece = (k: number) => newUlid(1_765_000_000_000 + k, new Uint8Array(10).fill(k));
const rig = (o: Parameters<typeof hubRig>[1] = {}) => { const r = hubRig(kit?.bins ?? null, o); rigs.push(r); return r; };
const scratch = () => { const d = mkdtempSync(join(tmpdir(), "made-listener-x-")); dirs.push(d); return d; };
const bytes = (n: number, fill = 7) => new Uint8Array(n).fill(fill);
const jpegish = (n: number) => { const b = bytes(n, 1); b.set([0xff, 0xd8, 0xff, 0xe0]); return b; };

/** Every path under a folder, files and folders, so a stray write anywhere shows. */
function tree(d: string): string[] {
  return readdirSync(d, { recursive: true, withFileTypes: true }).map((e) => join(e.parentPath, e.name).slice(d.length + 1)).sort();
}
/** A leased job with a reservation: the state every upload test starts from. */
async function leased(r: HubRig, k: number, make: "frames" | "draft" | "final" = "frames", reserve = 10_000) {
  const offer = r.lease(piece(k), make);
  expect((await r.req("POST", `/render/${offer.lease_id}/reserve`, { body: { bytes: reserve } })).status).toBe(200);
  return offer;
}
const put = (r: HubRig, bundle: string, name: string, offset: number, body: Uint8Array, o: { sha?: string; caller?: string | null; query?: string } = {}) =>
  r.req("PUT", `/upload/${bundle}/${name}?offset=${offset}${o.query ?? ""}`, { body, headers: { "x-chunk-sha256": o.sha ?? sha256(body) }, caller: o.caller });

describe("traversal (M16)", () => {
  test("the grammar refuses raw and encoded walks, escapes, backslashes, doubled slashes and control characters before matching", () => {
    const B = `${piece(1)}-0123456789ab`;
    const bad400 = [
      `/upload/${B}/../../../etc/passwd`, `/upload/${B}/..%2f..%2fetc%2fpasswd`, `/upload/%2e%2e/full.mp4`, `/upload/${B}/%2e%2e`,
      `/upload/${B}/full.mp4%00`, `/upload/${B}/full%2Emp4`, `/upload/${B}//full.mp4`, `/upload/${B}/./full.mp4`, `/upload/${B}\\full.mp4`,
      `/render/../upload/${B}/full.mp4`, `/upload/${B}/full.mp4#frag`, `/upload/${B}/full.mp4?offset=0?x=1`, `/upload/${B}/ful l.mp4`,
      `/upload/${B}/fullé.mp4`, `/upload/${B}/full.mp4\n`, `/upload/${B}/full.mp4\r\nX-Injected: 1`, `http://hub/upload/${B}/full.mp4`, `*`, ``,
      `/upload/${B}/..`, `/upload/${B}/.`, `/render/input/${"a".repeat(64)}/..`,
    ];
    for (const target of bad400) {
      const r = route("PUT", target);
      expect("status" in r && (r.status === 400 || r.status === 404)).toBe(true);
    }
    for (const target of [`/upload/${B}/full.mp4.partial`, `/upload/${B}/manifest.json`, `/UPLOAD/${B}/full.mp4`, `/upload/${B.toLowerCase()}/full.mp4`, `/upload/${B}/frame-1.jpg`, `/upload/${B}/thumb-4.jpg`, `/upload/x/full.mp4`]) {
      expect(route("PUT", target)).toMatchObject({ status: 404 });
    }
    expect(route("PUT", `/upload/${B}/full.mp4?offset=5`)).toEqual({ r: "put", bundle: B, file: "full.mp4", offset: 5 });
    expect(route("PUT", `/upload/${B}/full.mp4?offset=05`)).toMatchObject({ status: 400 });
    expect(route("PUT", `/upload/${B}/full.mp4?offset=1&offset=2`)).toMatchObject({ status: 400 });
    expect(route("PUT", `/upload/${B}/full.mp4`)).toMatchObject({ status: 400 });
    expect(route("GET", `/upload/${B}/full.mp4?offset=0`)).toMatchObject({ status: 405 });
    expect(route("DELETE", `/render/next`)).toMatchObject({ status: 405 });
  });

  test("through the listener: every walk is refused and no file appears anywhere, inside the hub's folders or beside them", async () => {
    const r = rig();
    const offer = await leased(r, 2);
    const B = offer.bundle;
    const outside = scratch();
    writeFileSync(join(outside, "victim"), "untouched");
    const before = tree(r.root), outsideBefore = tree(outside);
    const rel = outside.split("/").filter(Boolean).map(() => "..").join("/");
    const targets = [
      `/upload/${B}/../../${rel}${outside}/victim`, `/upload/${B}/..%2F..%2Fvictim`, `/upload/${B}/%2e%2e%2fvictim`, `/upload/${B}%2f..%2f..%2fvictim/full.mp4`,
      `/upload/${B}/full.mp4/../../victim`, `/upload/..%5c..%5cvictim`, `/upload/${B}/./full.mp4`, `/upload/${B}//full.mp4`,
    ];
    for (const target of targets) {
      const body = bytes(10);
      const res = await r.req("PUT", `${target}${target.includes("?") ? "&" : "?"}offset=0`, { body, headers: { "x-chunk-sha256": sha256(body) } });
      expect([400, 404]).toContain(res.status);
      const head = await r.req("HEAD", target);
      expect([400, 404, 405]).toContain(head.status);
    }
    expect(tree(r.root)).toEqual(before);
    expect(tree(outside)).toEqual(outsideBefore);
    expect(readFileSync(join(outside, "victim"), "utf8")).toBe("untouched");
    // A valid name for a bundle that is not the caller's open lease is refused too.
    const other = `${piece(9)}-0123456789ab`;
    expect((await put(r, other, "full.mp4", 0, bytes(10))).status).toBe(404);
    expect(existsSync(r.store.partial(other))).toBe(false);
  });
});

describe("symlink in partial (M16)", () => {
  test("a link where a partial file should be is never written through, at offset 0 or later", async () => {
    const r = rig();
    const offer = await leased(r, 3);
    const outside = scratch(), victim = join(outside, "victim");
    writeFileSync(victim, "untouched");
    const dir = r.store.partial(offer.bundle);
    mkdirSync(dir, { mode: 0o700 });
    symlinkSync(victim, join(dir, "frame-01.jpg"));
    for (const off of [0, 9]) expect((await put(r, offer.bundle, "frame-01.jpg", off, bytes(10))).status).toBe(409);
    expect((await r.req("HEAD", `/upload/${offer.bundle}/frame-01.jpg`)).status).toBe(409);
    expect(readFileSync(victim, "utf8")).toBe("untouched");
    // The manifest sees it as what it is: the bundle is refused, the link removed, the target kept.
    const res = await r.req("POST", `/upload/${offer.bundle}/manifest`, { body: { bundle: offer.bundle, files: [{ name: "frame-01.jpg", bytes: 9, sha256: sha256("untouched") }] } });
    expect(res.status).toBe(422);
    expect(res.json).toMatchObject({ error: expect.stringMatching(/not a plain file/) });
    expect(existsSync(dir)).toBe(false);
    expect(readFileSync(victim, "utf8")).toBe("untouched");
  });

  test("a hard link to an outside file is refused: a partial file has exactly one link", async () => {
    const r = rig();
    const offer = await leased(r, 4);
    const outside = scratch(), victim = join(outside, "victim");
    writeFileSync(victim, "0123456789");
    const dir = r.store.partial(offer.bundle);
    mkdirSync(dir, { mode: 0o700 });
    try { linkSync(victim, join(dir, "frame-01.jpg")); } catch { return; } // another filesystem: nothing to link
    expect((await put(r, offer.bundle, "frame-01.jpg", 10, bytes(5))).status).toBe(409);
    expect(readFileSync(victim, "utf8")).toBe("0123456789");
  });

  test("the partial folder itself must be a plain folder, ours, closed to others", async () => {
    const r = rig();
    const offer = await leased(r, 5);
    const outside = scratch();
    symlinkSync(outside, r.store.partial(offer.bundle));
    expect((await put(r, offer.bundle, "frame-01.jpg", 0, bytes(10))).status).toBe(409);
    expect(tree(outside)).toEqual([]);
    rmSync(r.store.partial(offer.bundle));
    mkdirSync(r.store.partial(offer.bundle), { mode: 0o755 });
    chmodSync(r.store.partial(offer.bundle), 0o755);
    expect((await put(r, offer.bundle, "frame-01.jpg", 0, bytes(10))).status).toBe(409);
    chmodSync(r.store.partial(offer.bundle), 0o700);
    expect((await put(r, offer.bundle, "frame-01.jpg", 0, bytes(10))).status).toBe(200);
  });
});

describe("renamed node (M16)", () => {
  test("whois is read for its StableID alone: a node renamed to the Mac's name is still another node", () => {
    expect(parseWhois({ Node: { StableID: PINNED_ID, Name: "maxs-mac.tail.ts.net.", ComputedName: "maxs-mac" }, UserProfile: { LoginName: "max" } })).toBe(PINNED_ID);
    expect(parseWhois({ Node: { StableID: "nOtherNode1CNTRL", Name: "maxs-mac.tail.ts.net.", ComputedName: "maxs-mac" } })).toBe("nOtherNode1CNTRL");
    expect(parseWhois({ Node: { Name: "maxs-mac" } })).toBeNull();
    expect(parseWhois({ Node: { StableID: "n/../x" } })).toBeNull();
    expect(parseWhois({ StableID: PINNED_ID })).toBeNull();
    expect(parseWhois(null)).toBeNull();
    expect(parseWhois("nMacStableID1CNTRL")).toBeNull();
  });

  test("every route answers 403 to any caller but the pinned StableID, whatever it calls itself", async () => {
    const r = rig();
    const offer = await leased(r, 6);
    const before = JSON.stringify(r.q.state);
    for (const caller of ["nOtherNode1CNTRL", "maxs-mac", "Max's MacBook Pro", "", null, PINNED_ID.toLowerCase(), `${PINNED_ID} `]) {
      for (const [m, target, body] of [
        ["GET", "/render/next", undefined], ["POST", `/render/${offer.lease_id}/beat`, { stage: "rendering", done: 1, total: 2, unit: "shot" }],
        ["POST", `/render/${offer.lease_id}/reserve`, { bytes: 20_000 }], ["HEAD", `/upload/${offer.bundle}/frame-01.jpg`, undefined],
        ["POST", `/upload/${offer.bundle}/manifest`, { bundle: offer.bundle, files: [] }], ["GET", `/render/input/${"a".repeat(64)}`, undefined],
      ] as const) {
        expect((await r.req(m, target, { body, caller })).status).toBe(403);
      }
      expect((await put(r, offer.bundle, "frame-01.jpg", 0, bytes(10), { caller })).status).toBe(403);
    }
    expect(JSON.stringify(r.q.state)).toBe(before);
    expect(existsSync(r.store.partial(offer.bundle))).toBe(false);
    expect(() => new Listener({ pinned: "Max's Mac", queue: r.q, store: r.store, objects: r.L.objects, prober: r.prober })).toThrow(/pinned/);
  });
});

describe("node param ignored (M16)", () => {
  test("a node in the query never stands for the caller, and from the Mac it changes nothing", async () => {
    const r = rig();
    expect((await r.req("GET", `/render/next?node=${PINNED_ID}`, { caller: "nOtherNode1CNTRL" })).status).toBe(403);
    r.lease(piece(7), "frames");
    // The lease above is open; from the Mac, an extra node parameter is ignored and the route answers as usual.
    expect((await r.req("GET", "/render/next?node=nOtherNode1CNTRL")).status).toBe(204);
    const offer = Object.values(r.q.state.jobs).find((j) => j.state === "leased")!;
    expect((await r.req("POST", `/render/${offer.lease_id}/reserve?node=x`, { body: { bytes: 1000 } })).status).toBe(200);
    expect((await put(r, offer.bundle, "frame-01.jpg", 0, bytes(10), { query: "&node=nOtherNode1CNTRL" })).status).toBe(200);
    expect((await put(r, offer.bundle, "frame-01.jpg", 10, bytes(10), { caller: "nOtherNode1CNTRL", query: `&node=${PINNED_ID}` })).status).toBe(403);
    expect(r.store.size(offer.bundle, "frame-01.jpg")).toBe(10);
  });

  test("a node in a body is an unknown key: the beat, the reservation and the manifest refuse it", async () => {
    const r = rig();
    const offer = await leased(r, 8);
    expect((await r.req("POST", `/render/${offer.lease_id}/beat`, { body: { stage: "rendering", done: 1, total: 2, unit: "shot", node: PINNED_ID } })).status).toBe(400);
    expect((await r.req("POST", `/render/${offer.lease_id}/reserve`, { body: { bytes: 20_000, node: PINNED_ID } })).status).toBe(400);
    await put(r, offer.bundle, "frame-01.jpg", 0, jpegish(100));
    const res = await r.req("POST", `/upload/${offer.bundle}/manifest`, { body: { bundle: offer.bundle, node: PINNED_ID, files: [{ name: "frame-01.jpg", bytes: 100, sha256: sha256(jpegish(100)) }] } });
    expect(res.status).toBe(422);
    expect(res.json).toMatchObject({ file: "manifest.json", error: expect.stringMatching(/unknown key/) });
    expect(r.calls).toEqual([]);
  });
});

describe("reservation and chunks (M21)", () => {
  test("one byte past the reservation is 507; the file keeps exactly what fit", async () => {
    const r = rig();
    const offer = await leased(r, 10, "frames", 1000);
    expect((await put(r, offer.bundle, "frame-01.jpg", 0, bytes(600))).status).toBe(200);
    expect((await put(r, offer.bundle, "frame-02.jpg", 0, bytes(400))).status).toBe(200);
    const over = await put(r, offer.bundle, "frame-02.jpg", 400, bytes(1));
    expect(over.status).toBe(507);
    expect(over.json).toMatchObject({ error: expect.stringMatching(/past the reservation by 1 byte/) });
    expect(r.store.bundleBytes(offer.bundle)).toBe(1000);
    expect((await r.req("HEAD", `/upload/${offer.bundle}/frame-02.jpg`)).headers).toEqual({ "x-upload-size": "400" });
  });

  test("a 9 MiB chunk is 413, and so is one byte over 8 MiB; nothing is written", async () => {
    const r = rig();
    const offer = await leased(r, 11, "final", 40_000_000);
    expect((await put(r, offer.bundle, "full.mp4", 0, bytes(9 * 1024 * 1024))).status).toBe(413);
    expect((await put(r, offer.bundle, "full.mp4", 0, bytes(CHUNK_MAX + 1))).status).toBe(413);
    expect(r.store.size(offer.bundle, "full.mp4")).toBe(0);
    expect((await put(r, offer.bundle, "full.mp4", 0, bytes(CHUNK_MAX))).status).toBe(200);
  });

  test("each chunk carries its own hash and lands only where the file ends", async () => {
    const r = rig();
    const offer = await leased(r, 12);
    expect((await put(r, offer.bundle, "frame-01.jpg", 0, bytes(10), { sha: sha256("other") })).status).toBe(400);
    expect((await put(r, offer.bundle, "frame-01.jpg", 0, bytes(10), { sha: "not-a-hash" })).status).toBe(400);
    expect((await r.req("PUT", `/upload/${offer.bundle}/frame-01.jpg?offset=0`, { body: bytes(10) })).status).toBe(400);
    expect((await put(r, offer.bundle, "frame-01.jpg", 0, new Uint8Array(0))).status).toBe(400);
    expect((await put(r, offer.bundle, "frame-01.jpg", 5, bytes(10))).status).toBe(409);
    expect((await put(r, offer.bundle, "frame-01.jpg", 0, bytes(10))).status).toBe(200);
    const again = await put(r, offer.bundle, "frame-01.jpg", 0, bytes(10, 9));
    expect(again.status).toBe(409);
    expect(again.json).toMatchObject({ size: 10 });
    expect((await put(r, offer.bundle, "frame-01.jpg", 10, bytes(10, 9))).status).toBe(200);
    expect([...readFileSync(r.store.path(offer.bundle, "frame-01.jpg"))]).toEqual([...bytes(10), ...bytes(10, 9)]);
    expect((await put(r, offer.bundle, "manifest.json", 0, bytes(10))).status).toBe(404);
  });

  test("a reservation that does not fit is 507 with the shortfall, and the job is held", async () => {
    const r = rig({ capBytes: 5000, usedBytes: () => 4000 });
    const offer = r.lease(piece(13), "frames");
    const res = await r.req("POST", `/render/${offer.lease_id}/reserve`, { body: { bytes: 1500 } });
    expect(res.status).toBe(507);
    expect(res.json).toMatchObject({ shortfall: 500 });
    expect(r.q.state.jobs[offer.job_id]!.state).toBe("held");
    expect(r.events).toEqual([{ kind: "space", piece: piece(13), job_id: offer.job_id, shortfall: 500 }]);
  });
});

describe("a second writer", () => {
  test("while a bundle is being checked, a second manifest and every chunk are refused; the first answer stands", async () => {
    const r = rig();
    let release!: () => void;
    const gate = new Promise<void>((ok) => { release = ok; });
    const ran: string[] = [];
    const gated: Prober = { async run(op) { ran.push(op); await gate; throw new Refused("the probe stopped here"); } };
    const listener = new Listener({ pinned: PINNED_ID, queue: r.q, store: r.store, objects: r.L.objects, prober: gated });
    const offer = await leased(r, 14);
    await put(r, offer.bundle, "frame-01.jpg", 0, jpegish(100));
    const manifest = { bundle: offer.bundle, files: [{ name: "frame-01.jpg", bytes: 100, sha256: sha256(jpegish(100)) }] };
    const call = (method: string, target: string, body?: Uint8Array | object, headers: Record<string, string> = {}) =>
      listener.handle({ method, target, headers, body: body === undefined ? null : body instanceof Uint8Array ? body : new TextEncoder().encode(JSON.stringify(body)), caller: PINNED_ID });
    const first = call("POST", `/upload/${offer.bundle}/manifest`, manifest);
    await Bun.sleep(0);
    expect(ran).toEqual(["probe"]);
    expect((await call("POST", `/upload/${offer.bundle}/manifest`, manifest)).status).toBe(409);
    expect((await call("PUT", `/upload/${offer.bundle}/frame-01.jpg?offset=100`, bytes(5), { "x-chunk-sha256": sha256(bytes(5)) })).status).toBe(409);
    expect((await call("HEAD", `/upload/${offer.bundle}/frame-01.jpg`)).status).toBe(409);
    release();
    const res = await first;
    expect(res.status).toBe(422);
    expect(res.json).toMatchObject({ file: "frame-01.jpg", error: "the probe stopped here", outcome: "requeued" });
    expect(existsSync(r.store.partial(offer.bundle))).toBe(false);
  });

  test("a second queue on the same folder is refused: one writer", () => {
    const r = rig();
    expect(() => RenderQueue.open(r.L.jobs, {})).toThrow();
  });
});

describe("the input route", () => {
  test("only the open lease's inputs are served, with one range or the whole file; anything else is 404 or 416", async () => {
    const r = rig();
    const data = new TextEncoder().encode("0123456789abcdefghij");
    const s = sha256(data);
    mkdirSync(join(r.L.objects, "sha256", s.slice(0, 2)), { recursive: true });
    writeFileSync(objectPath(r.L.objects, s), data);
    expect((await r.req("GET", `/render/input/${s}`)).status).toBe(404); // no lease yet
    const offer = r.lease(piece(15), "draft", undefined, [{ sha256: s, bytes: data.length }]);
    expect(offer.inputs).toEqual([{ sha256: s, bytes: 20 }]);
    expect(await r.req("GET", `/render/input/${s}`)).toEqual({ status: 200, headers: { "accept-ranges": "bytes" }, file: { path: objectPath(r.L.objects, s), start: 0, end: 19, size: 20 } });
    expect((await r.req("GET", `/render/input/${s}`, { headers: { range: "bytes=2-5" } }))).toMatchObject({ status: 206, headers: { "content-range": "bytes 2-5/20" }, file: { start: 2, end: 5 } });
    expect((await r.req("GET", `/render/input/${s}`, { headers: { range: "bytes=-4" } })).file).toMatchObject({ start: 16, end: 19 });
    expect((await r.req("GET", `/render/input/${s}`, { headers: { range: "bytes=15-" } })).file).toMatchObject({ start: 15, end: 19 });
    expect((await r.req("GET", `/render/input/${s}`, { headers: { range: "bytes=15-99" } })).file).toMatchObject({ start: 15, end: 19 });
    for (const range of ["bytes=-0", "bytes=0-1,4-5", "bytes=20-", "bytes=5-2", "bytes=", "items=0-1", "bytes=0x1-2", "bytes=1234567890123456-"]) {
      expect((await r.req("GET", `/render/input/${s}`, { headers: { range } })).status).toBe(416);
    }
    expect((await r.req("GET", `/render/input/${sha256("not an input")}`)).status).toBe(404);
    expect((await r.req("GET", `/render/input/${s}`, { caller: "nOtherNode1CNTRL" })).status).toBe(403);
    expect(parseRange(undefined, 0)).toBeNull();
  });
});

describe("record lines from the listener's events (INTEGRATION-TODO § B)", () => {
  const record = () => {
    const d = scratch();
    let t = Date.parse("2026-12-08T03:00:00.000Z");
    return MadeRecord.open(d, { now: () => (t += 1000) });
  };
  const rendering = (rec: MadeRecord, k: number) => {
    rec.append({ ev: "piece", piece: piece(k), title: `Piece ${k}`, series: null, template: false });
    rec.append({ ev: "stage", piece: piece(k), stage: "rendering" });
  };

  test("a heartbeat that changes writes progress (and the stage when it moves); a repeat writes nothing", async () => {
    const rec = record();
    rendering(rec, 20);
    const r = rig({ onEvent: recordHooks(rec) });
    const offer = r.lease(piece(20), "frames");
    const beat = (b: object) => r.req("POST", `/render/${offer.lease_id}/beat`, { body: b });
    const lines = () => rec.index.lines;
    const n0 = lines();
    expect((await beat({ stage: "rendering", done: 1, total: 3, unit: "shot" })).status).toBe(200);
    expect(lines()).toBe(n0 + 1);
    await beat({ stage: "rendering", done: 1, total: 3, unit: "shot" });
    expect(lines()).toBe(n0 + 1);
    await beat({ stage: "sending", done: 2, total: 9, unit: "mb" });
    expect(lines()).toBe(n0 + 3);
    expect(rec.index.pieces[piece(20)]).toMatchObject({ stage: "sending", progress: { done: 2, total: 9, unit: "mb" } });
    rec.close();
  });

  test("a bundle refused twice opens the fix card with bundle_refused; once, the Mac simply renders again", async () => {
    const rec = record();
    rendering(rec, 21);
    const r = rig({ onEvent: recordHooks(rec) });
    const first = await leased(r, 21);
    const send = async (bundle: string) => {
      await put(r, bundle, "frame-01.jpg", 0, bytes(50));
      return r.req("POST", `/upload/${bundle}/manifest`, { body: { bundle, files: [{ name: "frame-01.jpg", bytes: 50, sha256: sha256(bytes(50)) }] } });
    };
    expect((await send(first.bundle)).json).toMatchObject({ file: "frame-01.jpg", error: expect.stringMatching(/not a JPEG/), outcome: "requeued" });
    expect(rec.index.pieces[piece(21)]!.open).toBeNull();
    const again = await r.req("GET", "/render/next");
    expect(again.status).toBe(200);
    const second = again.json as { lease_id: string; bundle: string };
    expect(second.bundle).toBe(first.bundle);
    await r.req("POST", `/render/${second.lease_id}/reserve`, { body: { bytes: 10_000 } });
    expect((await send(second.bundle)).json).toMatchObject({ outcome: "failed" });
    const p = rec.index.pieces[piece(21)]!;
    expect(p.asks.at(-1)).toMatchObject({ ask: "fix", code: "bundle_refused" });
    expect(p.open).toBe(p.asks.at(-1)!.id);
    rec.close();
  });

  test("a lease missed twice opens the fix card with render_failed; a full hub opens the space card", async () => {
    const rec = record();
    rendering(rec, 22);
    rendering(rec, 23);
    const r = rig({ onEvent: recordHooks(rec), capBytes: 5000, usedBytes: () => 4500 });
    r.lease(piece(22), "frames");
    r.tick((LEASE_S + 1) * 1000);
    expect((await r.req("GET", "/render/next")).status).toBe(200); // the first loss requeues and leases again
    r.tick((LEASE_S + 1) * 1000);
    await r.req("GET", "/render/next");
    expect(r.events.filter((e) => e.kind === "lost").map((e) => e.kind === "lost" && e.lost.outcome)).toEqual(["requeued", "failed"]);
    expect(rec.index.pieces[piece(22)]!.asks.at(-1)).toMatchObject({ ask: "fix", code: "render_failed" });
    const offer = r.lease(piece(23), "frames");
    expect((await r.req("POST", `/render/${offer.lease_id}/reserve`, { body: { bytes: 2000 } })).status).toBe(507);
    expect(rec.index.pieces[piece(23)]!.asks.at(-1)).toMatchObject({ ask: "space", code: "hub_space" });
    rec.close();
  });

  test("a record that refuses a hook's line never fails the Mac's request; the refusal is counted for an alert", async () => {
    const rec = record();
    rendering(rec, 24);
    rec.append({ ev: "ask", piece: piece(24), id: rec.index.next_ask, ask: "fix", verb: null, code: "check_failed" });
    const r = rig({ onEvent: recordHooks(rec) });
    const offer = r.lease(piece(24), "frames");
    // The stage cannot move while an ask is open: the record refuses the line, the beat still renews the lease.
    const n0 = rec.index.lines;
    expect((await r.req("POST", `/render/${offer.lease_id}/beat`, { body: { stage: "sending", done: 1, total: 4, unit: "mb" } })).status).toBe(200);
    expect(r.listener.report).toEqual({ hookRefused: 1, lastHookWhy: expect.stringMatching(/ask is open/), ingestErrors: 0, keepAliveErrors: 0, discardErrors: 0 });
    expect(rec.index.lines).toBe(n0);
    rec.close();
  });

  tm(`a bundle that passes becomes the role's next version, its frames labelled from the job's spec, not the Mac's files${SKIP}`, async () => {
    const rec = record();
    rendering(rec, 25);
    const r = rig({ onEvent: recordHooks(rec, { frames: (job) => (job.spec.shots as Array<{ label: string; at_ms: number }>) }) });
    const offer = r.lease(piece(25), "frames", { template: "explainer-v1", shots: [{ n: 1, label: "The boat leaves the ice", at_ms: 0 }, { n: 2, label: "Swell at dawn", at_ms: 4000 }] });
    await r.req("POST", `/render/${offer.lease_id}/reserve`, { body: { bytes: 2_000_000 } });
    const files = { "frame-01.jpg": new Uint8Array(readFileSync(kit!.jpeg("f1.jpg", 640, 360))), "frame-02.jpg": new Uint8Array(readFileSync(kit!.jpeg("f2.jpg", 640, 368))) };
    for (const [name, b] of Object.entries(files)) for (const res of await r.upload(offer.bundle, name, b, 4096)) expect(res.status).toBe(200);
    const res = await r.req("POST", `/upload/${offer.bundle}/manifest`, { body: r.manifest(offer.bundle, files) });
    expect(res).toEqual({ status: 200, json: { ok: true, parts: 2 } });
    expect(r.q.state.jobs[offer.job_id]!.state).toBe("done");
    const v = rec.index.pieces[piece(25)]!.versions.find((x) => x.role === "frames")!;
    expect(v.media.map((m) => [m.i, m.label, m.at_ms, m.h])).toEqual([[1, "The boat leaves the ice", 0, 360], [2, "Swell at dawn", 4000, 368]]);
    expect(existsSync(r.store.partial(offer.bundle))).toBe(false);
    rec.close();
  });
  tm(`a cut that fails a machine check or the lint ends its job and opens the fix card at once; nothing is kept, and a retry revives the job${SKIP}`, async () => {
    for (const [k, code] of [[26, "check_failed"], [27, "lint_refused"]] as const) {
      const rec = record();
      rendering(rec, k);
      const seen: string[] = [];
      const r = rig({
        onEvent: recordHooks(rec, { frames: (job) => (job.spec.shots as Array<{ label: string; at_ms: number }>) }),
        checks: async (c) => { seen.push(`${c.make}:${c.parts.length}`); return { code, detail: "black_frames" }; },
      });
      const spec = { template: "explainer-v1", shots: [{ n: 1, label: "The boat leaves the ice", at_ms: 0 }] };
      const offer = r.lease(piece(k), "frames", spec);
      await r.req("POST", `/render/${offer.lease_id}/reserve`, { body: { bytes: 2_000_000 } });
      const files = { "frame-01.jpg": new Uint8Array(readFileSync(kit!.jpeg(`c${k}.jpg`, 640, 360))) };
      await r.upload(offer.bundle, "frame-01.jpg", files["frame-01.jpg"]);
      const res = await r.req("POST", `/upload/${offer.bundle}/manifest`, { body: r.manifest(offer.bundle, files) });
      expect(res).toEqual({ status: 422, json: { error: `${code}: black_frames`, file: null, outcome: "checked" } });
      expect(seen).toEqual(["frames:1"]);
      expect(r.q.state.jobs[offer.job_id]!.state).toBe("cancelled");
      const p = rec.index.pieces[piece(k)]!;
      expect(p.asks.at(-1)).toMatchObject({ ask: "fix", code, closing: null });
      expect(p.versions.some((x) => x.role === "frames")).toBe(false);
      expect(tree(r.L.objects).filter((x) => x.split("/").length === 3)).toEqual([]);
      expect(existsSync(r.store.partial(offer.bundle))).toBe(false);
      // The same spec again (a Retry) revives the job with its bundle; nothing was counted as a loss.
      const again = r.q.enqueue({ piece: piece(k), make: "frames", spec: { ...spec, piece: piece(k) }, inputs: [] });
      expect(again).toMatchObject({ ok: true, job: { job_id: offer.job_id, state: "queued", bundle: offer.bundle } });
      rec.close();
    }
  });
});
