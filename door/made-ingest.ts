/**
 * made-ingest.ts: the listener's request handling and ingest (MEDIA-DESIGN § 6.3, § 7.2, § 7.3, § 9 M5, M9,
 * M16, M21, M22; build step 1.3).
 *
 * Everything here works over bytes and paths. `Listener.handle` takes one request already read off the wire
 * (method, raw target, headers, body, and the caller's tailnet StableID from `tailscale whois`) and answers it;
 * the port, the unit and the whois call are integration (a private integration note § E).
 *
 * The listener trusts one caller: the Mac, by its pinned StableID (F7). A display name, or a `node` in a query
 * or a body, is never read as identity. Its paths follow one grammar: a bundle id that is the caller's open
 * lease, and a file name from a short list; any `%`, `..`, backslash, control character or doubled slash is
 * refused before anything is matched. Files open with O_CREAT|O_EXCL|O_NOFOLLOW in a folder only hub-made
 * writes, are appended to only at their current size, and never past the bundle's reservation (507) or 8 MiB a
 * chunk (413). A part exists only from a bundle whose every file matches its manifest (M9).
 *
 * Ingest (§ 7.3) checks a bundle in order: the manifest against the disk (names, sizes, whole-file sha256),
 * magic bytes, `atoms`, `probe`, `jpeg`, then `segments`, and for a final `derive540` and `poster`, whose
 * outputs go through the same steps. Every ffmpeg and ffprobe call is a `hub-probe` operation (made-probe.ts),
 * reached through a `Prober`: in production a `hub-probe@<job>` unit, in tests and on a Mac the same
 * operations run in-process on the same job-folder layout. Objects move into `objects/` only at the end, named
 * by the hash hub-made computed; a failure names the file and keeps nothing of the bundle.
 */
import { createHash } from "node:crypto";
import { chmodSync, chownSync, closeSync, constants, fchmodSync, fchownSync, fstatSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, realpathSync, rmSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";
import { BUNDLE_RE, CHUNK_MAX, LEASE_RE, type BeatBody, type Job, type Lost, type Make, type RenderQueue } from "./made-queue";
import { CAP, cleanText, isSha, type MadeRecord, Refused, strict, walkStrings, type Index, type NewEvent, type Part, type Sha, type Ulid } from "./made-record";
import { checkOutFolder, dispatch, H_MAX, JPEG_MAX, jpegMarkers, MP4_MAX, OUT_NAME, prepareJob, readResult, RESULT_NAME, sniffFile, verifySegments, type Bins, type Op, type OpResult } from "./made-probe";
import { checkRoot, fileFault, myGid, myUid } from "./made-strict";

const { keys, obj, arr, int, sha } = strict;
/** Refuse with the rule that failed (the record's Refused, so every made file refuses the same way). */
function no(why: string): never { throw new Refused(why); }

// ── Layout (§ 7.2) ──────────────────────────────────────────────────────────────────────────────────────
export interface Layout { root: string; upload: string; objects: string; work: string; records: string; jobs: string }
export const layout = (root: string): Layout => ({ root, upload: join(root, "upload"), objects: join(root, "objects"), work: join(root, "work"), records: join(root, "records"), jobs: join(root, "jobs") });

/** `objects/sha256/<aa>/<sha256>`, built from a hash alone. */
export function objectPath(objects: string, s: Sha): string {
  if (!isSha(s)) no("not a sha256");
  return join(objects, "sha256", s.slice(0, 2), s);
}
/** Partial and object files: hub-made's, group-readable by the media group (hub-probe reads its input through it). */
export const MEDIA_FILE_MODE = 0o640;
/** Folders under objects/: the door and hub-post (group hub-media) pass through them to read objects. */
export const OBJECT_DIR_MODE = 0o750;
/** A bundle's partial folder: hub-made alone. Its files are group-readable, so this folder is the wall. */
export const PARTIAL_DIR_MODE = 0o700;

/**
 * A folder this code makes and only hub-made writes: a real directory, not a link, owned by hub-made, with
 * exactly `mode` and (when `gid` is not -1) group `gid`. A folder it creates gets its group and mode set
 * explicitly, so neither the umask nor the parent decides them (H1); one that exists is checked, never changed.
 */
export function ownDir(path: string, mode: number, gid: number): void {
  let made = false;
  try { mkdirSync(path, { mode: 0o700 }); made = true; } catch (err) { if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err; }
  const look = () => {
    const st = lstatSync(path);
    if (st.isSymbolicLink() || !st.isDirectory()) no("a folder is not a plain folder");
    if (myUid() >= 0 && st.uid !== myUid()) no("a folder belongs to someone else");
    return st;
  };
  const st0 = look();
  if (made) {
    // chown to a group needs hub-made to be in it (SupplementaryGroups=hub-media); a failure is the hub's, not the bundle's.
    if (gid >= 0 && st0.gid !== gid) chownSync(path, myUid(), gid);
    chmodSync(path, mode);
  }
  const st = look();
  if ((st.mode & 0o777 & ~mode) !== 0) no("a folder is open to others");
  if ((st.mode & 0o7777) !== mode) no("a folder does not have its mode");
  if (gid >= 0 && st.gid !== gid) no("a folder is not in the media group");
}
/**
 * Move a checked file into `objects/` by its computed hash (§ 6.3: never by a manifest name). The object is
 * hard-linked into place, so an existing object is never overwritten; an object already there (another piece's,
 * F16) is kept, and the new copy is dropped.
 */
export function putObject(objects: string, s: Sha, src: string, gid: number = myGid()): "new" | "existed" {
  checkRoot(objects, "the objects folder");
  const shard = join(objects, "sha256", s.slice(0, 2));
  ownDir(join(objects, "sha256"), OBJECT_DIR_MODE, gid);
  ownDir(shard, OBJECT_DIR_MODE, gid);
  const dst = objectPath(objects, s);
  // Only a file hub-made made, already in its final mode and group, is kept: nothing here chmods or links an
  // inode another user owns (with fs.protected_hardlinks the kernel would refuse the link anyway; H1).
  const mine = lstatSync(src);
  const fault = fileFault(mine, { uid: myUid(), gid, mode: MEDIA_FILE_MODE });
  if (fault) no(`the file to keep ${fault}`);
  const have = lstatSync(dst, { throwIfNoEntry: false });
  if (have) {
    if (!have.isFile() || have.size !== mine.size) no("an object of that hash is not the same file");
    unlinkSync(src);
    return "existed";
  }
  linkSync(src, dst);
  unlinkSync(src);
  return "new";
}

/**
 * Copy an output another user made (hub-probe's, in `work/<job>/out/`) into a new file hub-made owns: created
 * exclusively, never through a link, group `gid`, mode 0640. The copy is what ingest checks and keeps; the
 * foreign inode is only read (H1).
 */
export function adoptFile(src: string, dst: string, gid: number, max: number): number {
  let i = -1, o = -1;
  try {
    try { i = openSync(src, constants.O_RDONLY | constants.O_NOFOLLOW); } catch { return no("an output cannot be opened as a plain file"); }
    const st = fstatSync(i);
    if (!st.isFile() || st.nlink !== 1) no("an output is not a plain file");
    if (st.size < 1 || st.size > max) no("an output is missing or out of size");
    o = openSync(dst, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
    if (gid >= 0 && fstatSync(o).gid !== gid) fchownSync(o, myUid(), gid);
    fchmodSync(o, MEDIA_FILE_MODE);
    const buf = Buffer.alloc(1 << 20);
    let pos = 0;
    for (;;) {
      const n = readSync(i, buf, 0, buf.length, pos);
      if (n <= 0) break;
      let w = 0;
      while (w < n) w += writeSync(o, buf, w, n - w, pos + w);
      pos += n;
      if (pos > max) no("an output is out of size");
    }
    if (pos !== st.size) no("an output changed while it was read");
    fsyncSync(o);
    return pos;
  } finally {
    if (i >= 0) closeSync(i);
    if (o >= 0) closeSync(o);
  }
}

/** A file's sha256 and length, read in pieces from a descriptor that refused a link. */
export function sha256File(path: string): { sha256: Sha; bytes: number } {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW); } catch { return no("the file cannot be opened as a plain file"); }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) no("the file is not a plain file");
    const h = createHash("sha256"), buf = Buffer.alloc(1 << 20);
    let pos = 0;
    for (;;) { const n = readSync(fd, buf, 0, buf.length, pos); if (n <= 0) break; h.update(buf.subarray(0, n)); pos += n; }
    return { sha256: h.digest("hex"), bytes: pos };
  } finally { closeSync(fd); }
}

