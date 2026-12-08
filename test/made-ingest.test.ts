/**
 * made-ingest.test.ts: ingest (MEDIA-DESIGN § 10 step 1.3; § 7.3; § 9 M5, M9, M22).
 *
 * The step's filters: `-t "formats"` (M5: the § 5.1 format list, magic bytes, the JPEG re-encode, and every
 * kept object read back through ffprobe to the allowed set), `-t "atoms"` (M5: chapters, a cover, a title, a
 * home-folder path, an external reference, all refused before ffprobe ever opens the file), `-t "manifest"`
 * (M9: a flipped byte, a missing file, an extra file, another node), and `-t "derived rendition"` (M22: a final
 * carrying its own 540p or poster is refused; the hub's own pass ingest and the record takes the version).
 *
 * A refusal names the file and keeps nothing: no object, no partial, no job folder. Fixtures are made here
 * with ffmpeg and deleted; without ffmpeg the media tests skip as "ffmpeg unavailable".
 */
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectFiles, ingestBundle, objectPath, parseManifest, putObject, versionEventFor, type IngestOutcome } from "../door/made-ingest";
import { jpegMarkers } from "../door/made-probe";
import type { Make } from "../door/made-queue";
import { MadeRecord, newUlid, Refused } from "../door/made-record";
import { hubRig, mediaKit, sha256, type HubRig } from "../door/made-testkit";

