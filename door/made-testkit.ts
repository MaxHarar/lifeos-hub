/**
 * made-testkit.ts: tiny media fixtures for the made-* tests (MEDIA-DESIGN § 10 steps 1.3, 1.4). Test support
 * only: nothing in the door or hub-made imports this file.
 *
 * Every fixture is made in the test, with ffmpeg, into a temp folder that the test deletes: a few seconds of
 * test pattern and tone, small enough to make in well under a second while the Mac renders other work. The
 * hostile ones (§ 9 M5) are made the way a careless or hostile render would make them: chapters, cover art, a
 * title, a home-folder path in the metadata, HEVC, 4K, an ICC profile, an external data reference.
 *
 * If ffmpeg or ffprobe is missing, or cannot make an H.264 file, `mediaKit` says why and the tests skip with
 * "ffmpeg unavailable". Nothing is installed.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { layout, Listener, localProber, UploadStore, type Layout, type ListenerDeps, type ListenerEvent, type ListenerReply, type Prober } from "./made-ingest";
import { EMPTY_UDTA, type Bins, type Op } from "./made-probe";
import { CHUNK_MAX, RenderQueue, type Make, type Offer } from "./made-queue";
import type { Sha, Ulid } from "./made-record";

export interface Mp4Opts {
  w?: number; h?: number; sec?: number; fps?: number; level?: string; gop?: number;
  /** Fragmented like the Mac's renditions (§ 5.1). False: a plain faststart file. */
  frag?: boolean;
  codec?: "h264" | "hevc";
  /** Extra ffmpeg options before the output, for the hostile fixtures. */
  extra?: string[];
  /** Keep ffmpeg's own metadata (title, comment, handler names) instead of dropping it. */
  keepMeta?: boolean;
}
export interface MediaKit {
  bins: Bins;
  dir: string;
  path(name: string): string;
  mp4(name: string, o?: Mp4Opts): string;
  jpeg(name: string, w?: number, h?: number): string;
  png(name: string): string;
  mkv(name: string): string;
  /** A clean JFIF with an APP2 ICC_PROFILE segment spliced in after SOI. */
  iccJpeg(name: string): string;
  /** A JFIF with an EXIF (APP1) segment spliced in. */
  exifJpeg(name: string): string;
  chapters(name: string): string;
  covr(name: string): string;
  /** A comment and a handler name naming a home folder. */
  homePath(name: string): string;
  /** A title in the metadata (udta/meta/ilst). */
  titled(name: string): string;
  /** The same file with its data reference's self-contained flag cleared: the media would be elsewhere. */
  externalDref(name: string, from: string): string;
  cleanup(): void;
}

const QUIET = ["-nostdin", "-hide_banner", "-loglevel", "error", "-y"];
const CLEAN = ["-map_metadata", "-1", "-map_chapters", "-1", "-fflags", "+bitexact", "-flags:v", "+bitexact", "-flags:a", "+bitexact"];
const FRAG = ["-movflags", "+frag_keyframe+empty_moov+default_base_moof"];