// ── Bundles and manifests (§ 6.3, § 7.5) ────────────────────────────────────────────────────────────────
/** The file names a bundle may hold (§ 6.3). `manifest.json` is only ever the POST body, sent last. */
export const FILE_RE = /^(?:full\.mp4|poster\.jpg|frame-[0-9]{2}\.jpg|thumb-[1-3]\.jpg|manifest\.json)$/;
export const MANIFEST_MAX = 64 * 1024;
/** The listener's body cap (§ 6.3): one chunk and room for its headers' worth of JSON. */
export const LISTENER_BODY_MAX = CHUNK_MAX + 64 * 1024;
export interface ManifestFile { name: string; bytes: number; sha256: Sha }
export interface Manifest { bundle: string; files: ManifestFile[] }

export function parseManifest(raw: unknown, bundle: string): Manifest {
  const o = obj(raw, "manifest");
  walkStrings(o);
  keys(o, ["bundle", "files"]);
  if (o.bundle !== bundle) no("the manifest names another bundle");
  const files = arr(o.files, "files", 64, 1).map((x, k) => {
    const f = obj(x, `files[${k}]`);
    keys(f, ["name", "bytes", "sha256"]);
    const name = typeof f.name === "string" && FILE_RE.test(f.name) && f.name !== "manifest.json" ? f.name : no(`files[${k}].name is not a bundle file`);
    return { name, bytes: int(f.bytes, 1, name.endsWith(".mp4") ? MP4_MAX : JPEG_MAX, `files[${k}].bytes`), sha256: sha(f.sha256, `files[${k}].sha256`) };
  });
  if (new Set(files.map((f) => f.name)).size !== files.length) no("the manifest lists a file twice");
  return { bundle, files };
}

/**
 * The files each job makes, exactly: frames are `frame-01` up to `frame-NN` with no gap; a draft is its one
 * rendition and its poster; a final is its master and one to three thumbnails. A final's 540p rendition and
 * poster are the hub's to make from the master (F9), so a bundle that carries either is refused (M22).
 */
export function expectFiles(make: Make, names: readonly string[]): void {
  const set = new Set(names);
  if (set.size !== names.length) no("a file is listed twice");
  if (make === "frames") {
    if (names.length < 1 || names.length > CAP.frames) no(`a frames bundle holds 1 to ${CAP.frames} frames`);
    for (let k = 1; k <= names.length; k++) if (!set.has(`frame-${String(k).padStart(2, "0")}.jpg`)) no("frames are numbered 01, 02, … with no gap, and nothing else");
    return;
  }
  if (!set.has("full.mp4")) no("the bundle has no rendition");
  if (make === "draft") { if (names.length !== 2 || !set.has("poster.jpg")) no("a draft bundle is its rendition and its poster, and nothing else"); return; }
  if (set.has("poster.jpg")) no("a final's poster is made on the hub from the master; the bundle must not carry one");
  const thumbs = names.filter((n) => n.startsWith("thumb-")).length;
  if (thumbs < 1 || names.length !== 1 + thumbs) no("a final bundle is its master and one to three thumbnails, and nothing else; its 540p rendition is made on the hub");
  for (let k = 1; k <= thumbs; k++) if (!set.has(`thumb-${k}.jpg`)) no("thumbnails are numbered 1, 2, 3 with no gap");
}

/**
 * The partial uploads: `upload/<bundle>.partial/<file>`, one folder per bundle, 0700, never served. Every open
 * refuses a link; a new file is created exclusively; a chunk is appended only where the file now ends.
 */
