#!/usr/bin/env bun
/**
 * made-demo.ts: one finished video, watched through the real door, on this machine (build steps 2.2 and 2.3).
 *
 *   bun tools/made-demo.ts <video.mp4> "<title>" [--port 8797] [--check]
 *
 * It builds a temporary media tree and record the way the hub does, with the core's own code and none of its
 * checks skipped: the video is made into a draft cut (H.264 at 720p or less, 30 frames a second or less,
 * fragmented, metadata stripped) and a poster with ffmpeg, then leased, reserved, uploaded and ingested through
 * hub-made's Listener (made-ingest.ts), which probes, re-checks and stores each file as an object named by its
 * hash; `recordHooks` writes the version line and the demo opens a `watch` ask on it. It then starts
 * door/made-main.ts on a socket in that tree, and a door on 127.0.0.1 whose caller is always the principal (as
 * deploy/dev.ts does), and prints the addresses to open. Ctrl-C stops both and deletes the tree.
 *
 * --check fetches each address once, prints what came back, and exits: 0 if every one answered as it should.
 * Without ffmpeg and ffprobe there is nothing to ingest: it says so and exits 1.
 * Nothing here is deployed; nothing outside the temporary tree is written.
 */
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createDoor, serveDoor } from "../door/door";
import { layout, Listener, localProber, recordHooks, UploadStore, type ListenerEvent } from "../door/made-ingest";
import { RenderQueue } from "../door/made-queue";
import { MadeRecord, newUlid } from "../door/made-record";

const HUB = join(dirname(import.meta.path), "..");
const args = process.argv.slice(2);
const flag = (name: string) => { const i = args.indexOf(`--${name}`); if (i < 0) return undefined; const v = args[i + 1]; args.splice(i, 2); return v; };
const CHECK = args.includes("--check");
if (CHECK) args.splice(args.indexOf("--check"), 1);
const asked = flag("port");
const [input, title] = args;
/** The port asked for, or the first free one from 8797 up (another local door may hold 8797). */
function pickPort(): number {
  if (asked !== undefined) return Number(asked);
  for (let p = 8797; p < 8817; p++) {
    try { const s = Bun.serve({ hostname: "127.0.0.1", port: p, fetch: () => new Response(null) }); s.stop(true); return p; } catch { /* taken */ }
  }
  return NaN;
}
const PORT = pickPort();
if (!input || !title || !Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
  console.error('usage: bun tools/made-demo.ts <video.mp4> "<title>" [--port N] [--check]   (no free port in 8797..8816 without --port)');
  process.exit(2);
}
if (!existsSync(input) || !lstatSync(input).isFile()) { console.error(`[made-demo] no such file: ${input}`); process.exit(2); }

const ffmpeg = Bun.which("ffmpeg"), ffprobe = Bun.which("ffprobe");
if (!ffmpeg || !ffprobe) {
  console.error("[made-demo] ffmpeg unavailable: ffmpeg or ffprobe is not on PATH, so the video cannot be made into a draft or checked by ingest. Stopping before ingest; nothing was started.");
  process.exit(1);
}

// ── Cleanup: whatever has started is stopped, and the tree is deleted, however the demo ends ──────────────────
const root = mkdtempSync(join(tmpdir(), "made-demo-"));
const stateDir = mkdtempSync(join(tmpdir(), "made-demo-state-"));
let child: ReturnType<typeof Bun.spawn> | null = null;
let stopServer: (() => void) | null = null;
let closeDoor: (() => void) | null = null;
let cleaned = false;
function cleanup() {
  if (cleaned) return;
  cleaned = true;
  try { stopServer?.(); } catch { /* already stopped */ }
  try { closeDoor?.(); } catch { /* already closed */ }
  if (child && child.exitCode === null) {
    try { child.kill("SIGTERM"); } catch { /* already gone */ }
    // hub-made removes its socket and closes the record as it stops: let it, before the tree goes.
    for (let i = 0; i < 40 && child.exitCode === null && child.signalCode === null; i++) Bun.sleepSync(50);
  }
  rmSync(root, { recursive: true, force: true });
  rmSync(stateDir, { recursive: true, force: true });
}
process.on("exit", cleanup);
for (const sig of ["SIGINT", "SIGTERM"] as const) process.on(sig, () => { cleanup(); process.exit(0); });
process.on("uncaughtException", (err) => { console.error(`[made-demo] ${err instanceof Error ? err.message : String(err)}`); cleanup(); process.exit(1); });
const fail = (why: string): never => { console.error(`[made-demo] ${why}`); cleanup(); process.exit(1); };