/** The Mac's ffmpeg and ffprobe, checked by making one tiny H.264 file; null and the reason when they cannot. */
export function mediaKit(prefix: string): { kit: MediaKit } | { kit: null; why: string } {
  const ffmpeg = Bun.which("ffmpeg"), ffprobe = Bun.which("ffprobe");
  if (!ffmpeg || !ffprobe) return { kit: null, why: "ffmpeg unavailable: ffmpeg or ffprobe is not on PATH" };
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const run = (args: string[]) => {
    const r = spawnSync(ffmpeg, [...QUIET, ...args], { encoding: "utf8", timeout: 60_000 });
    if (r.status !== 0) throw new Error(`fixture: ffmpeg failed: ${(r.stderr ?? "").slice(0, 300)}`);
  };
  const path = (name: string) => join(dir, name);
  const src = (w: number, h: number, sec: number, fps: number) => ["-f", "lavfi", "-i", `testsrc2=size=${w}x${h}:rate=${fps}:duration=${sec}`, "-f", "lavfi", "-i", `sine=frequency=440:duration=${sec}:sample_rate=48000`];
  const h264 = (level: string, gop: number) => ["-c:v", "libx264", "-preset", "veryfast", "-crf", "35", "-profile:v:0", "high", "-level:v:0", level, "-pix_fmt", "yuv420p", "-g", String(gop), "-keyint_min", String(gop), "-sc_threshold", "0"];
  const aac = ["-c:a", "aac", "-b:a", "48k"];
  const splice = (name: string, seg: Buffer) => {
    const clean = readFileSync(kit.jpeg(`${name}.clean.jpg`));
    const out = path(name);
    writeFileSync(out, Buffer.concat([clean.subarray(0, 2), seg, clean.subarray(2)]));
    return out;
  };
  const kit: MediaKit = {
    bins: { ffmpeg, ffprobe },
    dir,
    path,
    mp4(name, o = {}) {
      const { w = 640, h = 360, sec = 4, fps = 30, level = "3.1", gop = fps * 2, frag = true, codec = "h264", extra = [], keepMeta = false } = o;
      const v = codec === "hevc" ? ["-c:v", "libx265", "-preset", "ultrafast", "-tag:v", "hvc1", "-x265-params", "log-level=none", "-pix_fmt", "yuv420p"] : h264(level, gop);
      const out = path(name);
      run([...src(w, h, sec, fps), ...v, ...aac, ...(keepMeta ? [] : CLEAN), ...extra, ...(frag ? FRAG : ["-movflags", "+faststart"]), "-f", "mp4", `file:${out}`]);
      return out;
    },
    jpeg(name, w = 1280, h = 720) {
      const out = path(name);
      run(["-f", "lavfi", "-i", `testsrc2=size=${w}x${h}:rate=1:duration=1`, "-frames:v", "1", "-map_metadata", "-1", "-fflags", "+bitexact", "-flags:v", "+bitexact", "-c:v", "mjpeg", "-q:v", "4", "-pix_fmt", "yuvj420p", "-f", "mjpeg", `file:${out}`]);
      return out;
    },
    png(name) {
      const out = path(name);
      run(["-f", "lavfi", "-i", "testsrc2=size=320x180:rate=1:duration=1", "-frames:v", "1", "-c:v", "png", "-f", "image2", `file:${out}`]);
      return out;
    },
    mkv(name) {
      const out = path(name);
      run([...src(320, 180, 1, 30), ...h264("3.0", 30), ...aac, "-f", "matroska", `file:${out}`]);
      return out;
    },
    iccJpeg(name) {
      // A short, plausible ICC header: enough for a decoder to start parsing a profile it should never see.
      const body = Buffer.concat([Buffer.from("ICC_PROFILE\0", "latin1"), Buffer.from([1, 1]), Buffer.alloc(128, 0x41)]);
      const len = Buffer.alloc(2); len.writeUInt16BE(body.length + 2);
      return splice(name, Buffer.concat([Buffer.from([0xff, 0xe2]), len, body]));
    },
    exifJpeg(name) {
      const body = Buffer.concat([Buffer.from("Exif\0\0", "latin1"), Buffer.from("MM\0*\0\0\0\x08\0\0", "latin1")]);
      const len = Buffer.alloc(2); len.writeUInt16BE(body.length + 2);
      return splice(name, Buffer.concat([Buffer.from([0xff, 0xe1]), len, body]));
    },
    chapters(name) {
      const meta = path(`${name}.ffmeta`);
      writeFileSync(meta, ";FFMETADATA1\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=0\nEND=1000\ntitle=One\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=1000\nEND=2000\ntitle=Two\n");
      const out = path(name);
      run([...src(320, 180, 2, 30), "-f", "ffmetadata", "-i", `file:${meta}`, "-map", "0:v", "-map", "1:a", "-map_chapters", "2", "-map_metadata", "-1", ...h264("3.0", 60), ...aac, ...FRAG, "-f", "mp4", `file:${out}`]);
      return out;
    },
    covr(name) {
      // ffmpeg writes no cover box into a fragmented file, so the cover goes in the way a tagger would put it:
      // the muxer's empty udta is swapped for udta{meta{hdlr, ilst{covr{data <jpeg>}}}} and moov's size grows to
      // match. Fragment offsets are relative to their moof, so the file still plays.
      const b = Buffer.from(readFileSync(kit.mp4(`${name}.base.mp4`, { w: 320, h: 180, sec: 2 })));
      const pic = readFileSync(kit.jpeg(`${name}.cover.jpg`, 64, 64));
      const box = (type: string, ...parts: Buffer[]) => { const body = Buffer.concat(parts); const h = Buffer.alloc(8); h.writeUInt32BE(body.length + 8); h.write(type, 4, "latin1"); return Buffer.concat([h, body]); };
      const data = box("data", Buffer.from([0, 0, 0, 13, 0, 0, 0, 0]), pic);
      const hdlr = box("hdlr", Buffer.alloc(8), Buffer.from("mdirappl", "latin1"), Buffer.alloc(9));
      const udta = box("udta", box("meta", Buffer.alloc(4), hdlr, box("ilst", box("covr", data))));
      const empty = Buffer.from(EMPTY_UDTA);
      const at = b.indexOf(empty), moov = b.indexOf(Buffer.from("moov", "latin1")) - 4;
      if (at < 0 || moov < 0) throw new Error("fixture: no empty udta");
      b.writeUInt32BE(b.readUInt32BE(moov) - empty.length + udta.length, moov);
      const out = path(name);
      writeFileSync(out, Buffer.concat([b.subarray(0, at), udta, b.subarray(at + empty.length)]));
      return out;
    },
    homePath(name) {
      return kit.mp4(name, { w: 320, h: 180, sec: 2, keepMeta: true, extra: ["-metadata", "comment=/Users/someone/secret.blend", "-metadata:s:v", "handler_name=/Users/someone/x"] });
    },
    titled(name) {
      return kit.mp4(name, { w: 320, h: 180, sec: 2, keepMeta: true, extra: ["-metadata", "title=Hello"] });
    },
    externalDref(name, from) {
      const b = Buffer.from(readFileSync(from));
      const at = b.indexOf(Buffer.from("dref", "latin1"));
      if (at < 0) throw new Error("fixture: no dref");
      // dref: size(4) 'dref' ver/flags(4) count(4), then 'url ' size(4) type(4) ver(1) flags(3).
      const url = at + 4 + 8 + 4;
      if (b.toString("latin1", url, url + 4) !== "url ") throw new Error("fixture: no url entry");
      b[url + 7] = 0;
      const out = path(name);
      writeFileSync(out, b);
      return out;
    },
    cleanup() { rmSync(dir, { recursive: true, force: true }); },
  };
  try { kit.mp4("selftest.mp4", { w: 160, h: 90, sec: 1 }); }
  catch { kit.cleanup(); return { kit: null, why: "ffmpeg unavailable: it could not make a tiny H.264 file" }; }
  return { kit };
}

