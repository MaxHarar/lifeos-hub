/**
 * Serving bytes (MEDIA-DESIGN § 5.2, § 6.2, § 9 M27; build step 2.2): live hashes only, the path from the hash
 * alone, the one Range grammar with a hand-written 206, every header, HEAD, two streams per device, and
 * playlists built from the record's numbers.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { lstatSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { objectPath } from "../door/made-ingest";
import { mediaPlaylist, multivariant } from "../door/made";
import { serveDoor } from "../door/door";
import { doorFor, HOST, madeFixture, PIECE, type Fixture } from "./made-door-fixture";

let fx: Fixture | null = null;
const closers: Array<() => void> = [];
afterEach(() => { for (const c of closers.splice(0)) c(); fx?.close(); fx = null; });
function setup(o: Parameters<typeof madeFixture>[0] = {}) {
  fx = madeFixture(o);
  const d = doorFor({ socket: fx.socket, mediaRoot: fx.root });
  closers.push(d.close);
  return { fx, d };
}
const SAFE = {
  "x-content-type-options": "nosniff",
  "cache-control": "no-store",
  "cross-origin-resource-policy": "same-origin",
  "content-security-policy": "default-src 'none'; sandbox",
  "x-frame-options": "DENY",
};
const headersOf = (r: Response) => Object.fromEntries(r.headers.entries());
const bytes = async (r: Response) => new Uint8Array(await r.arrayBuffer());

describe("GET and HEAD /media/<sha>", () => {
  test("the whole file: 200, every header, no content-disposition, the exact bytes", async () => {
    const { fx, d } = setup();
    const r = await d.req(`/media/${fx.rendition.sha256}`);
    expect(r.status).toBe(200);
    expect(headersOf(r)).toEqual({ ...SAFE, "accept-ranges": "bytes", "content-type": "video/mp4", "content-length": "10000" });
    expect(await bytes(r)).toEqual(fx.video);
    const poster = await d.req(`/media/${fx.poster.sha256}`);
    expect(poster.headers.get("content-type")).toBe("image/jpeg");
    expect((await bytes(poster)).length).toBe(500);
  });

  test("one range: a hand-written 206 with content-range, for a start-end, an open end and a suffix; If-Range is ignored", async () => {
    const { fx, d } = setup();
    const cases: Array<[string, number, number]> = [["bytes=0-99", 0, 99], ["bytes=9000-", 9000, 9999], ["bytes=-100", 9900, 9999], ["bytes=5000-99999", 5000, 9999], ["bytes=0-0", 0, 0]];
    for (const [h, a, b] of cases) {
      const r = await d.req(`/media/${fx.rendition.sha256}`, { headers: { range: h, "if-range": "\"stale-etag\"" } });
      expect(r.status).toBe(206);
      expect(r.headers.get("content-range")).toBe(`bytes ${a}-${b}/10000`);
      expect(r.headers.get("content-length")).toBe(String(b - a + 1));
      expect(r.headers.get("content-security-policy")).toBe(SAFE["content-security-policy"]);
      expect(await bytes(r)).toEqual(fx.video.slice(a, b + 1));
    }
  });

  test("the range grammar: bytes=-0, two ranges, a start past the end, a reversed range and anything else are 416 with bytes */size", async () => {
    const { fx, d } = setup();
    for (const h of ["bytes=-0", "bytes=0-1,5-6", "bytes=10000-", "bytes=10-5", "bytes=abc", "items=0-1", "bytes=-", "bytes= 0-1", "bytes=0-1;x", "bytes=1234567890123456-"]) {
      const r = await d.req(`/media/${fx.rendition.sha256}`, { headers: { range: h } });
      expect(r.status).toBe(416);
      expect(r.headers.get("content-range")).toBe("bytes */10000");
      expect(r.headers.get("x-frame-options")).toBe("DENY");
      expect((await bytes(r)).length).toBe(0);
    }
  });

  test("HEAD says what GET would, with no body", async () => {
    const { fx, d } = setup();
    const r = await d.req(`/media/${fx.rendition.sha256}`, { method: "HEAD" });
    expect(r.status).toBe(200);
    expect(r.headers.get("content-length")).toBe("10000");
    expect(r.headers.get("accept-ranges")).toBe("bytes");
    expect((await bytes(r)).length).toBe(0);
    const p = await d.req(`/media/${fx.rendition.sha256}`, { method: "HEAD", headers: { range: "bytes=10-19" } });
    expect(p.status).toBe(206);
    expect(p.headers.get("content-range")).toBe("bytes 10-19/10000");
    expect((await d.req(`/media/${fx.rendition.sha256}`, { method: "POST" })).status).toBe(405);
  });

  test("live hashes only: an unknown hash, a hash the record holds but does not show, and every hash once the ask settles are 404", async () => {
    const { fx, d } = setup();
    expect((await d.req(`/media/${"0".repeat(64)}`)).status).toBe(404);
    // The script's text object exists on disk, but is not media of the version shown.
    expect((await d.req(`/media/${fx.script.sha256}`)).status).toBe(404);
    expect((await d.req(`/media/${fx.rendition.sha256}`)).status).toBe(200);
    fx.rec.append({ ev: "settle", piece: PIECE, id: 1, closing: "decided", device: "iPhone" });
    for (const s of [fx.rendition.sha256, fx.poster.sha256]) expect((await d.req(`/media/${s}`)).status).toBe(404);
    expect((await d.req(`/hls/${fx.rendition.sha256}.m3u8`)).status).toBe(404);
  });

  test("the path is the hash alone: anything but 64 lowercase hex is no route; a link or a wrong-sized file in the object's place is 404", async () => {
    const { fx, d } = setup();
    for (const p of [`/media/${fx.rendition.sha256.toUpperCase()}`, `/media/${fx.rendition.sha256}0`, `/media/${fx.rendition.sha256.slice(1)}`, `/media/${fx.rendition.sha256}.mp4`, `/media/${fx.rendition.sha256}%2f..`, `/media/..%2f${fx.rendition.sha256}`]) {
      const r = await d.req(p);
      expect(r.status).toBe(404);
      expect((await r.json()).error.code).toBe("no_such_route");
    }
    const path = objectPath(fx.objects, fx.rendition.sha256);
    rmSync(path);
    expect((await d.req(`/media/${fx.rendition.sha256}`)).status).toBe(404);
    symlinkSync(objectPath(fx.objects, fx.poster.sha256), path);
    expect((await d.req(`/media/${fx.rendition.sha256}`)).status).toBe(404);
    rmSync(path);
    writeFileSync(path, fx.video.slice(0, 9999));
    expect((await d.req(`/media/${fx.rendition.sha256}`)).status).toBe(404);
    // A link whose own size (its target's length) equals the record's 500 bytes: only the plain-file check refuses it.
    const poster = objectPath(fx.objects, fx.poster.sha256);
    writeFileSync(join(dirname(poster), "decoy1"), "x".repeat(500));
    rmSync(poster);
    symlinkSync("./".repeat(247) + "decoy1", poster);
    expect(lstatSync(poster).size).toBe(500);
    expect((await d.req(`/media/${fx.poster.sha256}`)).status).toBe(404);
  });

  test("at most two streams to one device at a time; another device is not counted against it; a finished or cancelled stream frees its slot", async () => {
    const { fx, d } = setup();
    const url = `/media/${fx.rendition.sha256}`;
    const a = await d.req(url, { node: "iPhone" }), b = await d.req(url, { node: "iPhone" });
    expect([a.status, b.status]).toEqual([200, 200]);
    const c = await d.req(url, { node: "iPhone" });
    expect(c.status).toBe(429);
    expect((await c.json()).error.code).toBe("too_many_streams");
    expect((await d.req(url, { node: "Mac" })).status).toBe(200);
    // HEAD reads no body and takes no slot.
    expect((await d.req(url, { node: "iPhone", method: "HEAD" })).status).toBe(200);
    await bytes(a);
    const e = await d.req(url, { node: "iPhone" });
    expect(e.status).toBe(200);
    await b.body!.cancel();
    expect((await d.req(url, { node: "iPhone" })).status).toBe(200);
  });

  test("a body is streamed, not read whole first: a 64 MB object answers before any of it is read", async () => {
    const { fx, d } = setup({ videoBytes: 64 * 1024 * 1024 });
    const before = process.memoryUsage().rss;
    const r = await d.req(`/media/${fx.rendition.sha256}`);
    const reader = r.body!.getReader();
    const first = await reader.read();
    expect(first.done).toBe(false);
    expect(first.value!.length).toBeLessThan(8 * 1024 * 1024);
    expect(process.memoryUsage().rss - before).toBeLessThan(48 * 1024 * 1024);
    await reader.cancel();
  });
});

