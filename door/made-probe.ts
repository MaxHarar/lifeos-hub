/**
 * made-probe.ts: hub-probe's operations (MEDIA-DESIGN § 5.1, § 7.1, § 7.3, § 9 M5 and M18; build step 1.4).
 *
 * Every ffmpeg and ffprobe run on the hub is one of these operations, run as `hub-probe` inside its own unit
 * (`hub-probe@<job>.service`: no network, one job folder, read-only input). Each operation is a function that
 * builds an exact argument list and a function that validates what came out. Nothing here ever builds a shell
 * string: every program is started with an argv array, from a fixed absolute path, with an empty environment.
 * The only paths in an argv are the job's two fixed paths (`/in` and `/out/<fixed name>` in the unit), and the
 * only number that is not a constant (the poster's moment) is computed by this code from the probe's duration.
 *
 * The pinned input options (§ 7.1, M18) open every MP4 input: `-protocol_whitelist file,pipe -enable_drefs 0`,
 * the format forced (`-f mp4`, never probed) and `-codec_whitelist h264,aac,mjpeg`. JPEG inputs are forced to
 * `-f mjpeg` and carry the same protocol and codec lists; `-enable_drefs` is the MP4 demuxer's own option and
 * ffmpeg refuses it on any other input (measured on ffmpeg 9.1), and a JPEG has no data references to follow.
 *
 * Two operations are code, not ffmpeg: `atoms` walks the MP4's boxes against an allow-list (F8), and `segments`
 * turns the same walk into the segment table the door builds playlists from (§ 5.1). Both run inside the unit
 * too, because they read hostile bytes. The JPEG marker walk does the same for JPEGs before ffmpeg sees one.
 *
 * What an operation writes is untrusted: `hub-made` reads `result.json` back through `readResult` (a strict
 * reader) and re-checks every output file as it would a file from the Mac (§ 7.1: "Outputs are ingested as
 * untrusted files"). Messages name the rule, never a path, and ffmpeg's own words are never passed on.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, chownSync, closeSync, constants, existsSync, fchmodSync, fchownSync, fstatSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, rmSync, writeFileSync, writeSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { fileFault, myGid, myUid, own, Refused, SETGID_DIR, SHA_RE, strict, type Segments } from "./made-strict";

/** Refuse with the rule that failed (the record's Refused, so every made file refuses the same way). */
function no(why: string): never { throw new Refused(why); }

// ── Operations, jobs, limits ────────────────────────────────────────────────────────────────────────────
export const OPS = ["probe", "atoms", "segments", "derive540", "poster", "jpeg", "streamhash", "remux"] as const;
export type Op = (typeof OPS)[number];
/** A job id (§ 7.1): 16 hex characters, minted by hub-made. */
export const JOB_RE = /^[0-9a-f]{16}$/;
export type Kind = "mp4" | "jpeg";

/** The record's own caps (§ 3.1): a rendition is at most 2 GB, 1920 x 1080 and an hour; a JPEG at most 5 MB. */
export const MP4_MAX = 2_000_000_000;
export const JPEG_MAX = 5_000_000;
export const MS_MAX = 3_600_000;
export const W_MAX = 1920, H_MAX = 1080;
/** A segment lasts at most a minute (the record's rule); with 2-second GOPs (§ 5.1) a real one lasts about 2 s. */
export const SEG_MS_MAX = 60_000;
/** Boxes read whole into memory: the movie header and each fragment header. Media data is never read. */
const MOOV_MAX = 32 * 1024 * 1024, BOX_MAX = 4 * 1024 * 1024, BOXES_MAX = 200_000;
/** Video samples in one file, all fragments together: an hour at 30 fps, with room (M7). */
export const SAMPLES_MAX = 120_000;
/** How long one atom walk may take before it is refused, whatever the file (M7). */
export const WALK_MS = 30_000;

/** The pinned input options (M18). */
export const PINNED = ["-protocol_whitelist", "file,pipe", "-enable_drefs", "0", "-codec_whitelist", "h264,aac,mjpeg"] as const;
const PINNED_JPEG = ["-protocol_whitelist", "file,pipe", "-codec_whitelist", "h264,aac,mjpeg"] as const;
const QUIET = ["-nostdin", "-hide_banner", "-loglevel", "error"] as const;
/** Every MP4 the hub writes: no metadata, no chapters, bit-exact (§ 6.4's final mux). */
const CLEAN = ["-map_metadata", "-1", "-map_chapters", "-1", "-fflags", "+bitexact", "-flags:v", "+bitexact", "-flags:a", "+bitexact"] as const;
const FRAG = ["-movflags", "+frag_keyframe+empty_moov+default_base_moof"] as const;
const MJPEG_OUT = ["-map_metadata", "-1", "-fflags", "+bitexact", "-flags:v", "+bitexact", "-c:v", "mjpeg", "-q:v", "2", "-pix_fmt", "yuvj420p", "-f", "mjpeg"] as const;

/** The one output each writing operation makes, by a name fixed here. */
export const OUT_NAME = { derive540: "540.mp4", poster: "poster.jpg", jpeg: "out.jpg", streamhash: "streamhash.txt", remux: "remux.mp4" } as const;
export const RESULT_NAME = "result.json";

// ── Paths and programs ──────────────────────────────────────────────────────────────────────────────────
/** One job's two paths: the input (read only) and the folder outputs go into. In the unit: `/in` and `/out`. */
export interface JobPaths { input: string; out: string }
export interface Bins { ffmpeg: string; ffprobe: string }
/** Debian's packages (§ 13 D13). The dispatcher never looks a program up on PATH. */
export const HUB_BINS: Bins = { ffmpeg: "/usr/bin/ffmpeg", ffprobe: "/usr/bin/ffprobe" };
const PATH_RE = /^\/(?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]+$/;
/** A path this code may put in an argv: absolute, plain characters, no `.` or `..` segment. Never from a request. */
export function checkPath(p: string, what: string): string {
  if (typeof p !== "string" || p.length > 512 || !PATH_RE.test(p) || p.split("/").some((s) => s === "." || s === "..")) no(`${what} is not a plain absolute path`);
  return p;
}
function checkPaths(p: JobPaths): JobPaths { return { input: checkPath(p.input, "the input"), out: checkPath(p.out, "the output folder") }; }
function checkBins(b: Bins): Bins {
  for (const [k, v] of Object.entries(b)) if (!isAbsolute(v) || !PATH_RE.test(v)) no(`${k} must be an absolute path to the program`);
  return b;
}
const src = (p: string) => `file:${p}`;
const dst = (out: string, name: string) => `file:${join(out, name)}`;