export class UploadStore {
  /** The media group every partial file is given (hub-media on the hub; this process's group by default). */
  readonly gid: number;
  constructor(readonly root: string, o: { gid?: number } = {}) { this.gid = o.gid ?? myGid(); }
  private want() { return { uid: myUid(), gid: this.gid, mode: MEDIA_FILE_MODE }; }
  partial(bundle: string): string {
    if (typeof bundle !== "string" || !BUNDLE_RE.test(bundle)) no("not a bundle id");
    return join(this.root, `${bundle}.partial`);
  }
  private file(bundle: string, name: string): string {
    if (!FILE_RE.test(name) || name === "manifest.json") no("not a bundle file");
    return join(this.partial(bundle), name);
  }
  /** The partial folder, checked; created only when asked. */
  private dir(bundle: string, create: boolean): string | null {
    const d = this.partial(bundle);
    // The upload root itself: never a link, never someone else's, never writable by others (M4).
    checkRoot(this.root, "the upload folder");
    const st = lstatSync(d, { throwIfNoEntry: false });
    if (!st && !create) return null;
    ownDir(d, PARTIAL_DIR_MODE, -1);
    return d;
  }
  /** How many bytes of a file have arrived (HEAD, to resume). */
  size(bundle: string, name: string): number {
    const path = this.file(bundle, name);
    if (!this.dir(bundle, false)) return 0;
    const st = lstatSync(path, { throwIfNoEntry: false });
    if (!st) return 0;
    const fault = fileFault(st, this.want());
    if (fault) no(`a partial file ${fault}`);
    return st.size;
  }
  /** Every file of a bundle on disk, each a plain file with one link and a name from the list. */
  list(bundle: string): Array<{ name: string; bytes: number }> {
    const d = this.dir(bundle, false);
    if (!d) return [];
    return readdirSync(d).sort().map((name) => {
      if (!FILE_RE.test(name) || name === "manifest.json") no("the bundle holds a file that is not on the list");
      const st = lstatSync(join(d, name));
      if (!st.isFile() || st.nlink !== 1) no("the bundle holds something that is not a plain file");
      const fault = fileFault(st, this.want());
      if (fault) no(`a partial file ${fault}`);
      return { name, bytes: st.size };
    });
  }
  bundleBytes(bundle: string): number { return this.list(bundle).reduce((a, f) => a + f.bytes, 0); }
  path(bundle: string, name: string): string { return this.file(bundle, name); }

  append(bundle: string, name: string, offset: number, chunk: Uint8Array): { ok: true; size: number } | { ok: false; status: 400 | 409; why: string; size?: number } {
    const path = this.file(bundle, name);
    try { this.dir(bundle, true); } catch (err) { if (err instanceof Refused) return { ok: false, status: 409, why: err.message }; throw err; }
    let fd = -1;
    try {
      if (offset === 0) {
        try {
          // Created 0600, then given the media group and 0640 on its own descriptor: whatever the umask, hub-probe
          // (group hub-media) can read it once it is linked as a job's input, and no one else ever could (H1).
          fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
          if (this.gid >= 0 && fstatSync(fd).gid !== this.gid) fchownSync(fd, myUid(), this.gid);
          fchmodSync(fd, MEDIA_FILE_MODE);
        } catch (err) { if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err; }
      }
      if (fd < 0) {
        try { fd = openSync(path, constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW); }
        catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (code === "ELOOP" || code === "EMLINK") return { ok: false, status: 409, why: "the partial file is a link" };
          if (code === "ENOENT") return { ok: false, status: 409, why: "the file has not started; send offset 0", size: 0 };
          throw err;
        }
      }
      const st = fstatSync(fd);
      if (!st.isFile() || st.nlink !== 1) return { ok: false, status: 409, why: "the partial file is not a plain file" };
      const fault = fileFault(st, this.want());
      if (fault) return { ok: false, status: 409, why: `the partial file ${fault}` };
      if (st.size !== offset) return { ok: false, status: 409, why: "the offset is not where the file ends", size: st.size };
      let done = 0;
      while (done < chunk.length) done += writeSync(fd, chunk, done, chunk.length - done, offset + done);
      fsyncSync(fd);
      return { ok: true, size: offset + chunk.length };
    } finally { if (fd >= 0) closeSync(fd); }
  }
  /** Delete a bundle's partial folder; nothing is followed, and nothing outside the upload folder is touched. */
  remove(bundle: string): void {
    const d = this.partial(bundle);
    checkRoot(this.root, "the upload folder");
    const st = lstatSync(d, { throwIfNoEntry: false });
    if (!st) return;
    if (st.isSymbolicLink() || !st.isDirectory()) { unlinkSync(d); return; } // a link where a folder should be: the link goes, never its target
    if (realpathSync(d) !== join(realpathSync(this.root), `${bundle}.partial`)) no("a partial folder is outside the upload folder");
    rmSync(d, { recursive: true, force: true });
  }
}

// ── Probing ─────────────────────────────────────────────────────────────────────────────────────────────
/** One finished hub-probe job: its checked result, its one output file (if it makes one), and its clean-up. */
export interface ProbeRun { result: OpResult; out: string | null; done(): void }
/**
 * Runs one hub-probe operation on one input file. Production: a `hub-probe@<job>` unit (INTEGRATION-TODO § F).
 * When `run` returns, the job's link to the input (`work/<job>/in`) is already gone, so the input is again a
 * file with one link; the output stays in `work/<job>/out/` until `done()`.
 */
export interface Prober { run(op: Op, input: string): Promise<ProbeRun> }

/**
 * The same operations, run in this process on the same job-folder layout (`work/<job>/{in,op,out/}`): what the
 * tests use, and a Mac with no systemd. The result still goes through `result.json` and `readResult`, and the
 * out folder through `checkOutFolder`, exactly as hub-made reads a unit's output.
 */
