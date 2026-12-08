/**
 * A media tree with a record for the door's made tests (made-socket, made-view, made-media): a piece with a
 * script, and a draft cut v1 open to be watched. The rendition is plain bytes with a segment table (the door
 * serves bytes and builds playlists from numbers; it never parses an MP4). Test support only.
 */
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createDoor } from "../door/door";
import type { MadeConfig } from "../door/made";
import { objectPath } from "../door/made-ingest";
import { serveDoorSocket, type DoorSocket } from "../door/made-main";
import { MadeRecord, type Part } from "../door/made-record";

export const PIECE = "01JF8Z0000000000000000P1EC";
export const sha256 = (b: Uint8Array | string) => createHash("sha256").update(b).digest("hex");

export interface Fixture {
  root: string; objects: string; socket: string; rec: MadeRecord; sock: DoorSocket;
  /** The draft's rendition bytes and parts. */
  video: Uint8Array; rendition: Part; poster: Part;
  script: { sha256: string; bytes: number; body: string };
  /** Write bytes as an object named by their hash. */
  put(bytes: Uint8Array | string): string;
  close(): void;
}

/** Deterministic bytes of a given length. */
export const pattern = (n: number, seed = 7) => Uint8Array.from({ length: n }, (_, i) => (i * 31 + seed) & 255);

export const PRINCIPAL = "principal@example.com";
export const HOST = "hub.test.ts.net";
export const REMOTE = "100.64.0.9";
export const SELF = "100.64.0.1";

/**
 * A door with made things pointed at `made` (or none), a scripted identity (the principal on device `node`,
 * or nobody), and a log that keeps every line. `req` sends one request as the named device.
 */
export function doorFor(made: ({ socket: string; mediaRoot: string } & Omit<MadeConfig, "socket" | "mediaRoot">) | null, o: { login?: string | null } = {}) {
  const lines: string[] = [];
  const stateDir = mkdtempSync(join(tmpdir(), "made-door-state-"));
  const door = createDoor({
    stateDir, principalLogin: PRINCIPAL, allowedHosts: [HOST], allowedOrigins: [`https://${HOST}`],
    identify: async (_ip, req) => (o.login === null ? null : { login: o.login ?? PRINCIPAL, node: req.headers.get("x-test-node") ?? "iPhone" }),
    isLocal: (ip) => ip === SELF, run: async () => ({ ok: true, text: "x" }), commit: "testsha", log: (l) => lines.push(l),
    ...(made ? { made } : {}),
  });
  const req = (path: string, init: RequestInit & { node?: string; from?: string } = {}) => {
    const headers = new Headers(init.headers);
    headers.set("host", HOST);
    if (init.node) headers.set("x-test-node", init.node);
    return door.handle(new Request(`http://${HOST}${path}`, { ...init, headers }), init.from ?? REMOTE);
  };
  return { door, req, lines, stateDir, close() { door.close(); rmSync(stateDir, { recursive: true, force: true }); } };
}

export function madeFixture(o: { videoBytes?: number; ask?: boolean } = {}): Fixture {
  const root = mkdtempSync(join(tmpdir(), "made-door-"));
  const objects = join(root, "objects"), records = join(root, "records");
  mkdirSync(objects, { mode: 0o700 }); mkdirSync(records, { mode: 0o700 });
  const put = (bytes: Uint8Array | string) => {
    const s = sha256(bytes);
    const path = objectPath(objects, s);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, bytes, { mode: 0o600 });
    return s;
  };
  const n = o.videoBytes ?? 10_000;
  const video = pattern(n);
  const half = Math.floor((n - 1000) / 2);
  const rendition: Part = {
    sha256: put(video), kind: "rendition", mime: "video/mp4", bytes: n, w: 1280, h: 720, ms: 4000,
    codecs: "avc1.64001f,mp4a.40.2", bandwidth: 2_000_000,
    segments: { init: [0, 1000], segs: [[1000, half, 2000], [1000 + half, n - 1000 - half, 2000]] },
  };
  const posterBytes = pattern(500, 3);
  const poster: Part = { sha256: put(posterBytes), kind: "poster", mime: "image/jpeg", bytes: 500, w: 1280, h: 720 };
  const body = "# The Iron Cowboy\n\nFifty Ironmans in fifty days.\n";
  const script = { sha256: put(body), bytes: Buffer.byteLength(body), body };
  const rec = MadeRecord.open(records, { now: () => Date.parse("2026-12-08T03:00:00.000Z") });
  rec.append({ ev: "piece", piece: PIECE, title: "The Iron Cowboy", series: null, template: false });
  rec.append({ ev: "version", piece: PIECE, role: "script", v: 1, text: { sha256: script.sha256, bytes: script.bytes, words: 8 } });
  rec.append({ ev: "facts", piece: PIECE, v: 1, facts: [] });
  rec.append({ ev: "version", piece: PIECE, role: "draft", v: 1, media: [rendition, poster] });
  if (o.ask !== false) rec.append({ ev: "ask", piece: PIECE, id: 1, ask: "watch", role: "draft", v: 1, verb: "render_final" });
  const socket = join(root, "door.sock");
  const sock = serveDoorSocket(socket, () => rec.index);
  return {
    root, objects, socket, rec, sock, video, rendition, poster, script, put,
    close() { sock.stop(); rec.close(); rmSync(root, { recursive: true, force: true }); },
  };
}