// ── Argument lists, one per operation ───────────────────────────────────────────────────────────────────
export const argv = {
  /** ffprobe: the container, every stream, every chapter, as JSON. */
  probe(kind: Kind, p: JobPaths): string[] {
    const { input } = checkPaths(p);
    return ["-v", "error", ...(kind === "mp4" ? PINNED : PINNED_JPEG), "-f", kind === "mp4" ? "mp4" : "mjpeg", "-show_format", "-show_streams", ...(kind === "mp4" ? ["-show_chapters"] : []), "-of", "json", src(input)];
  },
  /** The 540p rendition from the master (F9): same audio, 2-second IDR frames, fragmented like the master. */
  derive540(p: JobPaths): string[] {
    const { input, out } = checkPaths(p);
    return [...QUIET, ...PINNED, "-f", "mp4", "-i", src(input), "-map", "0:v:0", "-map", "0:a:0",
      "-vf", "scale=-2:540:flags=bicubic", "-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-maxrate", "1500k", "-bufsize", "3000k",
      "-profile:v", "high", "-level:v", "4.0", "-pix_fmt", "yuv420p", "-g", "600", "-sc_threshold", "0", "-force_key_frames", "expr:gte(t,n_forced*2)", "-forced-idr", "1",
      "-c:a", "copy", ...CLEAN, ...FRAG, "-f", "mp4", "-n", dst(out, OUT_NAME.derive540)];
  },
  /** One frame of the master as the poster, at a moment this code chose from the master's length. */
  poster(p: JobPaths, atMs: number): string[] {
    const { input, out } = checkPaths(p);
    if (!Number.isSafeInteger(atMs) || atMs < 0 || atMs > MS_MAX) no("the poster's moment is out of range");
    return [...QUIET, ...PINNED, "-ss", (atMs / 1000).toFixed(3), "-f", "mp4", "-i", src(input), "-map", "0:v:0", "-frames:v", "1", ...MJPEG_OUT, "-n", dst(out, OUT_NAME.poster)];
  },
  /** A JPEG decoded and encoded again: what comes out holds no EXIF, XMP, ICC or comment (§ 7.3 step 5). */
  jpeg(p: JobPaths): string[] {
    const { input, out } = checkPaths(p);
    return [...QUIET, ...PINNED_JPEG, "-f", "mjpeg", "-i", src(input), "-map", "0:v:0", "-frames:v", "1", ...MJPEG_OUT, "-n", dst(out, OUT_NAME.jpeg)];
  },
  /** A sha256 of each stream's packets, to prove a remux carries the same streams (§ 5.1). */
  streamhash(p: JobPaths): string[] {
    const { input, out } = checkPaths(p);
    return [...QUIET, ...PINNED, "-f", "mp4", "-i", src(input), "-map", "0:v:0", "-map", "0:a:0", "-c", "copy", "-f", "streamhash", "-hash", "sha256", "-n", dst(out, OUT_NAME.streamhash)];
  },
  /** The same streams in a faststart file, for an uploader that refuses the fragmented one (§ 5.1, [U]). */
  remux(p: JobPaths): string[] {
    const { input, out } = checkPaths(p);
    return [...QUIET, ...PINNED, "-f", "mp4", "-i", src(input), "-map", "0:v:0", "-map", "0:a:0", "-c", "copy", ...CLEAN, "-movflags", "+faststart", "-f", "mp4", "-n", dst(out, OUT_NAME.remux)];
  },
} as const;
/** The poster's moment: a tenth of the way in, at most ten seconds, so a title card or black open is skipped. */
export const posterMs = (ms: number) => Math.max(0, Math.min(Math.floor(ms / 10), 10_000));

/** Run one program from its absolute path with an argv array: no shell, no environment, a time limit, capped output. */
export interface Ran { code: number | null; stdout: string }
export function runArgv(bin: string, args: readonly string[], timeoutMs: number): Ran {
  if (!isAbsolute(bin)) no("a program is run only from its absolute path");
  const r = spawnSync(bin, [...args], { env: {}, stdio: ["ignore", "pipe", "pipe"], timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, encoding: "utf8", shell: false });
  return { code: r.error ? null : r.status, stdout: typeof r.stdout === "string" ? r.stdout : "" };
}

// ── Sniffing ────────────────────────────────────────────────────────────────────────────────────────────
/** Magic bytes (F15): `ftyp` at offset 4 for MP4, `FF D8 FF` for JPEG. Anything else is neither. */
export function sniff(head: Uint8Array): Kind | null {
  if (head.length >= 8 && head[4] === 0x66 && head[5] === 0x74 && head[6] === 0x79 && head[7] === 0x70) return "mp4";
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return "jpeg";
  return null;
}
/** Open a file to read, refusing a link, and say what it is. */
function openPlain(path: string): { fd: number; size: number } {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW); } catch { return no("the file cannot be opened as a plain file"); }
  const st = fstatSync(fd);
  if (!st.isFile()) { closeSync(fd); no("the file is not a plain file"); }
  return { fd, size: st.size };
}
export function sniffFile(path: string): { kind: Kind | null; size: number } {
  const { fd, size } = openPlain(path);
  try { const head = Buffer.alloc(8); const n = readSync(fd, head, 0, 8, 0); return { kind: sniff(head.subarray(0, n)), size }; } finally { closeSync(fd); }
}

// ── JPEG markers ────────────────────────────────────────────────────────────────────────────────────────
export interface JpegFacts { w: number; h: number; sof: number; progressive: boolean }
/**
 * Walk a JPEG's markers before any decoder sees it. On input only JFIF's APP0, quantisation and Huffman tables,
 * restart intervals, one baseline, extended or progressive frame header and its scans are allowed; APP1 (EXIF,
 * XMP), APP2 (ICC) and every other APPn, comments, arithmetic, lossless and hierarchical frames are refused, as
 * is anything after the end marker. On output (ffmpeg's encoder) only a baseline frame is allowed.
 */
export function jpegMarkers(b: Uint8Array, mode: "input" | "output"): JpegFacts {
  const u16 = (o: number) => (b[o]! << 8) | b[o + 1]!;
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) no("not a JPEG");
  let o = 2, sof: JpegFacts | null = null, scans = 0, app0 = 0;
  for (;;) {
    if (o + 2 > b.length) no("the JPEG ends before its end marker");
    if (b[o] !== 0xff) no("a JPEG marker is missing");
    const m = b[o + 1]!;
    if (m === 0xd9) { if (!sof || scans === 0) no("the JPEG has no image"); if (o + 2 !== b.length) no("bytes follow the JPEG's end marker"); break; }
    if (m === 0xff || m === 0x00 || m === 0x01 || m === 0xd8 || (m >= 0xd0 && m <= 0xd7)) no("a JPEG marker is out of place");
    if (o + 4 > b.length) no("a JPEG segment runs past the file");
    const len = u16(o + 2);
    if (len < 2 || o + 2 + len > b.length) no("a JPEG segment runs past the file");
    const body = b.subarray(o + 4, o + 2 + len);
    if (m === 0xe0) {
      const id = Buffer.from(body.subarray(0, 5)).toString("latin1");
      if (id !== "JFIF\0" && id !== "JFXX\0") no("an APP0 segment that is not JFIF");
      if (++app0 > 2) no("too many APP0 segments");
    } else if (m === 0xe1) no("EXIF or XMP (APP1) is not accepted");
    else if (m === 0xe2) no("an ICC profile (APP2) is not accepted");
    else if (m >= 0xe3 && m <= 0xef) no("an application segment is not accepted");
    else if (m === 0xfe) no("a JPEG comment is not accepted");
    else if (m === 0xdb || m === 0xc4 || m === 0xdd) { /* tables and restart interval */ }
    else if (m === 0xc0 || m === 0xc1 || m === 0xc2) {
      if (sof) no("two frame headers");
      if (mode === "output" && m !== 0xc0) no("the re-encoded JPEG is not baseline");
      if (body.length < 6) no("a short frame header");
      const h = (body[1]! << 8) | body[2]!, w = (body[3]! << 8) | body[4]!;
      if (w < 1 || h < 1) no("the JPEG has no size");
      sof = { w, h, sof: m, progressive: m === 0xc2 };
    } else if (m === 0xda) {
      if (!sof) no("a scan before the frame header");
      scans++;
      if (scans > 64) no("too many scans");
      // Entropy-coded data runs to the next marker that is not a stuffed zero or a restart marker.
      let k = o + 2 + len;
      for (;;) {
        if (k + 1 >= b.length) no("the JPEG ends inside a scan");
        if (b[k] === 0xff && b[k + 1] !== 0x00 && !(b[k + 1]! >= 0xd0 && b[k + 1]! <= 0xd7)) break;
        k++;
      }
      o = k;
      continue;
    } else no("a JPEG marker that is not accepted");
    o += 2 + len;
  }
  if (mode === "output" && app0 !== 1) no("the re-encoded JPEG has no JFIF header");
  return sof!;
}