describe("over a real socket (serveDoor)", () => {
  test("HEAD carries content-length and no body, a range arrives exactly, and a dropped connection frees its stream slot", async () => {
    const { fx, d } = setup({ videoBytes: 4 * 1024 * 1024 });
    const srv = serveDoor(d.door, { hostname: "127.0.0.1", port: 0 });
    closers.push(() => srv.stop(true));
    const url = `http://127.0.0.1:${srv.port}/media/${fx.rendition.sha256}`;
    const headers = { host: HOST };
    const head = await fetch(url, { method: "HEAD", headers });
    expect(head.status).toBe(200);
    expect(head.headers.get("content-length")).toBe(String(4 * 1024 * 1024));
    expect(head.headers.get("x-content-type-options")).toBe("nosniff");
    const part = await fetch(url, { headers: { ...headers, range: "bytes=100-199" } });
    expect(part.status).toBe(206);
    expect(part.headers.get("content-range")).toBe(`bytes 100-199/${4 * 1024 * 1024}`);
    expect(await bytes(part)).toEqual(fx.video.slice(100, 200));
    // Two bodies opened and abandoned mid-stream: once their connections close, the device can stream again.
    for (let k = 0; k < 2; k++) {
      const ac = new AbortController();
      const r = await fetch(url, { headers, signal: ac.signal });
      const reader = r.body!.getReader();
      await reader.read();
      ac.abort();
    }
    let freed = false;
    for (let k = 0; k < 50 && !freed; k++) { await Bun.sleep(20); freed = (d.door.made?.streams().size ?? 0) === 0; }
    expect(freed).toBe(true);
    const again = await fetch(url, { headers });
    expect(again.status).toBe(200);
    expect((await bytes(again)).length).toBe(4 * 1024 * 1024);
  });
});