export function localProber(work: string, bins: Bins, random?: (n: number) => Uint8Array, o: { gid?: number } = {}): Prober {
  const gid = o.gid ?? myGid();
  return {
    async run(op, input) {
      mkdirSync(work, { recursive: true, mode: 0o700 });
      checkRoot(work, "the work folder");
      const job = prepareJob(work, input, op, random, gid);
      try {
        dispatch({ opFile: job.opFile, input: job.paths.input, out: job.paths.out }, { bins });
        return finishJob(job, op, gid);
      } catch (err) { rmSync(job.dir, { recursive: true, force: true }); throw err; }
    },
  };
}

/**
 * hub-made's half after a hub-probe job ran, the same for every prober (the systemd one included,
 * INTEGRATION-TODO § F): the input link goes, the out folder and `result.json` are read as untrusted, and the
 * one output is copied into a hub-made file (`work/<job>/kept-<name>`, 0640, the media group), which is what
 * ingest checks and keeps. Throws Refused with the rule that failed; the caller removes the job folder then.
 */
export function finishJob(job: { dir: string; paths: { input: string; out: string } }, op: Op, gid: number): ProbeRun {
  rmSync(job.paths.input, { force: true });
  const done = () => rmSync(job.dir, { recursive: true, force: true });
  checkOutFolder(job.paths.out, op);
  const r = readResult(op, readFileSync(join(job.paths.out, RESULT_NAME), "utf8"));
  if (!r.ok) no(r.why);
  const name = op !== "streamhash" && Object.hasOwn(OUT_NAME, op) ? OUT_NAME[op as keyof typeof OUT_NAME] : null;
  if (!name) return { result: r.result, out: null, done };
  const res = r.result as { bytes?: number };
  const kept = join(job.dir, `kept-${name}`);
  const bytes = adoptFile(join(job.paths.out, name), kept, gid, name.endsWith(".jpg") ? JPEG_MAX : MP4_MAX);
  if (bytes !== res.bytes) no("an output is not the size its result says");
  return { result: r.result, out: kept, done };
}

// ── Ingest (§ 7.3) ──────────────────────────────────────────────────────────────────────────────────────
export interface IngestResult { make: Make; parts: Part[]; objects: Array<{ sha256: Sha; kept: "new" | "existed" }> }
/** A machine check (1.7) or the lint (1.8) said no: the bytes are sound, the cut is not. `detail` is code words only. */
export interface CheckVerdict { code: "check_failed" | "lint_refused"; detail: string }
export type IngestOutcome = { ok: true; result: IngestResult } | { ok: false; file: string | null; why: string; check?: CheckVerdict };
export interface IngestInput {
  store: UploadStore;
  objects: string;
  bundle: string;
  make: Make;
  manifest: Manifest;
  prober: Prober;
  /** Steps 1.7 and 1.8 (machine checks, the lint), wired by hub-made (INTEGRATION-TODO § E): null passes. */
  checks?: (r: { make: Make; parts: Part[]; files: Record<string, string> }) => Promise<CheckVerdict | null>;
}
const DRAFT_H = 720, LOW_H = 540;