// ── MP4 boxes ───────────────────────────────────────────────────────────────────────────────────────────
/** What each box may hold. A type not listed under its parent is refused, whatever its name. */
const KIDS: Readonly<Record<string, readonly string[]>> = {
  moov: ["mvhd", "trak", "mvex", "udta"],
  trak: ["tkhd", "edts", "mdia"],
  edts: ["elst"],
  mdia: ["mdhd", "hdlr", "minf"],
  minf: ["vmhd", "smhd", "dinf", "stbl"],
  dinf: ["dref"],
  stbl: ["stsd", "stts", "ctts", "stss", "stsc", "stsz", "stco", "co64", "sdtp", "sgpd", "sbgp", "cslg"],
  mvex: ["mehd", "trex"],
  moof: ["mfhd", "traf"],
  traf: ["tfhd", "tfdt", "trun", "sdtp", "sgpd", "sbgp"],
  mfra: ["tfra", "mfro"],
  avc1: ["avcC", "pasp", "btrt", "colr"],
  mp4a: ["esds", "btrt"],
  stsd: ["avc1", "mp4a"],
  dref: ["url "],
};
/** Bytes before a container's children: a FullBox header and entry count, or a sample entry's fixed fields. */
const SKIP: Readonly<Record<string, number>> = { dref: 8, stsd: 8, avc1: 78, mp4a: 28 };
/** Named so the refusal says what it found (F8); the allow-list already refuses each of them. */
const NAMED: Readonly<Record<string, string>> = { udta: "metadata (udta)", meta: "metadata (meta)", covr: "cover art (covr)", chpl: "chapters (chpl)", rmra: "a movie reference (rmra)", rdrf: "a data reference (rdrf)", tref: "a track reference (tref, chapters)", uuid: "a private box (uuid)", "url ": "a data reference", "urn ": "a data reference by name (urn)", hvc1: "HEVC video", hev1: "HEVC video" };
/**
 * The one `udta` allowed: ffmpeg's MP4 muxer always writes this empty iTunes skeleton, even with
 * `-map_metadata -1` and bit-exact flags (measured on ffmpeg 9.1): `udta{meta{hdlr 'mdir' 'appl', ilst{}}}`,
 * 61 bytes. Anything else under `udta` (a title, a comment, a cover, chapters, a location) is refused.
 */
export const EMPTY_UDTA = Buffer.from("0000003d75647461000000356d6574610000000000000021" + "68646c7200000000000000006d6469726170706c00000000" + "000000000000000008696c7374", "hex");
const PATHLIKE = [Buffer.from("/Users/"), Buffer.from("/home/")];
/** What a refused `udta` was found to carry, named in the refusal. */
const UDTA_NAMES: ReadonlyArray<[string, string]> = [["covr", "cover art (covr)"], ["chpl", "chapters (chpl)"], ["\xa9xyz", "a location (\xa9xyz)"], ["loci", "a location (loci)"], ["\xa9cmt", "a comment (\xa9cmt)"], ["\xa9nam", "a title (\xa9nam)"], ["\xa9too", "an encoder name (\xa9too)"], ["\xa9day", "a date (\xa9day)"], ["\xa9ART", "an artist (\xa9ART)"], ["desc", "a description (desc)"]];
/** A box type for a refusal: four printable characters in quotes, or its bytes in hex. */
const boxName = (type: string) => own(NAMED, type) ?? (/^[\x20-\x7e]{4}$/.test(type) ? `a "${type}" box` : `a box of type 0x${Buffer.from(type, "latin1").toString("hex")}`);
const TOPS = { rendition: ["ftyp", "moov", "moof", "mdat", "sidx", "mfra"], remux: ["ftyp", "moov", "free", "mdat"] } as const;

interface Track { id: number; handler: "vide" | "soun"; timescale: number; entry: "avc1" | "mp4a"; codec: string; trexDuration: number; trexFlags: number; level?: number }
interface Frag { off: number; len: number; videoTicks: number; videoSamples: number; firstSync: boolean }
export interface Mp4Facts {
  mode: "rendition" | "remux";
  size: number;
  /** The top-level boxes in order. */
  tops: Array<{ type: string; off: number; size: number }>;
  /** The playlist's CODECS, from avcC and esds: `avc1.640028,mp4a.40.2`. */
  codecs: string;
  video: { id: number; timescale: number; level: number };
  audio: { id: number; timescale: number };
  /** A rendition's init range (ftyp and moov) and its fragments; empty for a remux. */
  init: [number, number] | null;
  frags: Frag[];
}

type Ctx = { count: number; tracks: Track[]; cur: Partial<Track> | null; trex: Map<number, { dur: number; flags: number }> };
/** What one file's walk may spend, shared by every box and fragment in it: boxes, video samples and time (M7). */
type Budget = { boxes: number; samples: number; deadline: number; now: () => number };
const late = (b: Budget) => { if (b.now() > b.deadline) no("the file took too long to read"); };
const ascii4 = (b: Uint8Array, o: number) => String.fromCharCode(b[o]!, b[o + 1]!, b[o + 2]!, b[o + 3]!);
const u32 = (b: Uint8Array, o: number) => ((b[o]! << 24) >>> 0) + (b[o + 1]! << 16) + (b[o + 2]! << 8) + b[o + 3]!;
const u64 = (b: Uint8Array, o: number) => { const hi = u32(b, o), lo = u32(b, o + 4); if (hi >= 0x200000) no("a 64-bit size is too large"); return hi * 2 ** 32 + lo; };
const hex2 = (n: number) => n.toString(16).padStart(2, "0");

/** One box header in memory: [type, header length, whole size]. */
function header(b: Uint8Array, o: number, end: number): [string, number, number] {
  if (o + 8 > end) no("a box header runs past its parent");
  let size = u32(b, o), h = 8;
  const type = ascii4(b, o + 4);
  if (size === 1) { if (o + 16 > end) no("a box header runs past its parent"); size = u64(b, o + 8); h = 16; }
  else if (size === 0) no("a box without a size");
  if (size < h || o + size > end) no(`${boxName(type)} runs past its parent`);
  return [type, h, size];
}

/** The children of a box held in memory, each checked against its parent's allow-list. */
function kids(b: Uint8Array, start: number, end: number, parent: string, ctx: Ctx, depth: number): void {
  if (depth > 12) no("boxes are nested too deep");
  const allowed = own(KIDS, parent) ?? [];
  let o = start, n = 0;
  while (o < end) {
    const [type, h, size] = header(b, o, end);
    if (++ctx.count > BOXES_MAX) no("too many boxes");
    n++;
    if (!allowed.includes(type)) no(`${boxName(type)} is not allowed inside ${parent}`);
    leaf(b, o, h, size, type, parent, ctx, depth);
    o += size;
  }
  if (o !== end) no(`${parent} has bytes left over`);
  if ((parent === "stsd" || parent === "dref") && n !== 1) no(`${parent} must hold exactly one entry`);
}