describe("playlists (/hls)", () => {
  test("the multivariant playlist names each rendition from the record's numbers, relative to its own address", async () => {
    const { fx, d } = setup();
    const r = await d.req(`/hls/${fx.rendition.sha256}.m3u8`);
    expect(r.status).toBe(200);
    expect(headersOf(r)).toMatchObject({ ...SAFE, "content-type": "application/vnd.apple.mpegurl" });
    expect(await r.text()).toBe([
      "#EXTM3U", "#EXT-X-VERSION:7", "#EXT-X-INDEPENDENT-SEGMENTS",
      `#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720,CODECS="avc1.64001f,mp4a.40.2"`,
      `${fx.rendition.sha256}/media.m3u8`, "",
    ].join("\n"));
  });

  test("the media playlist is the init range, then each fragment as a byte range of /media/<sha>, and the end", async () => {
    const { fx, d } = setup();
    const r = await d.req(`/hls/${fx.rendition.sha256}/media.m3u8`);
    expect(r.status).toBe(200);
    const uri = `/media/${fx.rendition.sha256}`;
    expect(await r.text()).toBe([
      "#EXTM3U", "#EXT-X-VERSION:7", "#EXT-X-TARGETDURATION:2", "#EXT-X-MEDIA-SEQUENCE:0", "#EXT-X-PLAYLIST-TYPE:VOD", "#EXT-X-INDEPENDENT-SEGMENTS",
      `#EXT-X-MAP:URI="${uri}",BYTERANGE="1000@0"`,
      "#EXTINF:2.000,", "#EXT-X-BYTERANGE:4500@1000", uri,
      "#EXTINF:2.000,", "#EXT-X-BYTERANGE:4500@5500", uri,
      "#EXT-X-ENDLIST", "",
    ].join("\n"));
    // Every URI line in either playlist is a hash route the loader's check accepts (§ 5.4 rule 5).
    const multi = await (await d.req(`/hls/${fx.rendition.sha256}.m3u8`)).text();
    const lines = [...(await (await d.req(`/hls/${fx.rendition.sha256}/media.m3u8`)).text()).split("\n"), ...multi.split("\n")].filter((l) => l && !l.startsWith("#"));
    for (const l of lines) expect(l).toMatch(/^(?:[0-9a-f]{64}\/media\.m3u8|\/media\/[0-9a-f]{64})$/);
  });

  test("a poster's hash, an unknown hash, and HEAD", async () => {
    const { fx, d } = setup();
    expect((await d.req(`/hls/${fx.poster.sha256}.m3u8`)).status).toBe(404);
    expect((await d.req(`/hls/${fx.poster.sha256}/media.m3u8`)).status).toBe(404);
    expect((await d.req(`/hls/${"0".repeat(64)}.m3u8`)).status).toBe(404);
    const h = await d.req(`/hls/${fx.rendition.sha256}.m3u8`, { method: "HEAD" });
    expect(h.status).toBe(200);
    expect(Number(h.headers.get("content-length"))).toBeGreaterThan(0);
    expect((await bytes(h)).length).toBe(0);
  });

  test("a final's 540p rendition plays from its own media playlist but never stands for the version", () => {
    const full = { sha256: "a".repeat(64), kind: "rendition" as const, mime: "video/mp4" as const, bytes: 100, w: 1920, h: 1080, ms: 2000, codecs: "avc1.640028,mp4a.40.2", bandwidth: 6_000_000, segments: { init: [0, 10] as [number, number], segs: [[10, 90, 2000]] as Array<[number, number, number]> } };
    const low = { ...full, sha256: "b".repeat(64), w: 960, h: 540, bandwidth: 1_500_000 };
    const m = multivariant([full, low]);
    expect(m.split("\n").filter((l) => l && !l.startsWith("#"))).toEqual([`${"a".repeat(64)}/media.m3u8`, `${"b".repeat(64)}/media.m3u8`]);
    expect(mediaPlaylist(low)).toContain(`/media/${"b".repeat(64)}`);
    // A codecs string that could close the quote never reaches a playlist: the reader refuses it first.
    expect(() => multivariant([{ ...full, codecs: undefined }])).toThrow();
  });
});
