#!/usr/bin/env bun
/**
 * made-stub.ts: a stand-in for the door's made routes, in front of the local door, for the web app's made
 * browser checks (test/browser.ts made-task-view, made-watch) and their screenshots. Test support only.
 *
 * The real routes need hub-made's socket and a media tree, which the local door (deploy/dev.ts) does not run.
 * This serves the same shapes instead: /health with "made" added to its features, /made/active and /made/<piece>
 * from fixtures run through the contract's own decoders at start (so a fixture the app would refuse cannot be
 * served), and /hls and /media built from a small video ffmpeg makes at start, laid out as the door lays them
 * out (a multivariant playlist, a media playlist of byte ranges of /media/<sha>, Range answered with 206).
 * Everything else goes to the local door unchanged. Every request path is kept, so a check can ask whether the
 * feed asked for any /media or /hls before a piece was opened.
 *
 *   bun test/made-stub.ts --door http://localhost:8797    prints "ready <port>" once it listens
 *
 * Stub-only paths: GET /__stub/log (the request log), POST /__stub/reset, GET /__stub/drive.js (for screenshots:
 * a page loaded with ?__drive=line|open:<piece>|play:<piece> drives the app's own controls to that state).
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodeMadeActive, decodeMadeView } from "../door/contract";

const arg = (name: string): string | undefined => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : undefined; };
const DOOR = arg("door");
if (!DOOR || !/^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(DOOR)) { console.error("usage: made-stub.ts --door http://localhost:<port>"); process.exit(2); }

export const EVIL = "<img src=x onerror=alert(1)>";
export const P1 = "01JF8Z0000000000000000P1EC", P2 = "01JF8Z0000000000000000P2EC", P3 = "01JF8Z0000000000000000P3EC";
const MS = 8000;

// ── The film: 8 s of test card and tone, fMP4 HLS in one file, and a poster ──
const dir = mkdtempSync(join(tmpdir(), "hub-made-stub-"));
const ff = (args: string[]) => { const r = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", ...args], { encoding: "utf8", timeout: 60_000 }); if (r.status !== 0) { console.error(`ffmpeg failed: ${r.stderr}`); process.exit(1); } };
ff(["-f", "lavfi", "-i", `testsrc2=size=640x360:rate=25:duration=${MS / 1000}`, "-f", "lavfi", "-i", `sine=frequency=440:duration=${MS / 1000}`,
  "-c:v", "libx264", "-pix_fmt", "yuv420p", "-profile:v", "main", "-g", "50", "-c:a", "aac", "-b:a", "64k",
  "-f", "hls", "-hls_segment_type", "fmp4", "-hls_flags", "single_file", "-hls_time", "2", "-hls_playlist_type", "vod", join(dir, "film.m3u8")]);
ff(["-ss", "1", "-i", join(dir, "film.m4s"), "-frames:v", "1", "-q:v", "4", join(dir, "poster.jpg")]);
const film = new Uint8Array(readFileSync(join(dir, "film.m4s"))), poster = new Uint8Array(readFileSync(join(dir, "poster.jpg")));
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
export const FILM = sha(film), POSTER = sha(poster);
/** A rendition the record names but whose bytes are gone (retention purged them). */
export const GONE = "c".repeat(64);
const mediaPlaylist = readFileSync(join(dir, "film.m3u8"), "utf8").replaceAll("film.m4s", `/media/${FILM}`);
const multivariant = `#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-INDEPENDENT-SEGMENTS\n#EXT-X-STREAM-INF:BANDWIDTH=900000,RESOLUTION=640x360\n${FILM}/media.m3u8\n`;
const objects = new Map<string, { bytes: Uint8Array; type: string }>([[FILM, { bytes: film, type: "video/mp4" }], [POSTER, { bytes: poster, type: "image/jpeg" }]]);