// ── A hub on a fake clock: the queue, the upload store, the listener, and a prober that counts its calls ────
export interface HubRig {
  root: string;
  L: Layout;
  store: UploadStore;
  q: RenderQueue;
  listener: Listener;
  /** The prober the listener uses: in-process hub-probe operations, counted. */
  prober: Prober;
  events: ListenerEvent[];
  /** Every hub-probe operation run, in order. */
  calls: Op[];
  pinned: string;
  now(): number;
  tick(ms: number): void;
  /** One request as the listener sees it, from the pinned Mac unless `caller` says otherwise. */
  req(method: string, target: string, o?: { body?: Uint8Array | string | object; headers?: Record<string, string>; caller?: string | null }): Promise<ListenerReply>;
  /** Queue a job and lease it: the offer the Mac would get. */
  lease(piece: Ulid, make: Make, spec?: Record<string, unknown>, inputs?: Array<{ sha256: Sha; bytes: number }>): Offer;
  /** Reserve, then PUT a file in chunks with their hashes. */
  upload(bundle: string, name: string, bytes: Uint8Array, chunk?: number): Promise<ListenerReply[]>;
  /** The manifest for files as uploaded: name, size and whole-file sha256. */
  manifest(bundle: string, files: Record<string, Uint8Array>): { bundle: string; files: Array<{ name: string; bytes: number; sha256: Sha }> };
  close(): void;
}
export const PINNED_ID = "nMacStableID1CNTRL";
export const sha256 = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex");