function leaf(b: Uint8Array, o: number, h: number, size: number, type: string, parent: string, ctx: Ctx, depth: number): void {
  const p = o + h, end = o + size;
  const body = b.subarray(p, end);
  switch (type) {
    case "udta": {
      const box = Buffer.from(b.subarray(o, end));
      if (size === EMPTY_UDTA.length && box.equals(EMPTY_UDTA)) return;
      const found = UDTA_NAMES.find(([t]) => box.includes(Buffer.from(t, "latin1")));
      return no(`metadata (udta) is not allowed${found ? `: it holds ${found[1]}` : ""}; only the muxer's empty skeleton is`);
    }
    case "trak":
      if (ctx.cur) no("a track inside a track");
      ctx.cur = {};
      kids(b, p, end, type, ctx, depth + 1);
      if (!ctx.cur.id || !ctx.cur.handler || !ctx.cur.timescale || !ctx.cur.entry || !ctx.cur.codec) no("a track is missing its header, handler, time scale or sample entry");
      ctx.tracks.push({ trexDuration: 0, trexFlags: 0, ...ctx.cur } as Track);
      ctx.cur = null;
      return;
    case "tkhd": {
      const v = body[0]!;
      if (v > 1) no("an unknown tkhd version");
      ctx.cur!.id = u32(body, v === 1 ? 20 : 12);
      return;
    }
    case "mdhd": {
      const v = body[0]!;
      if (v > 1) no("an unknown mdhd version");
      const ts = u32(body, v === 1 ? 20 : 12);
      if (ts < 1 || ts > 10_000_000) no("a track's time scale is out of range");
      ctx.cur!.timescale = ts;
      return;
    }
    case "hdlr": {
      if (body.length < 25) no("a short handler");
      const handler = ascii4(body, 8);
      if (handler !== "vide" && handler !== "soun") no(`a ${JSON.stringify(handler)} track is not allowed (one video and one audio track)`);
      const name = Buffer.from(body.subarray(24)).toString("latin1").replace(/\0+$/, "");
      if (!["", "VideoHandler", "SoundHandler"].includes(name)) no("a track handler carries a name");
      ctx.cur!.handler = handler;
      return;
    }
    case "dref":
      if (u32(body, 4) !== 1) no("a data reference table must hold exactly one entry");
      kids(b, p + 8, end, type, ctx, depth + 1);
      return;
    case "url ":
      // Self-contained (flag 0x1) and no location: the media is in this file and nowhere else (F8).
      if (size !== 12 || u32(body, 0) !== 1) no("an external data reference (dref) is not allowed");
      return;
    case "stsd":
      if (u32(body, 4) !== 1) no("a sample description must hold exactly one entry");
      kids(b, p + 8, end, type, ctx, depth + 1);
      return;
    case "avc1":
      if (body.length < 78) no("a short video sample entry");
      if (ctx.cur!.handler !== "vide") no("a video entry in a track that is not video");
      ctx.cur!.entry = "avc1";
      kids(b, p + 78, end, type, ctx, depth + 1);
      if (!ctx.cur!.codec) no("H.264 video without its configuration (avcC)");
      return;
    case "avcC": {
      if (body.length < 7 || body[0] !== 1) no("an H.264 configuration that cannot be read");
      if (body[1] !== 100) no("H.264 video that is not High profile");
      if (body[3]! < 1 || body[3]! > 42) no("H.264 video above level 4.2");
      ctx.cur!.codec = `avc1.${hex2(body[1]!)}${hex2(body[2]!)}${hex2(body[3]!)}`;
      ctx.cur!.level = body[3]!;
      return;
    }
    case "colr": {
      const t = ascii4(body, 0);
      if (t !== "nclx" && t !== "nclc") no("a colour box carrying a profile is not allowed");
      return;
    }
    case "mp4a": {
      if (body.length < 28) no("a short audio sample entry");
      if (ctx.cur!.handler !== "soun") no("an audio entry in a track that is not audio");
      if (((body[8]! << 8) | body[9]!) !== 0) no("a QuickTime sound description is not allowed");
      ctx.cur!.entry = "mp4a";
      kids(b, p + 28, end, type, ctx, depth + 1);
      if (!ctx.cur!.codec) no("AAC audio without its descriptor (esds)");
      return;
    }
    case "esds": ctx.cur!.codec = esds(body); return;
    case "trex": {
      if (body.length < 24) no("a short trex");
      ctx.trex.set(u32(body, 4), { dur: u32(body, 12), flags: u32(body, 20) });
      return;
    }
    default:
      if (KIDS[type]) kids(b, p, end, type, ctx, depth + 1);
  }
}

/** The AAC descriptor: plain MPEG-4 audio, AAC-LC, and no URL to a stream kept elsewhere. */
function esds(body: Uint8Array): string {
  let o = 4;
  const desc = (want: number): [number, number] => {
    if (body[o] !== want) no("an AAC descriptor that cannot be read");
    o++;
    let len = 0;
    for (let k = 0; k < 4; k++) { const x = body[o++]!; len = (len << 7) | (x & 0x7f); if (!(x & 0x80)) break; }
    if (o + len > body.length) no("an AAC descriptor runs past its box");
    return [o, o + len];
  };
  const [es] = desc(0x03);
  o = es + 2;
  const flags = body[o++]!;
  if (flags & 0x40) no("an audio stream kept at a URL is not allowed");
  if (flags & 0x80) o += 2;
  if (flags & 0x20) o += 2;
  const [dc] = desc(0x04);
  if (body[dc] !== 0x40) no("audio that is not MPEG-4 audio");
  o = dc + 13;
  const [ds, de] = desc(0x05);
  if (de - ds < 2) no("an AAC configuration that cannot be read");
  const aot = body[ds]! >> 3;
  if (aot !== 2) no("audio that is not AAC-LC");
  return "mp4a.40.2";
}

/**
 * One fragment header: its video track's duration in ticks and whether it opens on a sync sample. Its boxes and
 * samples count against the file's one budget, so many fragments cannot each spend a fresh allowance (M7).
 */
function fragment(b: Uint8Array, hlen: number, tracks: Track[], budget: Budget): { ticks: number; samples: number; sync: boolean } {
  const ctx: Ctx = { count: budget.boxes, tracks: [], cur: null, trex: new Map() };
  kids(b, hlen, b.length, "moof", ctx, 1);
  budget.boxes = ctx.count;
  let ticks = 0, samples = 0, sync: boolean | null = null;
  const video = tracks.find((t) => t.handler === "vide")!;
  // Walk the trafs again for their numbers; the allow-list already held.
  let o = hlen;
  while (o < b.length) {
    const [type, h, size] = header(b, o, b.length);
    if (++budget.boxes > BOXES_MAX) no("too many boxes");
    if (type === "traf") {
      let k = o + h, id = -1, defDur = -1, defFlags = -1;
      while (k < o + size) {
        const [t2, h2, s2] = header(b, k, o + size);
        if (++budget.boxes > BOXES_MAX) no("too many boxes");
        const x = b.subarray(k + h2, k + s2);
        if (t2 === "tfhd") {
          const f = u32(x, 0) & 0xffffff;
          if (f & ~0x03003b) no("a fragment header with unknown flags");
          id = u32(x, 4);
          let q = 8;
          if (f & 0x01) q += 8;
          if (f & 0x02) q += 4;
          if (f & 0x08) { defDur = u32(x, q); q += 4; }
          if (f & 0x10) q += 4;
          if (f & 0x20) { defFlags = u32(x, q); q += 4; }
          if (q > x.length) no("a short fragment header");
        } else if (t2 === "trun" && id === video.id) {
          const f = u32(x, 0) & 0xffffff;
          if (f & ~0x000f05) no("a sample run with unknown flags");
          const count = u32(x, 4);
          let q = 8;
          if (f & 0x01) q += 4;
          let first = -1;
          if (f & 0x04) { first = u32(x, q); q += 4; }
          const per = ((f & 0x100) ? 4 : 0) + ((f & 0x200) ? 4 : 0) + ((f & 0x400) ? 4 : 0) + ((f & 0x800) ? 4 : 0);
          if (count > 1_000_000 || q + per * count > x.length) no("a sample run runs past its box");
          budget.samples += count;
          if (budget.samples > SAMPLES_MAX) no("the file holds too many video samples");
          const dur0 = defDur >= 0 ? defDur : video.trexDuration;
          // Only the first sample's flags matter (does the run open on a key frame?); with no per-sample durations
          // the run's length is one multiplication, not a loop over every sample.
          let fl0 = defFlags >= 0 ? defFlags : video.trexFlags;
          if (count > 0 && (f & 0x400)) fl0 = u32(x, q + ((f & 0x100) ? 4 : 0) + ((f & 0x200) ? 4 : 0));
          if (count > 0 && first >= 0) fl0 = first;
          if (sync === null && count > 0) sync = (fl0 & 0x00010000) === 0;
          if (f & 0x100) {
            for (let s = 0; s < count; s++) {
              if ((s & 0xfff) === 0) late(budget);
              ticks += u32(x, q + per * s);
            }
          } else ticks += dur0 * count;
          samples += count;
        }
        k += s2;
      }
    }
    o += size;
  }
  return { ticks, samples, sync: sync === true };
}