// ── Fixtures, held to the contract ──────────────────────────────────────────
const now = Date.now(), iso = (ago: number) => new Date(Math.floor((now - ago) / 1000) * 1000).toISOString();
const rendition = (s: string) => ({ sha256: s, kind: "rendition", mime: "video/mp4", bytes: s === FILM ? film.length : 1000, w: 640, h: 360, ms: MS });
const base = (piece: string, title: string) => ({
  piece, title, series: null, since: iso(600_000), settled: null, newer: null, outside: [] as string[], history: [] as unknown[], notes: [] as unknown[], facts: [] as unknown[],
  package: null, published: null, progress: null, eta_s: null, cost: { usd_api: 0.42, mac_min: 6 }, position: null, played: null, gate: null,
  can: { stop: false, drop: true, retry: false },
});
const watch = (piece: string, title: string, s: string, extra: Record<string, unknown> = {}) => ({
  ...base(piece, title), stage: "ready",
  ask: { id: 7, ask: "watch", role: "draft", v: 1, verb: "render_final", code: null },
  current: { role: "draft", v: 1, pkg: 0, presenter: "video", made_at: iso(600_000), video: { renditions: [rendition(s)], ms: MS }, poster: { sha256: POSTER, kind: "poster", mime: "image/jpeg", bytes: poster.length, w: 640, h: 360 },
    changed: [{ from_ms: 2000, to_ms: 4000, what: "shot", shot: 2 }, { from_ms: 0, to_ms: 0, what: "words" }] },
  record: [{ stage: "writing", at: iso(3_600_000), state: "done" }, { stage: "rendering", at: iso(1_800_000), state: "done" }, { stage: "ready", at: iso(600_000), state: "waiting" }],
  ...extra,
});
const views: Record<string, unknown> = {
  [P1]: watch(P1, EVIL, FILM, {
    outside: ["web"],
    notes: [
      { n: 1, role: "draft", v: 1, at: { ms: 4000 }, text: EVIL, via: "typed", device: "iphone-1", made: iso(300_000), state: "open" },
      { n: 2, role: "draft", v: 1, at: null, text: "Music is too loud under the narration.", via: "voice", device: "mac", made: iso(200_000), state: "open", answer: { text: "Mix lowered 6 dB under speech.", now_ms: 4200 } },
    ],
    facts: [{ n: 1, claim: "He finished 50 Ironman races in 50 days.", verdict: "softened", host: "ironman.com", year: "2015", quote: "50 full-distance triathlons in 50 days", checkable: true }],
    history: [{ role: "draft", v: 1, at: iso(600_000), line: "Draft cut v1 made from 9 shots." }],
    position: { ms: 3000, device: "iphone-1", at: iso(100_000) },
  }),
  [P2]: { ...base(P2, "Pacing the Ironman"), stage: "rendering", ask: null, current: null, progress: { done: 3, total: 9, unit: "shot" }, eta_s: 540,
    record: [{ stage: "writing", at: iso(900_000), state: "done" }, { stage: "rendering", at: iso(300_000), state: "running" }] },
  [P3]: watch(P3, "The Long Swim", GONE),
};
for (const v of Object.values(views)) decodeMadeView(JSON.parse(JSON.stringify(v)));
const rows = decodeMadeActive([
  { piece: P1, title: EVIL, stage: "ready", words: `Waiting for you: ${EVIL}`, since: iso(600_000), due: null },
  { piece: P2, title: "Pacing the Ironman", stage: "rendering", words: "Rendering Pacing the Ironman · shot 3 of 9", done: 3, total: 9, unit: "shot", since: iso(300_000), due: null },
  { piece: P3, title: "The Long Swim", stage: "ready", words: "Waiting for you: The Long Swim", since: iso(500_000), due: null },
]);

// ── Screenshots only: drive the app's own controls to a state ────────────────
const DRIVE = `(async () => {
  const want = new URLSearchParams(location.search).get("__drive") || "";
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const until = async (f, ms = 8000) => { const t = Date.now(); while (Date.now() - t < ms) { const v = f(); if (v) return v; await sleep(50); } return null; };
  const line = await until(() => document.querySelector("#feed .made-line")); if (!line) return;
  line.click(); await sleep(100);
  if (want === "line") { line.scrollIntoView({ block: "center" }); return; }
  const piece = want.split(":")[1];
  (await until(() => document.querySelector('[data-mkey="row:' + piece + '"]')))?.click();
  if (!want.startsWith("play:")) return;
  const v = await until(() => document.querySelector("#made video")); if (!v) return;
  v.muted = true; await v.play().catch(() => {});
  await until(() => v.currentTime > 4.5, 10000); v.pause();
})();`;

// ── The server ──────────────────────────────────────────────────────────────
const log: Array<{ method: string; path: string; range: string | null }> = [];
const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
const MEDIA_HEADERS = { "cache-control": "no-store", "x-content-type-options": "nosniff", "accept-ranges": "bytes" };