// ── 1. The draft cut and its poster, as a render on the Mac would make them ────────────────────────────────────
const QUIET = ["-nostdin", "-hide_banner", "-loglevel", "error", "-y"];
const CLEAN = ["-map_metadata", "-1", "-map_chapters", "-1", "-fflags", "+bitexact", "-flags:v", "+bitexact", "-flags:a", "+bitexact"];
const ff = (argv: string[], what: string) => {
  const r = spawnSync(ffmpeg, [...QUIET, ...argv], { encoding: "utf8", timeout: 600_000 });
  if (r.status !== 0) fail(`ffmpeg could not ${what}: ${(r.stderr ?? "").trim().slice(0, 400)}`);
};
const probe = spawnSync(ffprobe, ["-v", "error", "-show_entries", "stream=codec_type:format=duration", "-of", "json", `file:${resolve(input)}`], { encoding: "utf8", timeout: 60_000 });
if (probe.status !== 0) fail(`ffprobe could not read ${input}: ${(probe.stderr ?? "").trim().slice(0, 300)}`);
const probed = JSON.parse(probe.stdout) as { streams?: Array<{ codec_type?: string }>; format?: { duration?: string } };
const hasVideo = probed.streams?.some((s) => s.codec_type === "video") ?? false;
const hasAudio = probed.streams?.some((s) => s.codec_type === "audio") ?? false;
const seconds = Number(probed.format?.duration);
if (!hasVideo) fail(`${input} has no video stream`);
if (!Number.isFinite(seconds) || seconds <= 0) fail(`${input} has no readable duration`);

const prep = join(root, "prep");
mkdirSync(prep, { mode: 0o700 });
const full = join(prep, "full.mp4"), poster = join(prep, "poster.jpg");
const fit = "scale=w='min(1280,iw)':h='min(720,ih)':force_original_aspect_ratio=decrease,scale=trunc(iw/2)*2:trunc(ih/2)*2,fps=fps='min(30,source_fps)'";
ff([
  "-i", `file:${resolve(input)}`,
  ...(hasAudio ? [] : ["-f", "lavfi", "-i", "anullsrc=r=48000:cl=stereo"]),
  "-map", "0:v:0", "-map", hasAudio ? "0:a:0" : "1:a:0", ...(hasAudio ? [] : ["-shortest"]),
  "-vf", fit,
  "-c:v", "libx264", "-preset", "veryfast", "-crf", "23", "-profile:v:0", "high", "-level:v:0", "4.0", "-pix_fmt", "yuv420p",
  "-g", "60", "-keyint_min", "60", "-sc_threshold", "0",
  "-c:a", "aac", "-b:a", "128k", "-ar", "48000",
  ...CLEAN, "-movflags", "+frag_keyframe+empty_moov+default_base_moof", "-f", "mp4", `file:${full}`,
], "make the draft cut (H.264 at 720p or less, fragmented)");
ff(["-ss", String(Math.min(1, seconds / 2)), "-i", `file:${full}`, "-frames:v", "1", "-map_metadata", "-1", "-fflags", "+bitexact", "-flags:v", "+bitexact", "-c:v", "mjpeg", "-q:v", "3", "-pix_fmt", "yuvj420p", "-f", "mjpeg", `file:${poster}`], "take the poster frame");