export async function ingestBundle(i: IngestInput): Promise<IngestOutcome> {
  const runs: ProbeRun[] = [];
  const staged: Array<{ sha256: Sha; path: string }> = [];
  let file: string | null = null;
  const op = async (o: Op, input: string) => { const r = await i.prober.run(o, input); runs.push(r); return r; };

  /** An MP4 through atoms, probe and segments; its segment table read back against the file by hub-made itself. */
  const mp4 = async (path: string, maxH: number): Promise<Part> => {
    const { kind } = sniffFile(path);
    if (kind !== "mp4") no("the file is not an MP4 (its magic bytes)");
    const atoms = (await op("atoms", path)).result;
    const probe = (await op("probe", path)).result;
    const seg = (await op("segments", path)).result;
    if (atoms.op !== "atoms" || probe.op !== "probe" || probe.probe.kind !== "mp4" || seg.op !== "segments") return no("a probe answered for the wrong operation");
    const p = probe.probe;
    if (p.h > maxH) no(`the video is taller than ${maxH}p`);
    if (seg.codecs !== atoms.codecs) no("the codecs changed between two reads");
    if (Math.abs(seg.ms - p.ms) > 2000) no("the fragments do not add up to the video's length");
    verifySegments(path, seg.segments);
    const h = sha256File(path);
    return { sha256: h.sha256, kind: "rendition", mime: "video/mp4", bytes: h.bytes, w: p.w, h: p.h, ms: p.ms, codecs: seg.codecs, bandwidth: seg.bandwidth, segments: seg.segments };
  };
  /** A JPEG through probe and jpeg; the re-encoded file is the object, its markers read back by hub-made. */
  const jpeg = async (path: string, kind: "frame" | "poster" | "thumb", n?: number): Promise<Part> => {
    const { kind: k, size } = sniffFile(path);
    if (k !== "jpeg") no("the file is not a JPEG (its magic bytes)");
    if (size > JPEG_MAX) no("the image is larger than 5 MB");
    const probe = (await op("probe", path)).result;
    if (probe.op !== "probe" || probe.probe.kind !== "jpeg") return no("a probe answered for the wrong operation");
    const re = await op("jpeg", path);
    if (!re.out) no("the re-encoded image is missing");
    const { kind: k2, size: s2 } = sniffFile(re.out!);
    if (k2 !== "jpeg" || s2 > JPEG_MAX) no("the re-encoded image is not a JPEG of at most 5 MB");
    const m = jpegMarkers(readFileSync(re.out!), "output");
    if (m.w !== probe.probe.w || m.h !== probe.probe.h || m.w > 1920 || m.h > 1080) no("the re-encoded image changed size");
    const h = sha256File(re.out!);
    staged.push({ sha256: h.sha256, path: re.out! });
    return { sha256: h.sha256, kind, mime: "image/jpeg", bytes: h.bytes, w: m.w, h: m.h, ...(n !== undefined ? { i: n } : {}) };
  };

  try {
    // 1. The manifest is checked against the disk: the right set of files, each one's size and whole-file hash.
    expectFiles(i.make, i.manifest.files.map((f) => f.name));
    const disk = i.store.list(i.bundle);
    for (const d of disk) if (!i.manifest.files.some((f) => f.name === d.name)) { file = d.name; no("the bundle holds a file the manifest does not list"); }
    const paths: Record<string, string> = {};
    for (const f of i.manifest.files) {
      file = f.name;
      if (!disk.some((d) => d.name === f.name)) no("a file in the manifest never arrived");
      const path = i.store.path(i.bundle, f.name);
      const h = sha256File(path);
      if (h.bytes !== f.bytes) no("the file's size is not the manifest's");
      if (h.sha256 !== f.sha256) no("the file's sha256 is not the manifest's");
      // 2. Magic bytes, before any program reads it.
      if (sniffFile(path).kind !== (f.name.endsWith(".mp4") ? "mp4" : "jpeg")) no(f.name.endsWith(".mp4") ? "the file is not an MP4 (its magic bytes)" : "the file is not a JPEG (its magic bytes)");
      paths[f.name] = path;
    }
    if (new Set(i.manifest.files.map((f) => f.sha256)).size !== i.manifest.files.length) { file = null; no("two files of the bundle are the same bytes"); }

    // 3 to 6, per file.
    const parts: Part[] = [];
    if (i.make === "frames") {
      for (const name of Object.keys(paths).sort()) { file = name; parts.push(await jpeg(paths[name]!, "frame", Number(name.slice(6, 8)))); }
    } else {
      file = "full.mp4";
      const full = await mp4(paths["full.mp4"]!, i.make === "draft" ? DRAFT_H : H_MAX);
      staged.unshift({ sha256: full.sha256, path: paths["full.mp4"]! });
      parts.push(full);
      if (i.make === "draft") { file = "poster.jpg"; parts.push(await jpeg(paths["poster.jpg"]!, "poster")); }
      else {
        // The 540p rendition and the poster are made here, from the master (F9), and checked like the Mac's files.
        file = "full.mp4";
        if (full.h! <= LOW_H) no("a final's master must be taller than 540p");
        const derived = await op("derive540", paths["full.mp4"]!);
        if (!derived.out) no("the 540p rendition is missing");
        const low = await mp4(derived.out!, LOW_H);
        if (low.h !== LOW_H) no("the derived rendition is not 540p");
        if (Math.abs(low.ms! - full.ms!) > 2000) no("the derived rendition is not as long as the master");
        staged.splice(1, 0, { sha256: low.sha256, path: derived.out! });
        parts.push(low);
        const poster = await op("poster", paths["full.mp4"]!);
        if (!poster.out) no("the poster is missing");
        parts.push(await jpeg(poster.out!, "poster"));
        for (const name of Object.keys(paths).filter((n) => n.startsWith("thumb-")).sort()) { file = name; parts.push(await jpeg(paths[name]!, "thumb", Number(name.slice(6, 7)))); }
      }
    }
    if (new Set(parts.map((p) => p.sha256)).size !== parts.length) { file = null; no("two parts of the version are the same bytes"); }

    // 7. Machine checks and the lint (steps 1.7, 1.8).
    if (i.checks) {
      file = null;
      const v = await i.checks({ make: i.make, parts, files: paths });
      if (v !== null) {
        if (!strict.isObj(v) || (v.code !== "check_failed" && v.code !== "lint_refused") || typeof v.detail !== "string") no("the checks answered in a shape this code does not read");
        i.store.remove(i.bundle);
        return { ok: false, file: null, why: `${v.code}: ${v.detail}`, check: { code: v.code, detail: v.detail } };
      }
    }

    // 8. Objects move into place, named by the hash computed here; a failure here takes back what it put.
    file = null;
    const kept: IngestResult["objects"] = [];
    try {
      for (const s of staged) kept.push({ sha256: s.sha256, kept: putObject(i.objects, s.sha256, s.path, i.store.gid) });
    } catch (err) {
      for (const k of kept) if (k.kept === "new") rmSync(objectPath(i.objects, k.sha256), { force: true });
      throw err;
    }
    i.store.remove(i.bundle);
    return { ok: true, result: { make: i.make, parts, objects: kept } };
  } catch (err) {
    if (!(err instanceof Refused)) throw err;
    i.store.remove(i.bundle);
    return { ok: false, file, why: err.message };
  } finally {
    for (const r of runs) r.done();
  }
}

/**
 * The record's `version` event for an ingested bundle. A frame's label and moment come from the job's own
 * spec (Sentinel's words, cleaned), never from the Mac's files; a final names the cue text burned into it.
 */
export function versionEventFor(ix: Index, piece: Ulid, r: IngestResult, extra: { frames?: ReadonlyArray<{ label: string; at_ms: number }>; cues?: Sha } = {}): NewEvent {
  const p = ix.pieces[piece] ?? no("no such piece");
  const v = p.versions.filter((x) => x.role === r.make).reduce((m, x) => Math.max(m, x.v), 0) + 1;
  const media = r.parts.map((part) => {
    if (part.kind !== "frame") return part;
    const f = extra.frames?.[part.i! - 1] ?? no("a frame has no label from its spec");
    const label = cleanText(f.label).text;
    if (!label || Array.from(label).length > CAP.label) no("a frame's label is empty or too long");
    return { ...part, label, at_ms: f.at_ms };
  });
  let captions: Sha | undefined = extra.cues;
  if (!captions && r.make !== "frames") for (const x of p.versions) if (x.role === "captions" && x.text) captions = x.text.sha256;
  if (r.make === "final" && !captions) no("a final names the cue text burned into it, and the piece has none");
  return { ev: "version", piece, role: r.make, v, media, ...(captions && r.make !== "frames" ? { cues: captions } : {}) };
}

// ── The listener (§ 6.3) ────────────────────────────────────────────────────────────────────────────────
export type Route =
  | { r: "next" }
  | { r: "input"; sha256: Sha }
  | { r: "beat"; lease: string }
  | { r: "reserve"; lease: string }
  | { r: "put"; bundle: string; file: string; offset: number }
  | { r: "head"; bundle: string; file: string }
  | { r: "manifest"; bundle: string };