function bytes(req: Request, o: { bytes: Uint8Array; type: string }): Response {
  const head = req.method === "HEAD", size = o.bytes.length, range = req.headers.get("range");
  if (!range) return new Response(head ? null : o.bytes, { headers: { ...MEDIA_HEADERS, "content-type": o.type, "content-length": String(size) } });
  const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
  let from = m?.[1] ? Number(m[1]) : NaN, to = m?.[2] ? Number(m[2]) : size - 1;
  if (m && !m[1] && m[2]) { from = Math.max(0, size - Number(m[2])); to = size - 1; }
  if (!m || Number.isNaN(from) || from >= size || to < from) return new Response(null, { status: 416, headers: { ...MEDIA_HEADERS, "content-range": `bytes */${size}` } });
  to = Math.min(to, size - 1);
  const part = o.bytes.subarray(from, to + 1);
  return new Response(head ? null : part, { status: 206, headers: { ...MEDIA_HEADERS, "content-type": o.type, "content-length": String(part.length), "content-range": `bytes ${from}-${to}/${size}` } });
}

async function proxy(req: Request, url: URL): Promise<Response> {
  const headers = new Headers(req.headers);
  headers.delete("host"); headers.delete("accept-encoding");
  if (headers.has("origin")) headers.set("origin", DOOR!);
  const res = await fetch(`${DOOR}${url.pathname}${url.search}`, { method: req.method, headers, body: req.method === "GET" || req.method === "HEAD" ? undefined : req.body, redirect: "manual", duplex: "half" } as RequestInit);
  const out = new Headers(res.headers);
  out.delete("content-encoding"); out.delete("content-length");
  if (url.pathname === "/" && url.searchParams.has("__drive")) {
    const html = (await res.text()).replace("</body>", '<script type="module" src="/__stub/drive.js"></script></body>');
    return new Response(html, { status: res.status, headers: out });
  }
  if (url.pathname === "/health" && res.ok) {
    const h = (await res.json()) as { features?: unknown };
    const features = Array.isArray(h.features) ? h.features : [];
    return new Response(JSON.stringify({ ...h, features: [...features.filter((f) => f !== "made"), "made"] }), { status: res.status, headers: out });
  }
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: out });
}

const server = Bun.serve({
  port: Number(arg("port") ?? 0),
  hostname: "127.0.0.1",
  idleTimeout: 0,
  async fetch(req) {
    const url = new URL(req.url), p = url.pathname;
    if (p === "/__stub/log") return json(log);
    if (p === "/__stub/reset" && req.method === "POST") { log.length = 0; return json({ ok: true }); }
    if (p === "/__stub/drive.js") return new Response(DRIVE, { headers: { "content-type": "text/javascript", "cache-control": "no-store" } });
    log.push({ method: req.method, path: p, range: req.headers.get("range") });
    let m: RegExpExecArray | null;
    if (p === "/made/active") return json({ rows });
    if ((m = /^\/made\/([0-9A-Z]{26})$/.exec(p))) return views[m[1]!] ? json(views[m[1]!]) : json({ error: "not_found" }, 404);
    if ((m = /^\/hls\/([0-9a-f]{64})\.m3u8$/.exec(p))) return m[1] === FILM ? new Response(req.method === "HEAD" ? null : multivariant, { headers: { ...MEDIA_HEADERS, "content-type": "application/vnd.apple.mpegurl" } }) : json({ error: "not_found" }, 404);
    if ((m = /^\/hls\/([0-9a-f]{64})\/media\.m3u8$/.exec(p))) return m[1] === FILM ? new Response(req.method === "HEAD" ? null : mediaPlaylist, { headers: { ...MEDIA_HEADERS, "content-type": "application/vnd.apple.mpegurl" } }) : json({ error: "not_found" }, 404);
    if ((m = /^\/media\/([0-9a-f]{64})$/.exec(p))) { const o = objects.get(m[1]!); return o ? bytes(req, o) : json({ error: "not_found" }, 404); }
    if (p.startsWith("/made") || p.startsWith("/media/") || p.startsWith("/hls/")) return json({ error: "no_such_route" }, 404);
    return proxy(req, url);
  },
});
console.log(`ready ${server.port} ${FILM} ${POSTER}`);