// ── 2. Ingest through hub-made's own listener, queue, store and record ──────────────────────────────────────────
const L = layout(root);
for (const d of [L.upload, L.objects, L.work, L.jobs, L.records]) mkdirSync(d, { recursive: true, mode: 0o700 });
const rec = MadeRecord.open(L.records);
const piece = newUlid(Date.now());
rec.append({ ev: "piece", piece, title, series: null, template: false });
rec.append({ ev: "stage", piece, stage: "rendering" });
const events: ListenerEvent[] = [];
const hooks = recordHooks(rec);
const queue = RenderQueue.open(L.jobs, { capBytes: 15_000_000_000, usedBytes: () => 0 });
const MAC = "nDemoMacStable1CNTRL";
const listener = new Listener({ pinned: MAC, queue, store: new UploadStore(L.upload), objects: L.objects, prober: localProber(L.work, { ffmpeg, ffprobe }), onEvent: (e) => { events.push(e); hooks(e); } });
const req = (method: string, target: string, body?: Uint8Array | object, headers: Record<string, string> = {}) =>
  listener.handle({ method, target, headers, caller: MAC, body: body === undefined ? null : body instanceof Uint8Array ? body : new TextEncoder().encode(JSON.stringify(body)) });
const sha = (b: Uint8Array) => new Bun.CryptoHasher("sha256").update(b).digest("hex");

const queued = queue.enqueue({ piece, make: "draft", spec: { template: "explainer-v1", piece, shots: [{ n: 1, label: "The cut", seconds: Math.max(1, Math.round(seconds)) }] }, inputs: [] });
if (!queued.ok) fail(`the queue refused the job: ${queued.why}`);
const next = queue.next();
if (!("offer" in next)) fail(`the queue offered nothing: ${JSON.stringify(next)}`);
const offer = (next as { offer: { lease_id: string; bundle: string } }).offer;
const files: Record<string, Uint8Array> = { "full.mp4": new Uint8Array(readFileSync(full)), "poster.jpg": new Uint8Array(readFileSync(poster)) };
const total = Object.values(files).reduce((n, b) => n + b.length, 0);
const reserved = await req("POST", `/render/${offer.lease_id}/reserve`, { bytes: total });
if (reserved.status !== 200) fail(`the reservation was refused: ${JSON.stringify(reserved.json)}`);
const CHUNK = 4 * 1024 * 1024;
for (const [name, bytes] of Object.entries(files)) {
  for (let off = 0; off < bytes.length; off += CHUNK) {
    const part = bytes.subarray(off, Math.min(bytes.length, off + CHUNK));
    const put = await req("PUT", `/upload/${offer.bundle}/${name}?offset=${off}`, part, { "x-chunk-sha256": sha(part) });
    if (put.status !== 200) fail(`uploading ${name} was refused: ${JSON.stringify(put.json)}`);
  }
}
const manifest = { bundle: offer.bundle, files: Object.entries(files).map(([name, b]) => ({ name, bytes: b.length, sha256: sha(b) })) };
const ingested = await req("POST", `/upload/${offer.bundle}/manifest`, manifest);
const version = rec.index.pieces[piece]?.versions.find((v) => v.role === "draft");
if (ingested.status !== 200 || !version) fail(`ingest refused the draft (the hub's own checks): ${JSON.stringify(ingested.json)}`);
rec.append({ ev: "ask", piece, id: rec.index.next_ask, ask: "watch", role: "draft", v: version!.v, verb: "render_final" });
const rendition = version!.media.find((m) => m.kind === "rendition")!;
const posterPart = version!.media.find((m) => m.kind === "poster")!;
queue.close();
rec.close();
rmSync(prep, { recursive: true, force: true });

// ── 3. hub-made's door socket, then the door ───────────────────────────────────────────────────────────────────
const socket = join(root, "door.sock");
child = Bun.spawn([process.execPath, join(HUB, "door", "made-main.ts")], { env: { ...process.env, HUB_MADE_SOCKET: socket, HUB_MEDIA_ROOT: root }, stdout: "inherit", stderr: "inherit" });
for (let i = 0; i < 50 && !(existsSync(socket) && lstatSync(socket).isSocket()); i++) await Bun.sleep(100);
if (!existsSync(socket)) fail("hub-made did not open its door socket within 5 s");