export function hubRig(bins: Bins | null, o: {
  capBytes?: number; usedBytes?: () => number; checks?: ListenerDeps["checks"]; onEvent?: (e: ListenerEvent) => void; start?: number;
  /** The media group every stored file is given (H1); this process's own group by default. */
  gid?: number;
  /** The listener's keep-alive beat while a manifest is probed (M8). */
  keepAliveMs?: number;
  /** In place of the local ffmpeg prober: a test's own, slow or failing. */
  prober?: Prober;
  /** The queue's monotonic clock (L1); the rig's wall clock by default. */
  mono?: () => number;
} = {}): HubRig {
  const root = mkdtempSync(join(tmpdir(), "made-hub-"));
  const L = layout(root);
  for (const d of [L.upload, L.objects, L.work, L.jobs]) mkdirSync(d, { recursive: true, mode: 0o700 });
  let t = o.start ?? Date.parse("2026-12-08T03:00:00.000Z"), k = 0;
  const now = () => t;
  const q = RenderQueue.open(L.jobs, { now, mono: o.mono, random: (n) => { k++; return Uint8Array.from({ length: n }, (_, i) => (k * 37 + i * 11) & 255); }, capBytes: o.capBytes ?? 50_000_000, usedBytes: o.usedBytes ?? (() => 0) });
  const store = new UploadStore(L.upload, { gid: o.gid });
  const calls: Op[] = [];
  const local = bins ? localProber(L.work, bins, undefined, { gid: o.gid }) : null;
  const prober: Prober = o.prober ?? { run: (op, input) => { calls.push(op); if (!local) throw new Error("no ffmpeg in this rig"); return local.run(op, input); } };
  const events: ListenerEvent[] = [];
  const listener = new Listener({ pinned: PINNED_ID, queue: q, store, objects: L.objects, prober, checks: o.checks, keepAliveMs: o.keepAliveMs, onEvent: (e) => { events.push(e); o.onEvent?.(e); } });
  const rig: HubRig = {
    root, L, store, q, listener, prober, events, calls, pinned: PINNED_ID,
    now, tick: (ms) => { t += ms; },
    req(method, target, r = {}) {
      const b = r.body;
      const body = b === undefined ? null : b instanceof Uint8Array ? b : new TextEncoder().encode(typeof b === "string" ? b : JSON.stringify(b));
      return listener.handle({ method, target, headers: r.headers ?? {}, body, caller: r.caller === undefined ? PINNED_ID : r.caller });
    },
    lease(piece, make, spec = { template: "explainer-v1", shots: [{ n: 1, label: "A shot", seconds: 2 }] }, inputs = []) {
      const j = q.enqueue({ piece, make, spec: { ...spec, piece }, inputs });
      if (!j.ok) throw new Error(`enqueue: ${j.why}`);
      const n = q.next();
      if (!("offer" in n)) throw new Error(`no offer: ${n.none}`);
      return n.offer;
    },
    async upload(bundle, name, bytes, chunk = CHUNK_MAX) {
      const out: ListenerReply[] = [];
      for (let off = 0; off < bytes.length; off += chunk) {
        const part = bytes.subarray(off, Math.min(bytes.length, off + chunk));
        out.push(await rig.req("PUT", `/upload/${bundle}/${name}?offset=${off}`, { body: part, headers: { "x-chunk-sha256": sha256(part) } }));
      }
      return out;
    },
    manifest(bundle, files) {
      return { bundle, files: Object.entries(files).map(([name, b]) => ({ name, bytes: b.length, sha256: sha256(b) })) };
    },
    close() { q.close(); rmSync(root, { recursive: true, force: true }); },
  };
  return rig;
}