/**
 * Walk an MP4 against the allow-list without reading its media data (F8). A rendition is `ftyp`, `moov`, then
 * `moof`+`mdat` pairs, then an optional `mfra`, with a `sidx` allowed between; a remux (faststart, for YouTube
 * only) is `ftyp`, `moov`, padding, `mdat`. Exactly one H.264 High (≤ 4.2) video track and one AAC-LC audio
 * track; no metadata, chapters, covers, external references or private boxes anywhere; no `/Users/` or
 * `/home/` in any byte outside the media data.
 */
export function walkMp4(path: string, mode: "rendition" | "remux" = "rendition", o0: { deadline?: number; now?: () => number } = {}): Mp4Facts {
  const now = o0.now ?? (() => performance.now());
  const budget: Budget = { boxes: 0, samples: 0, deadline: o0.deadline ?? now() + WALK_MS, now };
  const { fd, size } = openPlain(path);
  try {
    if (size < 16 || size > MP4_MAX) no(size < 16 ? "the MP4 is empty" : "the MP4 is larger than 2 GB");
    const tops: Mp4Facts["tops"] = [];
    const ctx: Ctx = { count: 0, tracks: [], cur: null, trex: new Map() };
    const head = Buffer.alloc(16);
    const read = (off: number, len: number) => { const buf = Buffer.alloc(len); let got = 0; while (got < len) { const n = readSync(fd, buf, got, len - got, off + got); if (n <= 0) no("the MP4 ends inside a box"); got += n; } return buf; };
    const frags: Frag[] = [];
    let o = 0, moovEnd = -1, lastMoof: { off: number; size: number; info: { ticks: number; samples: number; sync: boolean } } | null = null;
    while (o < size) {
      late(budget);
      if (++budget.boxes > BOXES_MAX) no("too many boxes");
      const n = readSync(fd, head, 0, Math.min(16, size - o), o);
      const [type, h, bsize] = headerAt(head, n, o, size);
      if (!(TOPS[mode] as readonly string[]).includes(type)) no(`${boxName(type)} is not allowed at the top of the file`);
      const prev = tops[tops.length - 1]?.type;
      tops.push({ type, off: o, size: bsize });
      if (tops.length === 1 && type !== "ftyp") no("the file does not start with ftyp");
      if (tops.length === 2 && type !== "moov") no("the movie header does not follow ftyp");
      if (type === "ftyp" && tops.length !== 1) no("a second ftyp");
      if (type === "moov" && tops.length !== 2) no("a second movie header");
      if (prev === "mfra") no("boxes follow the fragment index");
      if (type !== "mdat") {
        const cap = type === "moov" ? MOOV_MAX : BOX_MAX;
        if (bsize > cap) no(`a ${type} box is larger than this code reads`);
        const box = read(o, bsize);
        for (const needle of PATHLIKE) if (box.includes(needle)) no("a home-folder path is written in the file");
        if (type === "ftyp") ftyp(box);
        else if (type === "moov") {
          ctx.count = budget.boxes;
          kids(box, h, bsize, "moov", ctx, 1);
          budget.boxes = ctx.count;
          moovEnd = o + bsize;
        } else if (type === "moof") {
          if (mode !== "rendition") no("a fragment in a faststart file");
          if (lastMoof) no("a fragment header with no media data after it");
          lastMoof = { off: o, size: bsize, info: fragment(box, h, tracksOf(ctx), budget) };
        } else if (type === "mfra") { ctx.count = budget.boxes; kids(box, h, bsize, "mfra", ctx, 1); budget.boxes = ctx.count; }
        else if (type === "free") { if (mode !== "remux" || bsize > 4096) no("padding is not allowed"); }
      } else {
        if (mode === "rendition") {
          if (!lastMoof || prev !== "moof") no("media data without a fragment header before it");
          const { info } = lastMoof;
          if (info.samples < 1) no("a fragment with no video");
          if (!info.sync) no("a fragment that does not open on a key frame");
          frags.push({ off: lastMoof.off, len: lastMoof.size + bsize, videoTicks: info.ticks, videoSamples: info.samples, firstSync: info.sync });
          lastMoof = null;
        } else if (tops.filter((t) => t.type === "mdat").length > 1) no("a second media data box");
      }
      o += bsize;
    }
    if (lastMoof) no("a fragment header with no media data after it");
    if (moovEnd < 0) no("no movie header");
    const tracks = tracksOf(ctx);
    const video = tracks.find((t) => t.handler === "vide"), audio = tracks.find((t) => t.handler === "soun");
    if (tracks.length !== 2 || !video || !audio) no("the file must hold exactly one video and one audio track");
    if (mode === "rendition" && frags.length < 1) no("a rendition must be fragmented");
    if (mode === "remux" && !tops.some((t) => t.type === "mdat")) no("no media data");
    return {
      mode, size, tops, codecs: `${video.codec},${audio.codec}`,
      video: { id: video.id, timescale: video.timescale, level: video.level ?? 0 }, audio: { id: audio.id, timescale: audio.timescale },
      init: mode === "rendition" ? [0, moovEnd] : null, frags,
    };
  } finally { closeSync(fd); }
}
function headerAt(head: Buffer, n: number, o: number, size: number): [string, number, number] {
  if (n < 8) no("a box header runs past the file");
  let bsize = u32(head, 0), h = 8;
  const type = ascii4(head, 4);
  if (bsize === 1) { if (n < 16) no("a box header runs past the file"); bsize = u64(head, 8); h = 16; }
  else if (bsize === 0) no("a box without a size");
  if (bsize < h || o + bsize > size) no(`${boxName(type)} runs past the file`);
  return [type, h, bsize];
}
function tracksOf(ctx: Ctx): Track[] {
  return ctx.tracks.map((t) => { const x = ctx.trex.get(t.id); return x ? { ...t, trexDuration: x.dur, trexFlags: x.flags } : t; });
}
function ftyp(box: Buffer): void {
  const body = box.subarray(8);
  if (body.length < 8 || (body.length - 8) % 4 !== 0 || body.length > 8 + 4 * 16) no("a file type box that cannot be read");
  for (let k = 0; k < body.length; k += 4) { if (k === 4) continue; if (!/^[a-z0-9]{4}$/.test(ascii4(body, k))) no("a brand that is not plain"); }
}

/** The segment table (§ 5.1): the init range, then each fragment's byte offset, length and duration in ms. */
export function segmentTable(f: Mp4Facts): Segments & { ms: number; bandwidth: number } {
  if (f.mode !== "rendition" || !f.init) no("only a rendition has segments");
  if (f.frags.length > 3600) no("too many fragments");
  let total = 0, peak = 0;
  const segs = f.frags.map((x): [number, number, number] => {
    const ms = Math.round((x.videoTicks * 1000) / f.video.timescale);
    if (ms < 1 || ms > SEG_MS_MAX) no("a fragment lasts longer than a minute, or no time at all");
    total += ms;
    peak = Math.max(peak, Math.ceil((x.len * 8 * 1000) / ms));
    return [x.off, x.len, ms];
  });
  if (peak > 100_000_000) no("a fragment's bit rate is above 100 Mb/s");
  return { init: f.init!, segs, ms: total, bandwidth: peak };
}

