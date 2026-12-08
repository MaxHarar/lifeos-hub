/**
 * made-probe-ops.test.ts: hub-probe's operations (MEDIA-DESIGN § 10 step 1.4; § 7.1, § 5.1, M5, M18).
 *
 * The step's test: on fixtures, each operation's output passes ingest, and segment tables play. "Play" here is
 * the door's own byte-range playlist (§ 5.2) served with hand-written 206s from 127.0.0.1 and decoded by
 * ffmpeg's HLS demuxer, whose packet hashes must equal the file's. Step 0.1's scratch server is not in the
 * repo, so this test serves the same playlist shape itself, stops its listener, and leaves nothing running.
 *
 * Around it: the exact argument lists (pinned input options, forced formats, fixed output names, no path a
 * request could choose), the JPEG marker walk, the box walker's allow-list, and the job folder's round trip
 * through `result.json` and its strict reader. Fixtures are made here with ffmpeg and deleted; if ffmpeg is
 * missing those tests skip as "ffmpeg unavailable".
 */
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Refused } from "../door/made-record";
import {
  argv, checkOutFolder, checkPath, dispatch, EMPTY_UDTA, jpegMarkers, OPS, OUT_NAME, parseOpFile, parseStreamhash, PINNED, posterMs, prepareJob, readResult,
  runOp, sameStreams, segmentTable, sniff, verifySegments, walkMp4, type Op,
} from "../door/made-probe";
import { mediaKit } from "../door/made-testkit";