const SEG = { sha: "[0-9a-f]{64}", lease: "[0-9a-f]{32}", bundle: "[0-7][0-9A-HJKMNP-TV-Z]{25}-[0-9a-f]{12}", file: "[a-z0-9.-]{1,16}" };
const ROUTES: ReadonlyArray<[RegExp, string, (m: RegExpExecArray) => Route]> = [
  [/^\/render\/next$/, "GET", () => ({ r: "next" })],
  [new RegExp(`^/render/input/(${SEG.sha})$`), "GET", (m) => ({ r: "input", sha256: m[1]! })],
  [new RegExp(`^/render/(${SEG.lease})/beat$`), "POST", (m) => ({ r: "beat", lease: m[1]! })],
  [new RegExp(`^/render/(${SEG.lease})/reserve$`), "POST", (m) => ({ r: "reserve", lease: m[1]! })],
  [new RegExp(`^/upload/(${SEG.bundle})/manifest$`), "POST", (m) => ({ r: "manifest", bundle: m[1]! })],
  [new RegExp(`^/upload/(${SEG.bundle})/(${SEG.file})$`), "PUT HEAD", (m) => ({ r: "put", bundle: m[1]!, file: m[2]!, offset: -1 })],
];
/**
 * The raw request target against the grammar (F7). Refused before matching: anything but printable ASCII, any
 * `%` (raw and encoded traversal alike), a backslash, a doubled slash, a `.` or `..` segment, a fragment, or a
 * second `?`. A `node` (or any other unknown) query parameter is ignored: it is never identity.
 */
export function route(method: string, target: string): Route | { status: 400 | 404 | 405; why: string } {
  if (typeof target !== "string" || target.length < 1 || target.length > 512 || !/^[\x21-\x7e]+$/.test(target)) return { status: 400, why: "the address is not plain" };
  if (target.includes("%") || target.includes("\\") || target.includes("#")) return { status: 400, why: "the address holds an escape, a backslash or a fragment" };
  const q = target.indexOf("?");
  const path = q < 0 ? target : target.slice(0, q), query = q < 0 ? "" : target.slice(q + 1);
  if (query.includes("?")) return { status: 400, why: "the address has two queries" };
  if (!path.startsWith("/") || path.includes("//") || path.split("/").some((s) => s === "." || s === "..")) return { status: 400, why: "the address walks the path" };
  for (const [re, methods, make] of ROUTES) {
    const m = re.exec(path);
    if (!m) continue;
    if (!methods.split(" ").includes(method)) return { status: 405, why: "that method is not served there" };
    const rt = make(m);
    if (rt.r !== "put") return rt;
    if (!FILE_RE.test(rt.file) || rt.file === "manifest.json") return { status: 404, why: "not a bundle file" };
    if (method === "HEAD") return { r: "head", bundle: rt.bundle, file: rt.file };
    const offsets = new URLSearchParams(query).getAll("offset");
    if (offsets.length !== 1 || !/^(?:0|[1-9][0-9]{0,15})$/.test(offsets[0]!) || !Number.isSafeInteger(Number(offsets[0]))) return { status: 400, why: "offset must be given once, as a whole number" };
    return { ...rt, offset: Number(offsets[0]) };
  }
  return { status: 404, why: "no such route" };
}

/** `tailscale whois --json <addr>`: the caller's StableID, or null. The name and everything else are ignored. */
export function parseWhois(raw: unknown): string | null {
  if (!strict.isObj(raw) || !strict.isObj(raw.Node)) return null;
  const id = raw.Node.StableID;
  return typeof id === "string" && /^[A-Za-z0-9]{4,64}$/.test(id) ? id : null;
}

/** One Range header against a file (§ 6.2's grammar): the whole file, one range, or 416. */
export function parseRange(h: string | undefined, size: number): { start: number; end: number; partial: boolean } | null {
  if (h === undefined) return size > 0 ? { start: 0, end: size - 1, partial: false } : null;
  const m = /^bytes=(\d{1,15})?-(\d{1,15})?$/.exec(h);
  if (!m || (m[1] === undefined && m[2] === undefined) || size < 1) return null;
  if (m[1] === undefined) { const n = Number(m[2]); if (n === 0) return null; return { start: Math.max(0, size - n), end: size - 1, partial: true }; }
  const a = Number(m[1]), b = m[2] === undefined ? size - 1 : Math.min(Number(m[2]), size - 1);
  if (a >= size || a > b) return null;
  return { start: a, end: b, partial: true };
}

export interface ListenerRequest { method: string; target: string; headers: Readonly<Record<string, string | undefined>>; body: Uint8Array | null; caller: string | null }
export interface ListenerReply { status: number; json?: unknown; headers?: Record<string, string>; file?: { path: string; start: number; end: number; size: number } }
/** What the listener tells hub-made's record (INTEGRATION-TODO § B's table). */
export type ListenerEvent =
  | { kind: "lost"; lost: Lost }
  | { kind: "progress"; job: Job; progress: BeatBody }
  | { kind: "space"; piece: Ulid; job_id: Ulid; shortfall: number }
  | { kind: "ingested"; job: Job; result: IngestResult }
  | { kind: "refused"; job: Job; file: string | null; why: string; lost: Lost | null }
  | { kind: "check"; job: Job; check: CheckVerdict };
export interface ListenerDeps {
  /** The Mac's tailnet StableID, from configuration. */
  pinned: string;
  queue: RenderQueue;
  store: UploadStore;
  objects: string;
  prober: Prober;
  /** Where an input object lives; by default `objects/`. */
  inputPath?: (s: Sha) => string;
  checks?: IngestInput["checks"];
  onEvent?: (e: ListenerEvent) => void;
  /** How often ingest beats its own lease (§ 7.3 runs can take minutes): 60 s; tests set it shorter. */
  keepAliveMs?: number;
}

const json = (status: number, body: unknown): ListenerReply => ({ status, json: body });
function readJson(body: Uint8Array, max: number): unknown {
  if (body.length < 2 || body.length > max) no("the body is empty or too long");
  let text: string;
  try { text = new TextDecoder("utf-8", { fatal: true }).decode(body); } catch { return no("the body is not UTF-8"); }
  try { return JSON.parse(text); } catch { return no("the body is not JSON"); }
}