/**
 * Read back a segment table against a file without walking it again: the init range is `ftyp` then `moov`, and
 * each segment is a `moof` whose size plus the `mdat` after it is the segment's length. Eight bytes per box.
 */
export function verifySegments(path: string, t: Segments): void {
  const { fd, size } = openPlain(path);
  try {
    const at = (off: number): [string, number] => { const h = Buffer.alloc(16); const n = readSync(fd, h, 0, 16, off); const [type, , s] = headerAt(h, n, off, size); return [type, s]; };
    const [t0, s0] = at(0);
    if (t0 !== "ftyp" || t.init[0] !== 0) no("the init range does not start with ftyp");
    const [t1, s1] = at(s0);
    if (t1 !== "moov" || s0 + s1 !== t.init[1]) no("the init range is not ftyp and moov");
    for (const [off, len] of t.segs) {
      const [a, sa] = at(off);
      if (a !== "moof") no("a segment does not start with a fragment header");
      const [m, sm] = at(off + sa);
      if (m !== "mdat" || sa + sm !== len) no("a segment is not one fragment header and its media data");
    }
  } finally { closeSync(fd); }
}

// ── ffprobe's answer, checked against the format list (§ 5.1) ───────────────────────────────────────────
export interface Mp4Probe { kind: "mp4"; w: number; h: number; ms: number; fps: number; level: number }
export interface JpegProbe { kind: "jpeg"; w: number; h: number }
const MP4_FORMAT = "mov,mp4,m4a,3gp,3g2,mj2";
const FORMAT_TAGS: Readonly<Record<string, RegExp>> = { major_brand: /^[a-z0-9]{4}$/, minor_version: /^\d{1,10}$/, compatible_brands: /^(?:[a-z0-9]{4}){1,16}$/ };
const STREAM_TAGS: Readonly<Record<"video" | "audio", Readonly<Record<string, RegExp>>>> = {
  video: { language: /^[a-z]{3}$/, handler_name: /^VideoHandler$/, vendor_id: /^\[0\]\[0\]\[0\]\[0\]$/, encoder: /^Lavc(?:\d{1,3}\.\d{1,3}\.\d{1,3})? libx264$/ },
  audio: { language: /^[a-z]{3}$/, handler_name: /^SoundHandler$/, vendor_id: /^\[0\]\[0\]\[0\]\[0\]$/ },
};
type J = Record<string, unknown>;
const isJ = (v: unknown): v is J => typeof v === "object" && v !== null && !Array.isArray(v);
function tags(v: unknown, allowed: Readonly<Record<string, RegExp>>, what: string): void {
  if (v === undefined) return;
  if (!isJ(v)) no(`${what} tags cannot be read`);
  for (const [k, x] of Object.entries(v)) {
    const re = own(allowed, k);
    if (!re) no(`${what} carries a ${JSON.stringify(k.slice(0, 24))} tag`);
    if (typeof x !== "string" || !re.test(x)) no(`${what}'s ${k} tag is not allowed`);
  }
}
const rate = (v: unknown): number => {
  const m = typeof v === "string" ? /^(\d{1,9})\/(\d{1,9})$/.exec(v) : null;
  if (!m || Number(m[2]) === 0) return no("the frame rate cannot be read");
  return Number(m[1]) / Number(m[2]);
};
function anyHomePath(v: unknown): boolean {
  if (typeof v === "string") return v.includes("/Users/") || v.includes("/home/");
  if (Array.isArray(v)) return v.some(anyHomePath);
  if (isJ(v)) return Object.entries(v).some(([k, x]) => k !== "filename" && anyHomePath(x));
  return false;
}

/** ffprobe's JSON for an MP4: the format list, exactly one video and one audio stream, no chapters, tags from a short list. */
export function checkMp4Probe(out: string, limit: { h: number }): Mp4Probe {
  let j: unknown;
  try { j = JSON.parse(out); } catch { return no("the probe's answer is not JSON"); }
  if (!isJ(j) || !isJ(j.format) || !Array.isArray(j.streams) || !Array.isArray(j.chapters)) return no("the probe's answer cannot be read");
  if (anyHomePath(j)) no("a home-folder path is written in the file");
  const f = j.format;
  if (f.format_name !== MP4_FORMAT) no("the container is not MP4");
  tags(f.tags, FORMAT_TAGS, "the container");
  if (j.chapters.length !== 0) no("chapters are not allowed");
  if (j.streams.length !== 2) no("the file must hold exactly one video and one audio stream");
  const v = j.streams.find((s) => isJ(s) && s.codec_type === "video"), a = j.streams.find((s) => isJ(s) && s.codec_type === "audio");
  if (!isJ(v) || !isJ(a)) return no("the file must hold exactly one video and one audio stream");
  if (v.codec_name !== "h264") no("the video is not H.264");
  if (v.profile !== "High") no("the video is not H.264 High profile");
  if (typeof v.level !== "number" || v.level < 1 || v.level > 42) no("the video is above level 4.2");
  if (v.pix_fmt !== "yuv420p") no("the video is not yuv420p");
  const w = v.width, h = v.height;
  if (typeof w !== "number" || typeof h !== "number" || !Number.isInteger(w) || !Number.isInteger(h) || w < 1 || h < 1) return no("the video has no size");
  if (w > W_MAX || h > H_MAX) no(`the video is larger than ${W_MAX}x${H_MAX}`);
  if (h > limit.h) no(`the video is taller than ${limit.h}p`);
  const fps = rate(v.r_frame_rate);
  if (fps <= 0 || fps > 30.01) no("the video is faster than 30 frames a second");
  if (isJ(v.disposition) && v.disposition.attached_pic === 1) no("cover art is not allowed");
  tags(v.tags, STREAM_TAGS.video, "the video");
  if (a.codec_name !== "aac" || a.profile !== "LC") no("the audio is not AAC-LC");
  if (a.sample_rate !== "48000" && a.sample_rate !== "44100") no("the audio is not 44.1 or 48 kHz");
  if (a.channels !== 1 && a.channels !== 2) no("the audio is not mono or stereo");
  if (isJ(a.disposition) && a.disposition.attached_pic === 1) no("cover art is not allowed");
  tags(a.tags, STREAM_TAGS.audio, "the audio");
  const dur = typeof f.duration === "string" && /^\d{1,7}(?:\.\d{1,9})?$/.test(f.duration) ? Number(f.duration) : NaN;
  const ms = Math.round(dur * 1000);
  if (!Number.isFinite(ms) || ms < 1 || ms > MS_MAX) no("the video is longer than an hour, or has no length");
  return { kind: "mp4", w, h, ms, fps: Math.round(fps * 1000) / 1000, level: v.level as number };
}

/** ffprobe's JSON for a JPEG: one JPEG image at most 1920 x 1080. */
export function checkJpegProbe(out: string): JpegProbe {
  let j: unknown;
  try { j = JSON.parse(out); } catch { return no("the probe's answer is not JSON"); }
  if (!isJ(j) || !isJ(j.format) || !Array.isArray(j.streams)) return no("the probe's answer cannot be read");
  if (j.format.format_name !== "mjpeg") no("the image is not a JPEG");
  if (j.streams.length !== 1 || !isJ(j.streams[0])) no("the image must be one picture");
  const s = j.streams[0] as J;
  if (s.codec_name !== "mjpeg") no("the image is not a JPEG");
  const w = s.width, h = s.height;
  if (typeof w !== "number" || typeof h !== "number" || w < 1 || h < 1) return no("the image has no size");
  if (w > W_MAX || h > H_MAX) no(`the image is larger than ${W_MAX}x${H_MAX}`);
  return { kind: "jpeg", w, h };
}