const media = mediaKit("made-probe-");
const kit = media.kit;
const SKIP = kit ? "" : ` (skipped: ${media.why})`;
const dirs: string[] = [];
const scratch = () => { const d = mkdtempSync(join(tmpdir(), "made-probe-job-")); dirs.push(d); return d; };
afterAll(() => { kit?.cleanup(); for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

/** A fresh out folder for one operation. */
const out = () => { const d = join(scratch(), "out"); mkdirSync(d); return d; };
const run = (op: Op, input: string, o: { maxH?: number } = {}) => runOp(op, { input, out: out() }, { bins: kit!.bins, ...o });
/** Run an operation that writes a file, and give back that file. */
const made = (op: "derive540" | "poster" | "jpeg" | "remux", input: string) => { const d = out(); runOp(op, { input, out: d }, { bins: kit!.bins }); return join(d, OUT_NAME[op]); };

describe("argument lists (no ffmpeg needed)", () => {
  const p = { input: "/srv/hub-media/work/0123456789abcdef/in", out: "/srv/hub-media/work/0123456789abcdef/out" };

  test("every MP4 input is opened with the pinned options and a forced format, never probed (M18)", () => {
    for (const a of [argv.derive540(p), argv.poster(p, 1000), argv.streamhash(p), argv.remux(p)]) {
      const i = a.indexOf("-i");
      expect(a.slice(0, 4)).toEqual(["-nostdin", "-hide_banner", "-loglevel", "error"]);
      const before = a.slice(0, i).join(" ");
      expect(before).toContain(PINNED.join(" "));
      expect(a[i - 2]).toBe("-f");
      expect(a[i - 1]).toBe("mp4");
      expect(a[i + 1]).toBe(`file:${p.input}`);
      expect(a[a.length - 2]).toBe("-n");
    }
    const probe = argv.probe("mp4", p);
    expect(probe.join(" ")).toContain("-protocol_whitelist file,pipe -enable_drefs 0 -codec_whitelist h264,aac,mjpeg -f mp4");
    expect(probe).toContain("-show_chapters");
    // JPEG inputs carry the same protocol and codec lists; -enable_drefs is the MP4 demuxer's own option.
    for (const a of [argv.jpeg(p), argv.probe("jpeg", p)]) {
      expect(a.join(" ")).toContain("-protocol_whitelist file,pipe -codec_whitelist h264,aac,mjpeg -f mjpeg");
      expect(a).not.toContain("-enable_drefs");
    }
  });

  test("the only paths in an argv are the job's input and a fixed output name; each output refuses to overwrite", () => {
    const outputs = { derive540: argv.derive540(p), poster: argv.poster(p, 1000), jpeg: argv.jpeg(p), streamhash: argv.streamhash(p), remux: argv.remux(p) };
    for (const [op, a] of Object.entries(outputs)) {
      const paths = a.filter((x) => x.startsWith("file:") || x.startsWith("/"));
      expect(paths).toEqual([`file:${p.input}`, `file:${p.out}/${OUT_NAME[op as keyof typeof OUT_NAME]}`]);
      expect(a).toContain("-n");
      expect(a).not.toContain("-y");
    }
    expect(argv.derive540(p).join(" ")).toContain("-map_metadata -1 -map_chapters -1");
    expect(argv.remux(p).join(" ")).toContain("-movflags +faststart");
  });

  test("a path a file name could have chosen never reaches an argv: no shell string is ever built", () => {
    const bad = ["/x/in; rm -rf /", "/x/$(touch y)", "/x/`id`", "relative/in", "/x/../etc/passwd", "/x/./in", "/x/in\n-y", "/x/a b", "/x/%2e%2e", "", "/x/in|cat", "/x/日本"];
    for (const input of bad) {
      expect(() => checkPath(input, "the input")).toThrow(Refused);
      expect(() => argv.derive540({ input, out: p.out })).toThrow(Refused);
      expect(() => argv.jpeg({ input: p.input, out: input })).toThrow(Refused);
    }
    expect(() => argv.poster(p, -1)).toThrow(/out of range/);
    expect(() => argv.poster(p, 1.5)).toThrow(/out of range/);
    expect(argv.poster(p, 12_345)).toContain("12.345");
    expect(posterMs(4000)).toBe(400);
    expect(posterMs(3_600_000)).toBe(10_000);
  });

  test("the op file names one operation and nothing else", () => {
    for (const op of OPS) expect(parseOpFile(op)).toBe(op);
    expect(parseOpFile("probe\n")).toBe("probe");
    for (const bad of ["", "probe ", "probe\nremux", "rm", "../probe", "PROBE"]) expect(() => parseOpFile(bad)).toThrow(Refused);
  });
});

describe("magic bytes and JPEG markers (no ffmpeg needed)", () => {
  const jfif = (...segs: number[][]) => Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0, ...segs.flat(), 0xff, 0xd9]);
  const sof = (m: number) => [0xff, m, 0, 11, 8, 0, 16, 0, 16, 1, 1, 0x11, 0];
  const sos = [0xff, 0xda, 0, 8, 1, 1, 0, 0, 0x3f, 0, 0x12, 0x34, 0xff, 0x00, 0x56];

  test("sniff: ftyp at offset 4 is MP4, FF D8 FF is JPEG, anything else is neither", () => {
    expect(sniff(Uint8Array.from([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70]))).toBe("mp4");
    expect(sniff(Uint8Array.from([0xff, 0xd8, 0xff, 0xe0]))).toBe("jpeg");
    expect(sniff(Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBeNull(); // PNG
    expect(sniff(Uint8Array.from([0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0]))).toBeNull(); // Matroska
    expect(sniff(new TextEncoder().encode("#EXTM3U\n#EXT-X-MAP"))).toBeNull(); // a playlist
    expect(sniff(new Uint8Array(0))).toBeNull();
  });

  test("an input JPEG holds only JFIF, tables and one frame: EXIF, XMP, ICC, comments and trailing bytes are refused", () => {
    expect(jpegMarkers(jfif(sof(0xc0), sos), "input")).toMatchObject({ w: 16, h: 16, progressive: false });
    expect(jpegMarkers(jfif(sof(0xc2), sos), "input")).toMatchObject({ progressive: true });
    expect(() => jpegMarkers(jfif([0xff, 0xe1, 0, 8, 0x45, 0x78, 0x69, 0x66, 0, 0], sof(0xc0), sos), "input")).toThrow(/APP1/);
    expect(() => jpegMarkers(jfif([0xff, 0xe2, 0, 6, 0x49, 0x43, 0x43, 0x5f], sof(0xc0), sos), "input")).toThrow(/ICC/);
    expect(() => jpegMarkers(jfif([0xff, 0xfe, 0, 4, 0x68, 0x69], sof(0xc0), sos), "input")).toThrow(/comment/);
    expect(() => jpegMarkers(jfif([0xff, 0xed, 0, 4, 0, 0], sof(0xc0), sos), "input")).toThrow(/application segment/);
    expect(() => jpegMarkers(jfif(sof(0xc3), sos), "input")).toThrow(/not accepted/); // lossless
    expect(() => jpegMarkers(jfif(sof(0xc9), sos), "input")).toThrow(/not accepted/); // arithmetic
    expect(() => jpegMarkers(jfif(sof(0xc0), sof(0xc0), sos), "input")).toThrow(/two frame headers/);
    expect(() => jpegMarkers(Uint8Array.from([...jfif(sof(0xc0), sos), 0x00]), "input")).toThrow(/follow the JPEG's end/);
    expect(() => jpegMarkers(jfif(sos), "input")).toThrow(/scan before the frame/);
    expect(() => jpegMarkers(jfif(sof(0xc0)), "input")).toThrow(/no image/);
    expect(() => jpegMarkers(Uint8Array.from([0xff, 0xd8, 0xff, 0xdb, 0xff, 0xff]), "input")).toThrow(Refused);
    // What ffmpeg's encoder writes is checked tighter: baseline, one JFIF header.
    expect(() => jpegMarkers(jfif(sof(0xc2), sos), "output")).toThrow(/not baseline/);
  });
});

describe(`operations on fixtures${SKIP}`, () => {
  const t = kit ? test : test.skip;
  const fx = kit ? {
    master: kit.mp4("master.mp4", { w: 1280, h: 720, sec: 4, level: "4.0" }),
    small: kit.mp4("small.mp4", { w: 640, h: 360, sec: 6 }),
    jpeg: kit.jpeg("frame.jpg"),
  } : null;

  t("probe answers the format list's numbers; atoms names the codecs from avcC and esds", () => {
    const p = run("probe", fx!.master);
    expect(p).toEqual({ op: "probe", probe: { kind: "mp4", w: 1280, h: 720, ms: expect.any(Number), fps: 30, level: 40 } });
    if (p.op === "probe" && p.probe.kind === "mp4") expect(Math.abs(p.probe.ms - 4000)).toBeLessThan(200);
    expect(run("probe", fx!.jpeg)).toEqual({ op: "probe", probe: { kind: "jpeg", w: 1280, h: 720 } });
    expect(() => run("probe", fx!.master, { maxH: 540 })).toThrow(/taller than 540p/);
    const a = run("atoms", fx!.master);
    expect(a).toEqual({ op: "atoms", codecs: "avc1.640028,mp4a.40.2", level: 40, tops: ["ftyp", "moov", "moof", "mdat", "mfra"] });
  });

  t("segments: the init range is ftyp and moov, each segment one fragment, the times add up, and the table reads back", () => {
    const s = run("segments", fx!.small);
    if (s.op !== "segments") throw new Error("wrong op");
    const size = statSync(fx!.small).size;
    expect(s.segments.init[0]).toBe(0);
    expect(s.segments.segs.length).toBe(3);
    let end = s.segments.init[1];
    for (const [off, len, ms] of s.segments.segs) { expect(off).toBe(end); expect(ms).toBe(2000); end = off + len; }
    expect(end).toBeLessThan(size); // the fragment index (mfra) follows the last fragment and is not a segment
    expect(s.ms).toBe(6000);
    expect(s.bandwidth).toBeGreaterThan(0);
    verifySegments(fx!.small, s.segments);
    expect(() => verifySegments(fx!.small, { init: s.segments.init, segs: [[s.segments.segs[0]![0] + 8, s.segments.segs[0]![1], 2000]] })).toThrow(Refused);
    expect(() => verifySegments(fx!.small, { init: [0, s.segments.init[1] - 1], segs: s.segments.segs })).toThrow(/ftyp and moov/);
  });

  t("segment tables play: the door's byte-range playlist, served with 206s, decodes to the file's own packets", async () => {
    const f = fx!.small;
    const tab = segmentTable(walkMp4(f));
    const size = statSync(f).size, file = Bun.file(f);
    const playlist = [
      "#EXTM3U", "#EXT-X-VERSION:7", "#EXT-X-PLAYLIST-TYPE:VOD", `#EXT-X-TARGETDURATION:${Math.ceil(Math.max(...tab.segs.map((x) => x[2])) / 1000)}`, "#EXT-X-MEDIA-SEQUENCE:0",
      `#EXT-X-MAP:URI="/media/x",BYTERANGE="${tab.init[1]}@${tab.init[0]}"`,
      ...tab.segs.flatMap(([off, len, ms]) => [`#EXTINF:${(ms / 1000).toFixed(3)},`, `#EXT-X-BYTERANGE:${len}@${off}`, "/media/x"]),
      "#EXT-X-ENDLIST", "",
    ].join("\n");
    let ranges = 0;
    const server = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      fetch(req) {
        const u = new URL(req.url);
        if (u.pathname === "/hls/x/media.m3u8") return new Response(playlist, { headers: { "content-type": "application/vnd.apple.mpegurl" } });
        if (u.pathname !== "/media/x") return new Response(null, { status: 404 });
        const m = /^bytes=(\d{1,15})-(\d{1,15})$/.exec(req.headers.get("range") ?? "");
        if (!m) return new Response(null, { status: 416, headers: { "content-range": `bytes */${size}` } });
        const a = Number(m[1]), b = Math.min(Number(m[2]), size - 1);
        ranges++;
        return new Response(file.slice(a, b + 1), { status: 206, headers: { "content-range": `bytes ${a}-${b}/${size}`, "content-type": "video/mp4" } });
      },
    });
    try {
      const hash = async (args: string[]) => {
        const p = Bun.spawn([kit!.bins.ffmpeg, "-nostdin", "-v", "error", ...args, "-map", "0:v:0", "-map", "0:a:0", "-c", "copy", "-f", "streamhash", "-hash", "sha256", "-"], { stdout: "pipe", stderr: "pipe", env: {} });
        const text = await new Response(p.stdout).text();
        expect(await p.exited).toBe(0);
        return parseStreamhash(text);
      };
      // The door's segments carry no file extension; ffmpeg's HLS reader is told not to insist on one.
      const viaHls = await hash(["-extension_picky", "0", "-i", `http://127.0.0.1:${server.port}/hls/x/media.m3u8`]);
      const direct = await hash(["-f", "mp4", "-i", `file:${f}`]);
      expect(sameStreams(viaHls, direct)).toBe(true);
      // Every byte came through a 206 (the server answers nothing else); ffmpeg joins adjacent segments into one read.
      expect(ranges).toBeGreaterThanOrEqual(2);
    } finally { server.stop(true); }
  });

  t("derive540: a fragmented 540p with the master's audio, 2-second key frames, that passes ingest's MP4 checks", () => {
    const low = made("derive540", fx!.master);
    const p = run("probe", low, { maxH: 540 });
    expect(p).toMatchObject({ probe: { kind: "mp4", w: 960, h: 540, fps: 30 } });
    expect(run("atoms", low)).toMatchObject({ codecs: "avc1.640028,mp4a.40.2" });
    const s = run("segments", low);
    if (s.op !== "segments") throw new Error("wrong op");
    expect(s.segments.segs.every(([, , ms]) => ms === 2000)).toBe(true);
    verifySegments(low, s.segments);
    // The audio is the master's, packet for packet.
    const sh = (f: string) => { const r = run("streamhash", f); return r.op === "streamhash" ? r.lines.find((l) => l.startsWith("1,")) : null; };
    expect(sh(low)).toBe(sh(fx!.master)!);
  });

  t("poster and jpeg: re-encoded baseline JFIF with nothing but tables, that the probe accepts", () => {
    const poster = made("poster", fx!.master);
    expect(jpegMarkers(readFileSync(poster), "output")).toMatchObject({ w: 1280, h: 720, sof: 0xc0 });
    expect(run("probe", poster)).toEqual({ op: "probe", probe: { kind: "jpeg", w: 1280, h: 720 } });
    const re = made("jpeg", fx!.jpeg);
    expect(jpegMarkers(readFileSync(re), "output")).toMatchObject({ w: 1280, h: 720 });
    expect(readFileSync(re).includes(Buffer.from("Lavc"))).toBe(false);
    expect(() => run("jpeg", fx!.master)).toThrow(/needs a JPEG/);
    expect(() => run("poster", fx!.jpeg)).toThrow(/needs an MP4/);
  });

  t("streamhash and remux: the faststart copy carries the same streams, and is walked as a remux", () => {
    const remuxed = made("remux", fx!.master);
    const f = walkMp4(remuxed, "remux");
    expect(f.tops.map((x) => x.type).filter((x) => x !== "free")).toEqual(["ftyp", "moov", "mdat"]);
    expect(f.codecs).toBe("avc1.640028,mp4a.40.2");
    expect(() => walkMp4(remuxed, "rendition")).toThrow(Refused);
    // The remux is sent only when both sides carry the same streams (§ 5.1).
    const a = run("streamhash", fx!.master), b = run("streamhash", remuxed);
    if (a.op !== "streamhash" || b.op !== "streamhash") throw new Error("wrong op");
    expect(sameStreams(a.lines, b.lines)).toBe(true);
    // A remux is never segmented or served as a rendition.
    expect(() => run("segments", remuxed)).toThrow(Refused);
  });

  t("streamhash of two different renditions differ, and the parser holds two stream lines only", () => {
    const a = run("streamhash", fx!.master), b = run("streamhash", fx!.small);
    if (a.op !== "streamhash" || b.op !== "streamhash") throw new Error("wrong op");
    expect(sameStreams(a.lines, a.lines)).toBe(true);
    expect(sameStreams(a.lines, b.lines)).toBe(false);
    expect(() => parseStreamhash("0, 1, abc\n")).toThrow(Refused);
  });

  t("the box walker: the muxer's empty udta passes, anything else under udta is refused by name", () => {
    expect(readFileSync(fx!.small).includes(EMPTY_UDTA)).toBe(true);
    expect(() => walkMp4(kit!.titled("titled.mp4"))).toThrow(/title/);
    expect(() => walkMp4(kit!.covr("covr.mp4"))).toThrow(/cover art \(covr\)/);
    expect(() => walkMp4(kit!.chapters("chapters.mp4"))).toThrow(/tref/);
    expect(() => walkMp4(kit!.externalDref("dref.mp4", fx!.small))).toThrow(/external data reference/);
    expect(() => walkMp4(kit!.homePath("home.mp4"))).toThrow(/home-folder path/);
    expect(() => walkMp4(kit!.mp4("hevc.mp4", { w: 320, h: 180, sec: 1, codec: "hevc" }))).toThrow(/HEVC/);
    expect(() => walkMp4(kit!.mp4("plain.mp4", { w: 320, h: 180, sec: 1, frag: false }))).toThrow(Refused);
    // Truncated in the middle of a fragment, the file is refused, not half-read.
    const cut = join(scratch(), "cut.mp4");
    writeFileSync(cut, readFileSync(fx!.small).subarray(0, statSync(fx!.small).size - 5000));
    expect(() => walkMp4(cut)).toThrow(Refused);
  });

  t("a link is never followed: the input must be a plain file", () => {
    const d = scratch();
    symlinkSync(fx!.small, join(d, "in"));
    mkdirSync(join(d, "out"));
    expect(() => runOp("atoms", { input: join(d, "in"), out: join(d, "out") }, { bins: kit!.bins })).toThrow(/plain file/);
  });

  t("the job folder round trip: prepare, dispatch, result.json read back strictly, out folder checked", () => {
    const work = scratch();
    let n = 0;
    const rnd = (k: number) => Uint8Array.from({ length: k }, () => ++n);
    // A job's input is a hub-made file the media group can read: 0640, one link (H1).
    const input = join(work, "small.mp4");
    writeFileSync(input, readFileSync(fx!.small)); chmodSync(input, 0o640);
    const job = prepareJob(work, input, "segments", rnd);
    expect(job.job).toMatch(/^[0-9a-f]{16}$/);
    expect(statSync(job.paths.input).nlink).toBe(2); // a hard link to the object, not a copy
    expect(readFileSync(job.opFile, "utf8")).toBe("segments");
    expect(() => prepareJob(work, input, "segments", () => Uint8Array.from({ length: 8 }, (_, k) => k + 1))).toThrow(/EEXIST/); // the same id is never reused
    const r = dispatch({ opFile: job.opFile, input: job.paths.input, out: job.paths.out }, { bins: kit!.bins });
    expect(r.ok).toBe(true);
    checkOutFolder(job.paths.out, "segments");
    const text = readFileSync(join(job.paths.out, "result.json"), "utf8");
    expect(readResult("segments", text)).toEqual(r as never);
    // The reader refuses a result for another op, an extra key, a bad codec list and a short table.
    expect(() => readResult("atoms", text)).toThrow(/another operation/);
    const j = JSON.parse(text);
    expect(() => readResult("segments", JSON.stringify({ ...j, extra: 1 }))).toThrow(/unknown key/);
    expect(() => readResult("segments", JSON.stringify({ ok: true, result: { ...j.result, codecs: "hvc1.1.6.L93,mp4a.40.2" } }))).toThrow(/codecs/);
    expect(() => readResult("segments", JSON.stringify({ ok: true, result: { ...j.result, segments: { init: [0], segs: [] } } }))).toThrow(Refused);
    expect(() => readResult("derive540", JSON.stringify({ ok: true, result: { op: "derive540", out: "../../etc/passwd", bytes: 1 } }))).toThrow(/another output/);
    expect(readResult("probe", JSON.stringify({ ok: false, why: "the container is not MP4" }))).toEqual({ ok: false, why: "the container is not MP4" });
    // A second dispatch into the same folder does not overwrite the first result.
    expect(() => dispatch({ opFile: job.opFile, input: job.paths.input, out: job.paths.out }, { bins: kit!.bins })).toThrow();
    // A stray file or a link in out/ fails the job.
    writeFileSync(join(job.paths.out, "extra.txt"), "x");
    expect(() => checkOutFolder(job.paths.out, "segments")).toThrow(/should not have/);
    rmSync(join(job.paths.out, "extra.txt"));
    rmSync(join(job.paths.out, "result.json"));
    symlinkSync("/etc/hosts", join(job.paths.out, "result.json"));
    expect(() => checkOutFolder(job.paths.out, "segments")).toThrow(/plain file/);
  });

  t("a refusal is written as a result, and the op's words, never ffmpeg's, are what hub-made reads", () => {
    const work = scratch();
    const covr = kit!.covr("covr2.mp4"); chmodSync(covr, 0o640);
    const job = prepareJob(work, covr, "atoms");
    const r = dispatch({ opFile: job.opFile, input: job.paths.input, out: job.paths.out }, { bins: kit!.bins });
    expect(r).toEqual({ ok: false, why: expect.stringMatching(/cover art/) });
    expect(readResult("atoms", readFileSync(join(job.paths.out, "result.json"), "utf8"))).toEqual(r as never);
    expect(existsSync(join(job.paths.out, "result.json"))).toBe(true);
  });
});