export class Listener {
  private readonly ingesting = new Set<string>();
  /** Record writes a hook refused: each one is a bug for an alert, never a reason to fail the Mac's request. */
  readonly report = {
    hookRefused: 0, lastHookWhy: "",
    /** Ingest ended on an error that is the hub's, not the bundle's (EPERM, ENOSPC, a prober crash): a Vigil alert. */
    ingestErrors: 0,
    /** A keep-alive beat that failed while ingest ran. */
    keepAliveErrors: 0,
    /** A failed or cancelled bundle's files could not be removed, so its reservation stays held (`recover` retries). */
    discardErrors: 0,
  };
  constructor(private readonly d: ListenerDeps) {
    if (!/^[A-Za-z0-9]{4,64}$/.test(d.pinned)) throw new Error("made-ingest: the pinned StableID is not one");
  }

  /** A partial folder or file that is not what hub-made made (a link, a second link, open to others) is a conflict. */
  private storeSays(read: () => number): number | ListenerReply {
    try { return read(); } catch (err) {
      if (err instanceof Refused) return json(409, { error: err.message });
      throw err;
    }
  }

  /**
   * A failed or cancelled bundle: its partial files go, and only then is its reservation released. If the files
   * cannot be removed the reservation stays (the space is never counted free while the bytes are there).
   */
  private discard(bundle: string): void {
    try { this.d.store.remove(bundle); this.d.queue.freed(bundle); }
    catch { this.report.discardErrors++; }
  }

  /** One loss, from any sweep: the record hears it, and a job failed for good gives its space back. */
  private lost(l: Lost): void {
    this.emit({ kind: "lost", lost: l });
    if (l.outcome === "failed") this.discard(l.bundle);
  }

  /**
   * hub-made calls this at start and daily: every failed or cancelled bundle that still holds a reservation
   * (a crash between cancel and delete, a delete that failed) has its files removed and its space freed.
   */
  recover(): number {
    const list = this.d.queue.reservedClosed();
    for (const b of list) this.discard(b);
    return list.length;
  }

  private emit(e: ListenerEvent): void {
    try { this.d.onEvent?.(e); } catch (err) {
      if (!(err instanceof Refused)) throw err;
      this.report.hookRefused++; this.report.lastHookWhy = err.message;
    }
  }

  async handle(req: ListenerRequest): Promise<ListenerReply> {
    // Identity first: the pinned StableID and nothing else (F7).
    if (typeof req.caller !== "string" || req.caller !== this.d.pinned) return json(403, { error: "not the render Mac" });
    const rt = route(req.method, req.target);
    if ("status" in rt) return json(rt.status, { error: rt.why });
    const body = req.body ?? new Uint8Array(0);
    if (body.length > LISTENER_BODY_MAX) return json(413, { error: "the body is too large" });
    const q = this.d.queue;
    try {
      switch (rt.r) {
        case "next": {
          const n = q.next();
          for (const l of n.swept) this.lost(l);
          return "offer" in n ? json(200, n.offer) : { status: 204 };
        }
        case "input": {
          q.sweep();
          const job = Object.values(q.state.jobs).find((j) => j.state === "leased");
          if (!job || !job.inputs.some((x) => x.sha256 === rt.sha256)) return json(404, { error: "not an input of the open lease" });
          const path = (this.d.inputPath ?? ((s: Sha) => objectPath(this.d.objects, s)))(rt.sha256);
          const st = lstatSync(path, { throwIfNoEntry: false });
          if (!st || !st.isFile()) return json(404, { error: "the input is not on the hub" });
          const range = parseRange(req.headers["range"], st.size);
          if (!range) return { status: 416, headers: { "content-range": `bytes */${st.size}` } };
          return { status: range.partial ? 206 : 200, headers: { "accept-ranges": "bytes", ...(range.partial ? { "content-range": `bytes ${range.start}-${range.end}/${st.size}` } : {}) }, file: { path, start: range.start, end: range.end, size: st.size } };
        }
        case "beat": {
          const r = q.beat(rt.lease, readJson(body, 4096));
          if (!r.ok) return json(r.status, { error: r.why });
          if (r.changed) this.emit({ kind: "progress", job: r.job, progress: r.progress });
          return json(200, { ok: true });
        }
        case "reserve": {
          const o = obj(readJson(body, 4096), "reserve");
          keys(o, ["bytes"]);
          const r = q.reserve(rt.lease, o.bytes);
          if (r.ok) return json(200, { bytes: r.bytes });
          if (r.status === 507) { this.emit({ kind: "space", piece: r.piece, job_id: r.job_id, shortfall: r.shortfall }); return json(507, { error: r.why, shortfall: r.shortfall }); }
          return json(r.status, { error: r.why });
        }
        case "head": {
          if (!q.leaseOf(rt.bundle)) return json(404, { error: "that bundle is not the open lease's" });
          if (this.ingesting.has(rt.bundle)) return json(409, { error: "that bundle is being checked" });
          const size = this.storeSays(() => this.d.store.size(rt.bundle, rt.file));
          return typeof size === "number" ? { status: 200, headers: { "x-upload-size": String(size) } } : size;
        }
        case "put": {
          const lease = q.leaseOf(rt.bundle);
          if (!lease) return json(404, { error: "that bundle is not the open lease's" });
          if (this.ingesting.has(rt.bundle)) return json(409, { error: "that bundle is being checked; its files are closed" });
          if (body.length < 1) return json(400, { error: "an empty chunk" });
          if (body.length > CHUNK_MAX) return json(413, { error: "a chunk is at most 8 MiB" });
          const claimed = req.headers["x-chunk-sha256"];
          if (!isSha(claimed)) return json(400, { error: "x-chunk-sha256 is missing or not a sha256" });
          if (createHash("sha256").update(body).digest("hex") !== claimed) return json(400, { error: "the chunk's sha256 does not match" });
          const have = this.storeSays(() => this.d.store.bundleBytes(rt.bundle));
          if (typeof have !== "number") return have;
          const adm = q.admit(lease, rt.bundle, have, body.length);
          if (!adm.ok) return json(adm.status, { error: adm.why });
          const r = this.d.store.append(rt.bundle, rt.file, rt.offset, body);
          return r.ok ? json(200, { size: r.size }) : json(r.status, { error: r.why, ...(r.size !== undefined ? { size: r.size } : {}) });
        }
        case "manifest": return await this.manifest(rt.bundle, body);
        default: {
          // Every route is a case above; a new route that is not answered is a compile error here.
          const unanswered: never = rt;
          return json(404, { error: `no such route: ${String(unanswered)}` });
        }
      }
    } catch (err) {
      if (err instanceof Refused) return json(400, { error: err.message });
      throw err;
    } finally {
      // A sweep inside beat, reserve, leaseOf or admit may have lost a job: every loss is heard (M3).
      for (const l of q.drainLost()) this.lost(l);
    }
  }