// ── Stream hashes ───────────────────────────────────────────────────────────────────────────────────────
/**
 * ffmpeg's streamhash output with its one software line dropped: the codec configuration hashes, the time
 * bases, the codecs and sizes, and one sha256 per stream. Two files carry the same streams only if every one of
 * these lines is equal (§ 5.1: the remux is sent only when `-f streamhash` of both is equal).
 */
export function parseStreamhash(text: string): string[] {
  if (text.length > 64 * 1024) no("the stream hashes are too long");
  const lines = text.split("\n").filter((l) => l !== "" && !l.startsWith("#software:"));
  const streams = lines.filter((l) => !l.startsWith("#"));
  if (streams.length !== 2 || !/^0,\s+\d+,\s+[0-9a-f]{64}$/.test(streams[0]!) || !/^1,\s+\d+,\s+[0-9a-f]{64}$/.test(streams[1]!)) no("the stream hashes cannot be read");
  for (const l of lines) if (!/^[#0-9a-zA-Z_ ,:/x.\-]{1,200}$/.test(l)) no("the stream hashes cannot be read");
  return lines;
}
export const sameStreams = (a: string[], b: string[]) => a.length === b.length && a.every((l, k) => l === b[k]);

// ── Running an operation ────────────────────────────────────────────────────────────────────────────────
export type OpResult =
  | { op: "probe"; probe: Mp4Probe | JpegProbe }
  | { op: "atoms"; codecs: string; level: number; tops: string[] }
  | { op: "segments"; segments: Segments; ms: number; bandwidth: number; codecs: string }
  | { op: "derive540" | "poster" | "jpeg" | "remux"; out: string; bytes: number }
  | { op: "streamhash"; lines: string[] };
export interface RunOptions { bins?: Bins; /** For a probe: the tallest picture allowed (720 for a draft, 1080 otherwise). */ maxH?: number; timeoutMs?: number }

/** Each operation's time limit; the unit's RuntimeMaxSec (1,800 s) is the outer one. */
const LIMIT_MS: Readonly<Record<Op, number>> = { probe: 60_000, atoms: 60_000, segments: 60_000, derive540: 1_700_000, poster: 120_000, jpeg: 60_000, streamhash: 600_000, remux: 600_000 };

/**
 * Run one operation on one job's input and validate what came out. Throws Refused with the rule that failed.
 * The input's kind comes from its magic bytes, never from ffmpeg's guess.
 */
export function runOp(op: Op, paths: JobPaths, o: RunOptions = {}): OpResult {
  const p = checkPaths(paths);
  const bins = checkBins(o.bins ?? HUB_BINS);
  const { kind, size } = sniffFile(p.input);
  if (!kind) no("the file is neither MP4 nor JPEG");
  if (kind === "jpeg" && size > JPEG_MAX) no("the image is larger than 5 MB");
  if (kind === "mp4" && size > MP4_MAX) no("the video is larger than 2 GB");
  const needMp4 = op !== "jpeg" && op !== "probe";
  if (needMp4 && kind !== "mp4") no(`${op} needs an MP4`);
  if (op === "jpeg" && kind !== "jpeg") no("jpeg needs a JPEG");
  const timeout = o.timeoutMs ?? LIMIT_MS[op];
  const ffmpeg = (args: string[], name: string, max: number) => {
    const r = runArgv(bins.ffmpeg, args, timeout);
    if (r.code !== 0) no(`ffmpeg could not ${op === "jpeg" ? "re-encode the image" : `make the ${op} output`}`);
    const st = lstatSync(join(p.out, name), { throwIfNoEntry: false });
    if (!st || !st.isFile() || st.size < 1 || st.size > max) no(`the ${op} output is missing or out of size`);
    return { out: name, bytes: st.size };
  };
  switch (op) {
    case "probe": {
      if (kind === "jpeg") jpegMarkers(readFileSync(p.input), "input");
      else walkMp4(p.input, "rendition");
      const r = runArgv(bins.ffprobe, argv.probe(kind, p), timeout);
      if (r.code !== 0) no("ffprobe could not read the file");
      return { op, probe: kind === "mp4" ? checkMp4Probe(r.stdout, { h: o.maxH ?? H_MAX }) : checkJpegProbe(r.stdout) };
    }
    case "atoms": { const f = walkMp4(p.input, "rendition"); return { op, codecs: f.codecs, level: f.video.level, tops: [...new Set(f.tops.map((t) => t.type))] }; }
    case "segments": { const f = walkMp4(p.input, "rendition"); const t = segmentTable(f); return { op, segments: { init: t.init, segs: t.segs }, ms: t.ms, bandwidth: t.bandwidth, codecs: f.codecs }; }
    case "derive540": {
      walkMp4(p.input, "rendition");
      const r = ffmpeg(argv.derive540(p), OUT_NAME.derive540, MP4_MAX);
      return { op, ...r };
    }
    case "poster": {
      walkMp4(p.input, "rendition");
      const pr = runArgv(bins.ffprobe, argv.probe("mp4", p), LIMIT_MS.probe);
      if (pr.code !== 0) no("ffprobe could not read the file");
      const { ms } = checkMp4Probe(pr.stdout, { h: H_MAX });
      const r = ffmpeg(argv.poster(p, posterMs(ms)), OUT_NAME.poster, JPEG_MAX);
      jpegMarkers(readFileSync(join(p.out, OUT_NAME.poster)), "output");
      return { op, ...r };
    }
    case "jpeg": {
      jpegMarkers(readFileSync(p.input), "input");
      const r = ffmpeg(argv.jpeg(p), OUT_NAME.jpeg, JPEG_MAX);
      jpegMarkers(readFileSync(join(p.out, OUT_NAME.jpeg)), "output");
      return { op, ...r };
    }
    case "streamhash": {
      // Read on both sides of a remux (§ 5.1): the fragmented rendition and its faststart copy.
      try { walkMp4(p.input, "rendition"); } catch (err) {
        if (!(err instanceof Refused)) throw err;
        try { walkMp4(p.input, "remux"); } catch { throw err; }
      }
      ffmpeg(argv.streamhash(p), OUT_NAME.streamhash, 64 * 1024);
      return { op, lines: parseStreamhash(readFileSync(join(p.out, OUT_NAME.streamhash), "utf8")) };
    }
    case "remux": {
      walkMp4(p.input, "rendition");
      const r = ffmpeg(argv.remux(p), OUT_NAME.remux, MP4_MAX);
      walkMp4(join(p.out, OUT_NAME.remux), "remux");
      return { op, ...r };
    }
  }
}

// ── The unit's dispatcher, and hub-made's reader of what it wrote ───────────────────────────────────────
/** `op` as hub-made wrote it: one operation name and nothing else. */
export function parseOpFile(text: string): Op {
  const t = text.endsWith("\n") ? text.slice(0, -1) : text;
  if (!(OPS as readonly string[]).includes(t)) no("the job's op is not one of the operations");
  return t as Op;
}

/**
 * What the unit runs (ExecStart, a root-owned copy of this file): read `op`, run it on `/in`, write
 * `/out/result.json`. The paths are fixed by the unit's bind mounts; there are no arguments.
 */
export function dispatch(j: { opFile: string; input: string; out: string }, o: RunOptions = {}): { ok: true; result: OpResult } | { ok: false; why: string } {
  let answer: { ok: true; result: OpResult } | { ok: false; why: string };
  try {
    const op = parseOpFile(readFileSync(j.opFile, "utf8").slice(0, 32));
    answer = { ok: true, result: runOp(op, { input: j.input, out: j.out }, o) };
  } catch (err) {
    // A refusal says its rule; anything else (a missing file, a crash) says only that the operation failed.
    answer = { ok: false, why: err instanceof Refused ? err.message : "the operation failed" };
  }
  writeFileSync(join(checkPath(j.out, "the output folder"), RESULT_NAME), JSON.stringify(answer), { flag: "wx", mode: 0o640 });
  return answer;
}

/** `result.json` read back by hub-made: untrusted, so decoded against the shape its op must have. */
export function readResult(op: Op, text: string): { ok: true; result: OpResult } | { ok: false; why: string } {
  const { keys, obj, arr, int, oneOf, text: words } = strict;
  if (text.length > 512 * 1024) no("the result is too long");
  let raw: unknown;
  try { raw = JSON.parse(text); } catch { return no("the result is not JSON"); }
  const o = obj(raw, "result");
  if (o.ok === false) { keys(o, ["ok", "why"]); return { ok: false, why: words(o.why, 200, "why") }; }
  keys(o, ["ok", "result"]);
  if (o.ok !== true) no("the result has no outcome");
  const r = obj(o.result, "result");
  if (r.op !== op) no("the result is for another operation");
  const codecs = (v: unknown) => (typeof v === "string" && /^avc1\.[0-9a-f]{6},mp4a\.40\.2$/.test(v) ? v : no("codecs cannot be read"));
  switch (op) {
    case "probe": {
      keys(r, ["op", "probe"]);
      const p = obj(r.probe, "probe");
      if (p.kind === "jpeg") { keys(p, ["kind", "w", "h"]); return { ok: true, result: { op, probe: { kind: "jpeg", w: int(p.w, 1, W_MAX, "w"), h: int(p.h, 1, H_MAX, "h") } } }; }
      keys(p, ["kind", "w", "h", "ms", "fps", "level"]);
      if (p.kind !== "mp4") no("the probe's kind is unknown");
      const fps = typeof p.fps === "number" && p.fps > 0 && p.fps <= 30.01 ? p.fps : no("fps is out of range");
      return { ok: true, result: { op, probe: { kind: "mp4", w: int(p.w, 1, W_MAX, "w"), h: int(p.h, 1, H_MAX, "h"), ms: int(p.ms, 1, MS_MAX, "ms"), fps, level: int(p.level, 1, 42, "level") } } };
    }
    case "atoms":
      keys(r, ["op", "codecs", "level", "tops"]);
      return { ok: true, result: { op, codecs: codecs(r.codecs), level: int(r.level, 1, 42, "level"), tops: arr(r.tops, "tops", 6, 1).map((t) => oneOf(t, TOPS.rendition, "tops")) } };
    case "segments": {
      keys(r, ["op", "segments", "ms", "bandwidth", "codecs"]);
      const s = obj(r.segments, "segments");
      keys(s, ["init", "segs"]);
      const init = arr(s.init, "init", 2, 2).map((x) => int(x, 0, MP4_MAX, "init")) as [number, number];
      const segs = arr(s.segs, "segs", 3600, 1).map((t) => { const x = arr(t, "seg", 3, 3); return [int(x[0], 0, MP4_MAX, "offset"), int(x[1], 1, MP4_MAX, "length"), int(x[2], 1, SEG_MS_MAX, "ms")] as [number, number, number]; });
      return { ok: true, result: { op, segments: { init, segs }, ms: int(r.ms, 1, MS_MAX + 3600 * 1000, "ms"), bandwidth: int(r.bandwidth, 1, 100_000_000, "bandwidth"), codecs: codecs(r.codecs) } };
    }
    case "derive540": case "poster": case "jpeg": case "remux": {
      keys(r, ["op", "out", "bytes"]);
      if (r.out !== OUT_NAME[op]) no("the result names another output");
      return { ok: true, result: { op, out: OUT_NAME[op], bytes: int(r.bytes, 1, op === "poster" || op === "jpeg" ? JPEG_MAX : MP4_MAX, "bytes") } };
    }
    case "streamhash":
      keys(r, ["op", "lines"]);
      return { ok: true, result: { op, lines: parseStreamhash(arr(r.lines, "lines", 64, 2).map((l) => (typeof l === "string" ? l : no("a line is not text"))).join("\n")) } };
  }
}

/** The modes of a job folder's parts (§ 7.1, two users): hub-probe reaches `in`, `op` and `out` only through its bind mounts and group hub-media. */
export const JOB_MODES = { dir: 0o700, file: 0o640, out: SETGID_DIR | 0o770 } as const;

/**
 * hub-made's half of starting a job (§ 7.1): `work/<job>/` with the input hard-linked as `in`, the operation in
 * `op`, and an empty `out/`. Nothing here is overwritten: each piece is created exclusively. Every mode and the
 * media group `gid` are set explicitly, never left to the umask (H1): the job folder is hub-made's alone (0700);
 * `in` must already be a hub-made file in group `gid`, 0640, with one link (a partial file or an adopted
 * output), so hub-probe reads it through the group and the link needs no rights over a foreign inode; `op` is
 * 0640 in group `gid`; `out/` is group `gid`, 2770 on Linux (0770 on macOS, which always gives a new file its
 * folder's group), so hub-probe writes there and its files take the media group.
 */
export function prepareJob(workRoot: string, input: string, op: Op, random: (n: number) => Uint8Array = (n) => randomBytes(n), gid: number = myGid()): { job: string; dir: string; paths: JobPaths; opFile: string } {
  if (!(OPS as readonly string[]).includes(op)) no("not an operation");
  const job = Buffer.from(random(8)).toString("hex");
  if (!JOB_RE.test(job)) no("a job id must be 16 hex characters");
  const dir = join(workRoot, job);
  mkdirSync(dir, { mode: 0o700 }); // throws if the id was used: a job folder is never reused
  try {
    chmodSync(dir, JOB_MODES.dir);
    const fault = fileFault(lstatSync(input), { uid: myUid(), gid, mode: JOB_MODES.file });
    if (fault) no(`the input ${fault}`);
    linkSync(input, join(dir, "in"));
    const fd = openSync(join(dir, "op"), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    try {
      if (gid >= 0 && fstatSync(fd).gid !== gid) fchownSync(fd, myUid(), gid);
      fchmodSync(fd, JOB_MODES.file);
      writeSync(fd, op);
    } finally { closeSync(fd); }
    const out = join(dir, "out");
    mkdirSync(out, { mode: 0o700 });
    if (gid >= 0 && lstatSync(out).gid !== gid) chownSync(out, myUid(), gid);
    chmodSync(out, JOB_MODES.out);
    const st = lstatSync(out);
    if ((st.mode & 0o7777) !== JOB_MODES.out || (gid >= 0 && st.gid !== gid)) no("the out folder could not be given the media group; hub-made must be in it");
    return { job, dir, paths: { input: join(dir, "in"), out }, opFile: join(dir, "op") };
  } catch (err) { rmSync(dir, { recursive: true, force: true }); throw err; }
}

/** The files an operation left in `out/`: exactly its one output (if it has one) and `result.json`, each a plain file. */
export function checkOutFolder(out: string, op: Op): void {
  const want = new Set<string>([RESULT_NAME, ...(op in OUT_NAME ? [OUT_NAME[op as keyof typeof OUT_NAME]] : [])]);
  for (const name of readdirSync(out)) {
    if (!want.has(name)) no("the operation left a file it should not have");
    const st = lstatSync(join(out, name));
    if (!st.isFile() || st.nlink !== 1) no("an output is not a plain file");
    if ((st.mode & 0o002) !== 0) no("an output is writable by anyone");
  }
  if (!existsSync(join(out, RESULT_NAME))) no("the operation left no result");
}

export const isOp = (v: unknown): v is Op => typeof v === "string" && (OPS as readonly string[]).includes(v);
export { SHA_RE };

if (import.meta.main) {
  // Inside hub-probe@<job>.service: /op, /in and /out are the job's files, bound by the unit.
  const r = dispatch({ opFile: "/op", input: "/in", out: "/out" });
  process.exit(r.ok ? 0 : 2);
}