const media = mediaKit("made-ingest-");
const kit = media.kit;
const SKIP = kit ? "" : ` (skipped: ${media.why})`;
const t = kit ? test : test.skip;
const rigs: HubRig[] = [];
const dirs: string[] = [];
afterAll(() => { kit?.cleanup(); for (const r of rigs) r.close(); for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

const piece = (k: number) => newUlid(1_765_000_000_000 + k, new Uint8Array(10).fill(k));
let bundles = 0;
const bundleFor = (k: number) => `${piece(k)}-${(++bundles).toString(16).padStart(12, "0")}`;
const rig = () => { const r = hubRig(kit?.bins ?? null); rigs.push(r); return r; };
const read = (p: string) => new Uint8Array(readFileSync(p));

/** Every file under a folder, recursively, as paths relative to it. */
function tree(d: string): string[] {
  if (!existsSync(d)) return [];
  return readdirSync(d, { recursive: true, withFileTypes: true }).filter((e) => !e.isDirectory()).map((e) => join(e.parentPath, e.name).slice(d.length + 1)).sort();
}

/** Put files in a bundle's partial folder and ingest them under a manifest (edited, if asked). */
async function ingest(r: HubRig, make: Make, files: Record<string, Uint8Array>, o: { edit?: (m: ReturnType<HubRig["manifest"]>) => unknown; tamper?: (bundle: string) => void } = {}): Promise<{ out: IngestOutcome; bundle: string }> {
  const bundle = bundleFor(50);
  for (const [name, bytes] of Object.entries(files)) {
    const a = r.store.append(bundle, name, 0, bytes);
    if (!a.ok) throw new Error(`append: ${a.why}`);
  }
  const m = r.manifest(bundle, files);
  o.tamper?.(bundle);
  const manifest = parseManifest(o.edit ? o.edit(m) : m, bundle);
  return { out: await ingestBundle({ store: r.store, objects: r.L.objects, bundle, make, manifest, prober: r.prober }), bundle };
}
/** A refusal names the file and keeps nothing of the bundle. */
function refused(r: HubRig, x: { out: IngestOutcome; bundle: string }, file: string | null, why: RegExp) {
  expect(x.out).toEqual({ ok: false, file, why: expect.stringMatching(why) });
  expect(tree(r.L.objects)).toEqual([]);
  expect(existsSync(r.store.partial(x.bundle))).toBe(false);
  expect(readdirSync(r.L.work)).toEqual([]);
}

const fx = kit ? {
  draft: read(kit.mp4("draft.mp4", { w: 1280, h: 720, sec: 3, level: "4.0" })),
  master: read(kit.mp4("master.mp4", { w: 1280, h: 720, sec: 4, level: "4.0" })),
  poster: read(kit.jpeg("poster.jpg")),
  frame: (k: number) => read(kit.jpeg(`frame${k}.jpg`, 640 + 16 * k, 360)),
} : null;

describe(`formats (M5)${SKIP}`, () => {
  t("a draft that meets the format list is kept: a segmented rendition and a re-encoded poster, as objects named by their hash", async () => {
    const r = rig();
    const x = await ingest(r, "draft", { "full.mp4": fx!.draft, "poster.jpg": fx!.poster });
    if (!x.out.ok) throw new Error(x.out.why);
    const [full, poster] = x.out.result.parts;
    expect(full).toMatchObject({ kind: "rendition", mime: "video/mp4", sha256: sha256(fx!.draft), bytes: fx!.draft.length, w: 1280, h: 720, codecs: "avc1.640028,mp4a.40.2" });
    expect(full!.segments!.init[0]).toBe(0);
    expect(full!.segments!.segs.length).toBe(2);
    expect(poster).toMatchObject({ kind: "poster", mime: "image/jpeg", w: 1280, h: 720 });
    // The poster kept is the hub's re-encode, not the Mac's bytes.
    expect(poster!.sha256).not.toBe(sha256(fx!.poster));
    for (const p of x.out.result.parts) {
      const path = objectPath(r.L.objects, p.sha256);
      expect(sha256(read(path))).toBe(p.sha256);
      expect(statSync(path).mode & 0o777).toBe(0o640);
      expect(statSync(path).nlink).toBe(1);
    }
    expect(existsSync(r.store.partial(x.bundle))).toBe(false);
    expect(readdirSync(r.L.work)).toEqual([]);
    expect(r.calls).toEqual(["atoms", "probe", "segments", "probe", "jpeg"]);
  });

  t("frames are re-encoded one by one and numbered from their names", async () => {
    const r = rig();
    const x = await ingest(r, "frames", { "frame-01.jpg": fx!.frame(1), "frame-02.jpg": fx!.frame(2), "frame-03.jpg": fx!.frame(3) });
    if (!x.out.ok) throw new Error(x.out.why);
    expect(x.out.result.parts.map((p) => [p.kind, p.i, p.w])).toEqual([["frame", 1, 656], ["frame", 2, 672], ["frame", 3, 688]]);
  });

  t("every kept object reads back through ffprobe to the allowed set: no chapters, no tags beyond the short list, JPEGs with only JFIF and tables", async () => {
    const r = rig();
    const a = await ingest(r, "draft", { "full.mp4": fx!.draft, "poster.jpg": fx!.poster });
    const b = await ingest(r, "frames", { "frame-01.jpg": fx!.frame(4) });
    expect(a.out.ok && b.out.ok).toBe(true);
    const objects = tree(r.L.objects);
    expect(objects.length).toBe(3);
    for (const rel of objects) {
      const path = join(r.L.objects, rel);
      const pr = spawnSync(kit!.bins.ffprobe, ["-v", "error", "-show_chapters", "-show_format", "-show_streams", "-of", "json", `file:${path}`], { encoding: "utf8", env: {} });
      expect(pr.status).toBe(0);
      const j = JSON.parse(pr.stdout);
      expect(j.chapters ?? []).toEqual([]);
      for (const k of Object.keys(j.format.tags ?? {})) expect(["major_brand", "minor_version", "compatible_brands"]).toContain(k);
      for (const s of j.streams) {
        for (const k of Object.keys(s.tags ?? {})) expect(["language", "handler_name", "vendor_id", "encoder"]).toContain(k);
        expect(s.disposition?.attached_pic ?? 0).toBe(0);
      }
      if (j.format.format_name === "mov,mp4,m4a,3gp,3g2,mj2") expect(j.streams.length).toBe(2);
      else jpegMarkers(readFileSync(path), "output");
      expect(JSON.stringify(j).replace(/"filename":"[^"]*"/, "")).not.toMatch(/\/Users\/|\/home\//);
    }
  });

  const cases: Array<[string, Make, () => Record<string, Uint8Array>, string, RegExp, boolean]> = [
    // [name, make, files, the file named, why, refused before any probe ran]
    ["a PNG named as a frame", "frames", () => ({ "frame-01.jpg": read(kit!.png("p.png")) }), "frame-01.jpg", /not a JPEG \(its magic bytes\)/, true],
    ["a Matroska file named full.mp4", "draft", () => ({ "full.mp4": read(kit!.mkv("m.mkv")), "poster.jpg": fx!.poster }), "full.mp4", /not an MP4 \(its magic bytes\)/, true],
    ["a playlist naming another origin, named full.mp4", "draft", () => ({ "full.mp4": new TextEncoder().encode('#EXTM3U\n#EXT-X-MAP:URI="https://example.invalid/init.mp4"\n#EXTINF:2,\nhttps://example.invalid/x.m4s\n'), "poster.jpg": fx!.poster }), "full.mp4", /not an MP4/, true],
    ["HEVC", "draft", () => ({ "full.mp4": read(kit!.mp4("hevc.mp4", { w: 320, h: 180, sec: 1, codec: "hevc" })), "poster.jpg": fx!.poster }), "full.mp4", /HEVC/, false],
    ["4K", "final", () => ({ "full.mp4": read(kit!.mp4("4k.mp4", { w: 3840, h: 2160, sec: 1, fps: 2, level: "5.1" })), "thumb-1.jpg": fx!.poster }), "full.mp4", /level 4\.2|larger than 1920x1080/, false],
    ["60 frames a second", "draft", () => ({ "full.mp4": read(kit!.mp4("60.mp4", { w: 320, h: 180, sec: 1, fps: 60 })), "poster.jpg": fx!.poster }), "full.mp4", /faster than 30/, false],
    ["a 1080p draft", "draft", () => ({ "full.mp4": read(kit!.mp4("1080.mp4", { w: 1920, h: 1080, sec: 1, level: "4.0" })), "poster.jpg": fx!.poster }), "full.mp4", /taller than 720p/, false],
    ["a faststart (unfragmented) rendition", "draft", () => ({ "full.mp4": read(kit!.mp4("fs.mp4", { w: 320, h: 180, sec: 1, frag: false })), "poster.jpg": fx!.poster }), "full.mp4", /not allowed at the top|must be fragmented/, false],
    ["an ICC-profile JPEG", "draft", () => ({ "full.mp4": fx!.draft, "poster.jpg": read(kit!.iccJpeg("icc.jpg")) }), "poster.jpg", /ICC profile/, false],
    ["an EXIF JPEG", "frames", () => ({ "frame-01.jpg": read(kit!.exifJpeg("exif.jpg")) }), "frame-01.jpg", /EXIF/, false],
    ["a JPEG larger than 1920x1080", "frames", () => ({ "frame-01.jpg": read(kit!.jpeg("big.jpg", 2000, 1200)) }), "frame-01.jpg", /larger than 1920x1080/, false],
  ];
  for (const [name, make, files, file, why, early] of cases) {
    t(`refused: ${name}`, async () => {
      const r = rig();
      const x = await ingest(r, make, files());
      refused(r, x, file, why);
      if (early) expect(r.calls).toEqual([]);
    });
  }
});

describe(`atoms (M5)${SKIP}`, () => {
  const cases: Array<[string, () => Uint8Array, RegExp]> = [
    ["chapters", () => read(kit!.chapters("ch.mp4")), /tref, chapters/],
    ["cover art", () => read(kit!.covr("covr.mp4")), /cover art \(covr\)/],
    ["a title", () => read(kit!.titled("t.mp4")), /title/],
    ["a home-folder path in the metadata", () => read(kit!.homePath("home.mp4")), /home-folder path/],
    ["an external data reference", () => read(kit!.externalDref("dref.mp4", kit!.mp4("base.mp4", { w: 320, h: 180, sec: 1 }))), /external data reference/],
  ];
  for (const [name, bytes, why] of cases) {
    t(`refused before ffprobe opens it: ${name}`, async () => {
      const r = rig();
      const x = await ingest(r, "draft", { "full.mp4": bytes(), "poster.jpg": fx!.poster });
      refused(r, x, "full.mp4", why);
      expect(r.calls).toEqual(["atoms"]);
    });
  }
});

describe("manifest (M9)", () => {
  test("the manifest's own shape: this bundle, known names once each, sizes and hashes", () => {
    const B = bundleFor(1), f = { name: "full.mp4", bytes: 10, sha256: "a".repeat(64) };
    expect(parseManifest({ bundle: B, files: [f] }, B).files).toEqual([f]);
    expect(() => parseManifest({ bundle: bundleFor(2), files: [f] }, B)).toThrow(/another bundle/);
    expect(() => parseManifest({ bundle: B, files: [f], node: "nOther" }, B)).toThrow(/unknown key/);
    expect(() => parseManifest({ bundle: B, files: [f, f] }, B)).toThrow(/twice/);
    expect(() => parseManifest({ bundle: B, files: [] }, B)).toThrow(Refused);
    for (const name of ["manifest.json", "../full.mp4", "full.MP4", "540.mp4", "frame-1.jpg", "thumb-4.jpg", "poster.jpeg", "full.mp4\0"]) {
      expect(() => parseManifest({ bundle: B, files: [{ ...f, name }] }, B)).toThrow(Refused);
    }
    expect(() => parseManifest({ bundle: B, files: [{ ...f, bytes: 6_000_000, name: "poster.jpg" }] }, B)).toThrow(/bytes/);
    expect(() => parseManifest({ bundle: B, files: [{ ...f, sha256: "A".repeat(64) }] }, B)).toThrow(/sha256/);
  });

  test("each job makes exactly its files", () => {
    expectFiles("frames", ["frame-01.jpg", "frame-02.jpg"]);
    expect(() => expectFiles("frames", ["frame-01.jpg", "frame-03.jpg"])).toThrow(/no gap/);
    expect(() => expectFiles("frames", ["frame-01.jpg", "full.mp4"])).toThrow(Refused);
    expectFiles("draft", ["full.mp4", "poster.jpg"]);
    expect(() => expectFiles("draft", ["full.mp4"])).toThrow(/rendition and its poster/);
    expect(() => expectFiles("draft", ["full.mp4", "poster.jpg", "thumb-1.jpg"])).toThrow(Refused);
    expectFiles("final", ["full.mp4", "thumb-1.jpg", "thumb-2.jpg"]);
    expect(() => expectFiles("final", ["full.mp4", "thumb-2.jpg"])).toThrow(/no gap/);
  });

  t("a flipped byte: the file's hash is not the manifest's, and nothing is kept", async () => {
    const r = rig();
    const x = await ingest(r, "draft", { "full.mp4": fx!.draft, "poster.jpg": fx!.poster }, {
      tamper: (b) => { const p = r.store.path(b, "poster.jpg"); const buf = readFileSync(p); buf[200] = buf[200]! ^ 0x01; writeFileSync(p, buf); },
    });
    refused(r, x, "poster.jpg", /sha256 is not the manifest's/);
    expect(r.calls).toEqual([]);
  });

  t("a missing file: the manifest lists one that never arrived", async () => {
    const r = rig();
    const x = await ingest(r, "draft", { "full.mp4": fx!.draft }, { edit: (m) => ({ ...m, files: [...m.files, { name: "poster.jpg", bytes: fx!.poster.length, sha256: sha256(fx!.poster) }] }) });
    refused(r, x, "poster.jpg", /never arrived/);
  });

  t("an extra file: the disk holds one the manifest does not list", async () => {
    const r = rig();
    const x = await ingest(r, "frames", { "frame-01.jpg": fx!.frame(1), "frame-02.jpg": fx!.frame(2) }, { edit: (m) => ({ ...m, files: m.files.filter((f) => f.name === "frame-01.jpg") }) });
    refused(r, x, "frame-02.jpg", /does not list/);
  });

  t("a size that does not match is refused even with the right hash", async () => {
    const r = rig();
    const x = await ingest(r, "frames", { "frame-01.jpg": fx!.frame(1) }, { edit: (m) => ({ ...m, files: m.files.map((f) => ({ ...f, bytes: f.bytes + 1 })) }) });
    refused(r, x, "frame-01.jpg", /size is not the manifest's/);
  });

  test("another node: a manifest from any caller but the pinned Mac is refused before it is read, and the bundle is untouched", async () => {
    const r = rig();
    const offer = r.lease(piece(3), "frames");
    expect((await r.req("POST", `/render/${offer.lease_id}/reserve`, { body: { bytes: 10_000 } })).status).toBe(200);
    expect((await r.upload(offer.bundle, "frame-01.jpg", new Uint8Array(100).fill(7)))[0]!.status).toBe(200);
    const body = r.manifest(offer.bundle, { "frame-01.jpg": new Uint8Array(100).fill(7) });
    for (const caller of ["nOtherNode1CNTRL", null, "", "Max's MacBook Pro"]) {
      const res = await r.req("POST", `/upload/${offer.bundle}/manifest`, { body, caller });
      expect(res.status).toBe(403);
    }
    expect(r.store.size(offer.bundle, "frame-01.jpg")).toBe(100);
    expect(r.q.state.jobs[offer.job_id]!.state).toBe("leased");
    expect(r.calls).toEqual([]);
    expect(r.events).toEqual([]);
  });
});

describe(`derived rendition (M22)${SKIP}`, () => {
  t("a final carrying its own poster is refused: the hub makes it from the master", async () => {
    const r = rig();
    const x = await ingest(r, "final", { "full.mp4": fx!.master, "poster.jpg": fx!.poster, "thumb-1.jpg": fx!.poster });
    refused(r, x, null, /made on the hub/);
    expect(r.calls).toEqual([]);
  });

  test("a final carrying its own 540p cannot even be named: no route, no manifest entry, no job file takes it", async () => {
    const r = rig();
    const offer = r.lease(piece(4), "final");
    await r.req("POST", `/render/${offer.lease_id}/reserve`, { body: { bytes: 10_000 } });
    for (const name of ["540.mp4", "full-540.mp4", "low.mp4", "full540.mp4", "rendition-540.mp4"]) {
      const res = await r.req("PUT", `/upload/${offer.bundle}/${name}?offset=0`, { body: new Uint8Array(10), headers: { "x-chunk-sha256": sha256(new Uint8Array(10)) } });
      expect(res.status).toBe(404);
      expect(() => parseManifest({ bundle: offer.bundle, files: [{ name, bytes: 10, sha256: "a".repeat(64) }] }, offer.bundle)).toThrow(Refused);
    }
    expect(() => expectFiles("final", ["full.mp4", "frame-01.jpg", "thumb-1.jpg"])).toThrow(/540p rendition is made on the hub/);
    expect(existsSync(r.store.partial(offer.bundle))).toBe(false);
  });

  t("the hub's own 540p and poster pass the same checks, and the record takes the final with them", async () => {
    const r = rig();
    const P = piece(5);
    const recDir = mkdtempSync(join(tmpdir(), "made-ingest-rec-"));
    dirs.push(recDir);
    let clock = Date.parse("2026-12-08T03:00:00.000Z");
    const rec = MadeRecord.open(recDir, { now: () => (clock += 1000) });
    const cues = sha256(`${P}-cues`);
    rec.append({ ev: "piece", piece: P, title: "The Long Swim", series: null, template: false });
    rec.append({ ev: "version", piece: P, role: "captions", v: 1, text: { sha256: cues, bytes: 4000, cues: 42 } });
    const x = await ingest(r, "final", { "full.mp4": fx!.master, "thumb-1.jpg": fx!.frame(5), "thumb-2.jpg": fx!.frame(6) });
    if (!x.out.ok) throw new Error(x.out.why);
    const [full, low, poster, t1, t2] = x.out.result.parts;
    expect(full).toMatchObject({ kind: "rendition", h: 720, sha256: sha256(fx!.master) });
    expect(low).toMatchObject({ kind: "rendition", w: 960, h: 540, codecs: "avc1.640028,mp4a.40.2" });
    expect(Math.abs(low!.ms! - full!.ms!)).toBeLessThanOrEqual(2000);
    expect(poster).toMatchObject({ kind: "poster", w: 1280, h: 720 });
    expect([t1!.kind, t1!.i, t2!.kind, t2!.i]).toEqual(["thumb", 1, "thumb", 2]);
    expect(r.calls).toEqual(["atoms", "probe", "segments", "derive540", "atoms", "probe", "segments", "poster", "probe", "jpeg", "probe", "jpeg", "probe", "jpeg"]);
    // Every derived object is in place, named by its hash.
    for (const p of x.out.result.parts) expect(sha256(read(objectPath(r.L.objects, p.sha256)))).toBe(p.sha256);
    const ev = versionEventFor(rec.index, P, x.out.result, { cues });
    const written = rec.append(ev);
    expect(written).toMatchObject({ ev: "version", role: "final", v: 1, cues });
    expect(rec.index.pieces[P]!.versions.find((v) => v.role === "final")!.media.length).toBe(5);
    rec.close();
  });

  t("a final whose master is only 540p is refused: there is nothing to derive", async () => {
    const r = rig();
    const x = await ingest(r, "final", { "full.mp4": read(kit!.mp4("m540.mp4", { w: 960, h: 540, sec: 2, level: "3.1" })), "thumb-1.jpg": fx!.poster });
    refused(r, x, "full.mp4", /taller than 540p/);
  });
});

describe("objects", () => {
  test("an object is put once, by hash, never over another; the same bytes from another piece are shared (F16)", () => {
    const r = rig();
    const bytes = new TextEncoder().encode("same bytes");
    const s = sha256(bytes);
    const a = join(r.root, "a"), b = join(r.root, "b");
    // putObject keeps only a file hub-made made in its final mode (0640); it never chmods one itself (H1).
    writeFileSync(a, bytes, { mode: 0o640 }); writeFileSync(b, bytes, { mode: 0o640 }); chmodSync(a, 0o640); chmodSync(b, 0o640);
    expect(putObject(r.L.objects, s, a)).toBe("new");
    expect(putObject(r.L.objects, s, b)).toBe("existed");
    expect(existsSync(a) || existsSync(b)).toBe(false);
    expect(statSync(objectPath(r.L.objects, s)).nlink).toBe(1);
    writeFileSync(a, new TextEncoder().encode("other bytes!")); chmodSync(a, 0o640);
    expect(() => putObject(r.L.objects, s, a)).toThrow(/not the same file/);
    expect(() => objectPath(r.L.objects, "../../etc/passwd")).toThrow(Refused);
  });
});

describe("cap (M21, ISC-287)", () => {
  // The cap and reservation checks need no ffmpeg: they hold before a byte is probed.
  const capRig = (o: Parameters<typeof hubRig>[1]) => { const r = hubRig(kit?.bins ?? null, o); rigs.push(r); return r; };
  const chunk = (n: number, fill = 7) => new Uint8Array(n).fill(fill);

  test("a reservation past the media cap is 507 with the shortfall and the job is Held; freed space resumes it", async () => {
    let used = 9_000;
    const r = capRig({ capBytes: 10_000, usedBytes: () => used });
    const offer = r.lease(piece(70), "frames");
    const res = await r.req("POST", `/render/${offer.lease_id}/reserve`, { body: { bytes: 1_500 } });
    expect(res.status).toBe(507);
    expect(res.json).toMatchObject({ shortfall: 500 });
    expect(r.q.state.jobs[offer.job_id]!.state).toBe("held");
    expect(r.events.filter((e) => e.kind === "space")).toEqual([{ kind: "space", piece: piece(70), job_id: offer.job_id, shortfall: 500 }]);
    // The leased bundle takes nothing more: its lease ended with the hold.
    expect((await r.upload(offer.bundle, "frame-01.jpg", chunk(10)))[0]!.status).not.toBe(200);
    used = 0;
    expect(r.q.resume(piece(70))?.state).toBe("queued");
  });

  test("one byte past a reservation is 507 and the partial keeps exactly what fit; a reservation that fits is 200", async () => {
    const r = capRig({ capBytes: 10_000, usedBytes: () => 0 });
    const offer = r.lease(piece(71), "frames");
    expect((await r.req("POST", `/render/${offer.lease_id}/reserve`, { body: { bytes: 1_000 } })).status).toBe(200);
    expect((await r.upload(offer.bundle, "frame-01.jpg", chunk(1_000)))[0]!.status).toBe(200);
    const over = await r.req("PUT", `/upload/${offer.bundle}/frame-02.jpg?offset=0`, { body: chunk(1), headers: { "x-chunk-sha256": sha256(chunk(1)) } });
    expect(over.status).toBe(507);
    expect(r.store.bundleBytes(offer.bundle)).toBe(1_000);
  });
});