  /** The manifest, sent last: ingest runs, then the job is done or its work is lost (INTEGRATION-TODO § B). */
  private async manifest(bundle: string, body: Uint8Array): Promise<ListenerReply> {
    const q = this.d.queue;
    const lease = q.leaseOf(bundle);
    if (!lease) return json(404, { error: "that bundle is not the open lease's" });
    if (this.ingesting.has(bundle)) return json(409, { error: "that bundle is already being checked" });
    const job = Object.values(q.state.jobs).find((j) => j.bundle === bundle)!;
    this.ingesting.add(bundle);
    // The hub is doing the bundle's work now: keep the lease alive while ingest runs, as the Mac's beat would.
    // This only runs if the prober awaits (Bun.spawn and `await proc.exited`), never a blocking spawnSync (M8).
    const keep = setInterval(() => {
      try { if (!q.beat(lease, { stage: "sending", done: 1, total: 1, unit: "check" }).ok) this.report.keepAliveErrors++; }
      catch { this.report.keepAliveErrors++; }
    }, this.d.keepAliveMs ?? 60_000);
    (keep as unknown as { unref?: () => void }).unref?.();
    let out: IngestOutcome;
    let hubError = false;
    try { out = await this.check(bundle, job.make, body); }
    catch (err) {
      // Not a refusal: the hub failed (L4). Nothing of the bundle is kept, the work counts as lost once, and the
      // error is counted for an alert; its text never reaches the Mac.
      if (err instanceof Refused) throw err;
      hubError = true;
      this.report.ingestErrors++;
      try { this.d.store.remove(bundle); } catch { this.report.discardErrors++; }
      out = { ok: false, file: null, why: "the hub failed while checking the bundle" };
    } finally { clearInterval(keep); this.ingesting.delete(bundle); }
    if (out.ok) {
      const r = q.done(bundle);
      this.emit({ kind: "ingested", job: r.ok ? r.job : job, result: out.result });
      return json(200, { ok: true, parts: out.result.parts.length });
    }
    if (out.check) {
      // A cut that fails a check fails it again from the same spec: the job ends here (cancelled, so a Retry
      // revives it with its losses reset) and the piece gets its fix card at once (§ 7.3 step 7).
      for (const b of q.cancelPiece(job.piece)) this.discard(b);
      this.emit({ kind: "check", job, check: out.check });
      return json(422, { error: out.why, file: null, outcome: "checked" });
    }
    const lost = q.ingestFailed(bundle);
    if (lost?.outcome === "failed") this.discard(bundle);
    this.emit({ kind: "refused", job, file: out.file, why: out.why, lost });
    return json(hubError ? 500 : 422, { error: out.why, file: out.file, outcome: lost?.outcome ?? null });
  }

  /** A manifest that cannot be read is a refused bundle like any other: nothing of it is kept. */
  private async check(bundle: string, make: Make, body: Uint8Array): Promise<IngestOutcome> {
    let manifest: Manifest;
    try { manifest = parseManifest(readJson(body, MANIFEST_MAX), bundle); }
    catch (err) {
      if (!(err instanceof Refused)) throw err;
      this.d.store.remove(bundle);
      return { ok: false, file: "manifest.json", why: err.message };
    }
    return ingestBundle({ store: this.d.store, objects: this.d.objects, bundle, make, manifest, prober: this.d.prober, checks: this.d.checks });
  }
}

/**
 * The listener's events as record lines (INTEGRATION-TODO § B): a job failed for good opens the piece's fix
 * card, a changed heartbeat moves the stage and the progress, a reservation that does not fit opens the Held
 * card, and an ingested bundle becomes the role's next version. hub-made's entry point wires this; the tests
 * drive it against a real record.
 */
export function recordHooks(rec: MadeRecord, o: { frames?: (job: Job) => ReadonlyArray<{ label: string; at_ms: number }> | undefined } = {}): (e: ListenerEvent) => void {
  const ask = (piece: Ulid, code: "render_failed" | "bundle_refused" | "hub_space" | CheckVerdict["code"]) =>
    rec.append({ ev: "ask", piece, id: rec.index.next_ask, ask: code === "hub_space" ? "space" : "fix", verb: null, code });
  return (e) => {
    switch (e.kind) {
      case "lost": if (e.lost.outcome === "failed") ask(e.lost.piece, "render_failed"); return;
      case "progress": {
        const p = rec.index.pieces[e.job.piece];
        if (!p) return;
        if (p.stage !== e.progress.stage) rec.append({ ev: "stage", piece: p.piece, stage: e.progress.stage });
        rec.append({ ev: "progress", piece: p.piece, done: e.progress.done, total: e.progress.total, unit: e.progress.unit });
        return;
      }
      case "space": ask(e.piece, "hub_space"); return;
      case "ingested": rec.append(versionEventFor(rec.index, e.job.piece, e.result, { frames: o.frames?.(e.job) })); return;
      case "refused": if (e.lost?.outcome === "failed") ask(e.job.piece, "bundle_refused"); return;
      case "check": ask(e.job.piece, e.check.code); return;
    }
  };
}

export { LEASE_RE };