const hosts = [`127.0.0.1:${PORT}`, `localhost:${PORT}`];
// The built web app (bun deploy/build-app.ts), when there is one: the same app the hub serves, reading the real routes.
const appDir = existsSync(join(HUB, "app", "dist", "index.html")) ? join(HUB, "app", "dist") : undefined;
const door = createDoor({
  stateDir, principalLogin: "demo@local", allowedHosts: hosts, allowedOrigins: hosts.map((h) => `http://${h}`),
  identify: async () => ({ login: "demo@local", node: "demo-mac" }), isLocal: () => false,
  run: async () => ({ ok: true, text: "This door is the made-things demo; it has no model." }), commit: "made-demo",
  log: (line) => console.log(`[door] ${line}`),
  made: { socket, mediaRoot: root },
  appDir,
});
closeDoor = () => door.close();
let server: ReturnType<typeof serveDoor>;
try { server = serveDoor(door, { hostname: "127.0.0.1", port: PORT }); }
catch (err) { fail(`could not listen on 127.0.0.1:${PORT}: ${(err as Error).message}. Try --port.`); }
stopServer = () => server.stop(true);

const base = `http://127.0.0.1:${PORT}`;
const urls = {
  board: `${base}/made/active`,
  view: `${base}/made/${piece}`,
  play: `${base}/hls/${rendition.sha256}.m3u8`,
  file: `${base}/media/${rendition.sha256}`,
  poster: `${base}/media/${posterPart.sha256}`,
};
console.log(`[made-demo] "${title}" ingested as draft v${version!.v}: ${rendition.w}x${rendition.h}, ${(rendition.bytes / 1e6).toFixed(1)} MB, ${((rendition.ms ?? 0) / 1000).toFixed(1)} s`);
console.log("[made-demo] open:");
console.log(`  board   ${urls.board}`);
console.log(`  piece   ${urls.view}`);
console.log(`  play    ${urls.play}    (Safari plays HLS directly)`);
console.log(`  file    ${urls.file}`);
console.log(`  poster  ${urls.poster}`);
console.log(appDir ? `  app     http://localhost:${PORT}/    (the web app; localhost is a secure context)` : "  app     not served: build it first with bun deploy/build-app.ts");
// One line a harness reads (test/browser.ts made-real): the port, the piece, and the full rendition's hash.
console.log(`[made-demo] ready port=${PORT} piece=${piece} sha=${rendition.sha256} app=${appDir ? "yes" : "no"}`);

if (CHECK) {
  const want: Array<[string, string, RequestInit, number]> = [
    ["board", urls.board, {}, 200], ["piece", urls.view, {}, 200], ["play", urls.play, {}, 200],
    ["media playlist", `${base}/hls/${rendition.sha256}/media.m3u8`, {}, 200],
    ["file HEAD", urls.file, { method: "HEAD" }, 200], ["file range", urls.file, { headers: { range: "bytes=0-1023" } }, 206],
    ["poster", urls.poster, {}, 200], ["unknown hash", `${base}/media/${"0".repeat(64)}`, {}, 404],
  ];
  let ok = true;
  for (const [name, url, init, status] of want) {
    const r = await fetch(url, { ...init, signal: AbortSignal.timeout(5000) });
    const body = init.method === "HEAD" ? new Uint8Array() : new Uint8Array(await r.arrayBuffer());
    const good = r.status === status;
    ok &&= good;
    console.log(`  ${good ? "ok  " : "FAIL"} ${name}: ${r.status} ${r.headers.get("content-type") ?? ""} ${init.method === "HEAD" ? `content-length ${r.headers.get("content-length")}` : `${body.length} bytes`}`);
  }
  // A player's read: ffprobe opens the multivariant playlist and decodes every frame through the byte ranges.
  const fp = Bun.spawn([ffprobe, "-v", "error", "-extension_picky", "0", "-count_frames", "-select_streams", "v:0", "-show_entries", "stream=nb_read_frames,width,height", "-of", "csv=p=0", urls.play], { stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(fp.stdout).text(), new Response(fp.stderr).text(), fp.exited]);
  const frames = Number(out.trim().split(",")[2]);
  const played = code === 0 && frames > 0;
  ok &&= played;
  console.log(`  ${played ? "ok  " : "FAIL"} HLS read by ffprobe: ${played ? `${out.trim().split(",").slice(0, 2).join("x")}, ${frames} frames` : err.trim().slice(0, 300)}`);
  cleanup();
  process.exit(ok ? 0 : 1);
}
console.log("[made-demo] Ctrl-C stops hub-made and the door and deletes the temporary tree.");
