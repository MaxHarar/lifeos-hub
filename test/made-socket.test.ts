/**
 * hub-made's door socket and the door's client (INTEGRATION-TODO § A; build step 1.3's socket, step 2's client).
 * Every op answers exactly what `doorRequest` answers; a long line, a non-JSON line and a ninth connection are
 * refused; nothing is left behind; the client gives up on silence, on a long answer and on no socket at all.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearStaleSocket, serveDoorSocket, SOCKET_CONNS_MAX } from "../door/made-main";
import { ANSWER_MAX, madeAsk } from "../door/made";
import { doorRequest } from "../door/made-record";
import { madeFixture, PIECE, type Fixture } from "./made-door-fixture";

/** One raw line to the socket and every byte that comes back until it closes or 500 ms pass. */
async function raw(socket: string, line: string | Uint8Array): Promise<{ text: string; closed: boolean }> {
  return new Promise((resolve) => {
    let text = "", closed = false;
    const done = () => resolve({ text, closed });
    const t = setTimeout(done, 500);
    Bun.connect({ unix: socket, socket: {
      open(s) { s.write(line); },
      data(_s, c) { text += new TextDecoder().decode(c); },
      close() { closed = true; clearTimeout(t); done(); },
    } });
  });
}

let fx: Fixture | null = null;
afterEach(() => { fx?.close(); fx = null; });

describe("hub-made's door socket", () => {
  test("each op answers exactly doorRequest over the record's index", async () => {
    fx = madeFixture();
    const reqs = [
      { op: "active", day_start: "2026-12-08T05:00:00.000Z" },
      { op: "view", piece: PIECE },
      { op: "live", sha256: fx.rendition.sha256 },
      { op: "live", sha256: "0".repeat(64) },
      { op: "text", piece: PIECE, sha256: fx.script.sha256 },
      { op: "text", piece: PIECE, sha256: fx.rendition.sha256 },
      { op: "post", piece: PIECE, v: 1 },
      { op: "view", piece: "01JF8Z0000000000000000NONE".replace("O", "0") },
    ] as const;
    for (const r of reqs) expect(await madeAsk(fx.socket, r as never)).toEqual(JSON.parse(JSON.stringify(doorRequest(fx.rec.index, r))));
    // An append is seen by the next request: the socket reads the index afresh.
    fx.rec.append({ ev: "settle", piece: PIECE, id: 1, closing: "decided", device: "iPhone" });
    const after = await madeAsk(fx.socket, { op: "live", sha256: fx.rendition.sha256 });
    expect(after).toEqual({ ok: false, error: "not_live" });
  });

  test("a non-JSON line and an unknown op are bad_request, and the connection stays open for the next line", async () => {
    fx = madeFixture();
    const r = await raw(fx.socket, "not json\n{\"op\":\"drop\",\"piece\":\"x\"}\n");
    expect(r.text).toBe('{"ok":false,"error":"bad_request"}\n{"ok":false,"error":"bad_request"}\n');
    expect(r.closed).toBe(false);
  });

  test("a line over 4 KiB is answered bad_request and the connection is closed, with or without its newline", async () => {
    fx = madeFixture();
    const long = JSON.stringify({ op: "view", piece: "x".repeat(5 * 1024) });
    for (const line of [long + "\n", long]) {
      const r = await raw(fx.socket, line);
      expect(r.text).toBe('{"ok":false,"error":"bad_request"}\n');
      expect(r.closed).toBe(true);
    }
  });

  test("a line that is not UTF-8 is bad_request", async () => {
    fx = madeFixture();
    const r = await raw(fx.socket, Uint8Array.from([0xff, 0xfe, 0x7b, 0x7d, 0x0a]));
    expect(r.text).toBe('{"ok":false,"error":"bad_request"}\n');
  });

  test("a ninth connection is closed at once while eight are open", async () => {
    fx = madeFixture();
    const held: Array<{ end(): void }> = [];
    for (let k = 0; k < SOCKET_CONNS_MAX; k++) held.push(await Bun.connect({ unix: fx.socket, socket: { data() {} } }));
    await Bun.sleep(30);
    expect(fx.sock.open()).toBe(SOCKET_CONNS_MAX);
    const ninth = await raw(fx.socket, JSON.stringify({ op: "view", piece: PIECE }) + "\n");
    expect(ninth.closed).toBe(true);
    expect(ninth.text).toBe("");
    for (const h of held) h.end();
    await Bun.sleep(30);
    // With the eight gone, a request is answered again.
    expect(await madeAsk(fx.socket, { op: "view", piece: PIECE })).toMatchObject({ ok: true });
  });

  test("a view far larger than one socket write arrives whole", async () => {
    fx = madeFixture();
    // 60 facts of 280 characters make a view of about 40 KiB; the answer must come back as one parsed line.
    const facts = Array.from({ length: 60 }, (_, k) => ({ n: k + 1, claim: "c".repeat(280), verdict: "supported" as const, host: "example.com", year: "2020", quote: "q".repeat(280), checkable: true }));
    fx.rec.append({ ev: "version", piece: PIECE, role: "script", v: 2, text: { sha256: fx.put("v2 body"), bytes: 7, words: 2 } });
    fx.rec.append({ ev: "facts", piece: PIECE, v: 2, facts });
    const a = await madeAsk(fx.socket, { op: "view", piece: PIECE }) as { ok: boolean; view: { facts: unknown[] } };
    expect(a.ok).toBe(true);
    expect(a.view.facts.length).toBe(60);
  });

  test("stop leaves no socket file; a stale socket is cleared, but a plain file or a link where the socket goes refuses the start", () => {
    fx = madeFixture();
    fx.sock.stop();
    expect(existsSync(fx.socket)).toBe(false);
    // A socket left by a process that died is cleared and served again.
    const again = serveDoorSocket(fx.socket, () => fx!.rec.index);
    again.stop();
    const dir = mkdtempSync(join(tmpdir(), "made-sock-"));
    try {
      const file = join(dir, "door.sock");
      writeFileSync(file, "not a socket");
      expect(() => clearStaleSocket(file)).toThrow(/not a socket/);
      expect(existsSync(file)).toBe(true);
      const link = join(dir, "link.sock");
      symlinkSync(fx.socket, link);
      expect(() => clearStaleSocket(link)).toThrow(/not a socket/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

describe("the door's client (madeAsk)", () => {
  test("no socket: null, quickly", async () => {
    const t0 = Date.now();
    expect(await madeAsk(join(tmpdir(), "no-such-made.sock"), { op: "view", piece: PIECE })).toBeNull();
    expect(Date.now() - t0).toBeLessThan(1000);
  });

  test("a socket that never answers: null at the timeout", async () => {
    const dir = mkdtempSync(join(tmpdir(), "made-mute-"));
    const path = join(dir, "s.sock");
    const mute = Bun.listen({ unix: path, socket: { data() {} } });
    try {
      const t0 = Date.now();
      expect(await madeAsk(path, { op: "view", piece: PIECE }, 200)).toBeNull();
      expect(Date.now() - t0).toBeGreaterThanOrEqual(190);
      expect(Date.now() - t0).toBeLessThan(1500);
    } finally { mute.stop(true); rmSync(dir, { recursive: true, force: true }); }
  });

  test("an answer over 512 KiB, and an answer that is not JSON, are null", async () => {
    const dir = mkdtempSync(join(tmpdir(), "made-big-"));
    const path = join(dir, "s.sock");
    let reply = "";
    // Writes the whole reply, across as many writes as the socket takes, so the client sees every byte.
    const pump = (s: { data: { rest: Uint8Array }; write(b: Uint8Array): number }) => { while (s.data?.rest.length) { const n = s.write(s.data.rest); if (n <= 0) return; s.data.rest = s.data.rest.subarray(n); } };
    const big = Bun.listen<{ rest: Uint8Array }>({ unix: path, socket: {
      data(s) { s.data = { rest: new TextEncoder().encode(reply) }; pump(s); },
      drain(s) { pump(s); },
    } });
    try {
      reply = JSON.stringify({ ok: true, rows: ["x".repeat(ANSWER_MAX)] }) + "\n";
      // With a long timeout, the cap is what ends it: null at once, not at the timeout.
      const t0 = Date.now();
      expect(await madeAsk(path, { op: "active", day_start: "2026-12-08T05:00:00.000Z" }, 10_000)).toBeNull();
      expect(Date.now() - t0).toBeLessThan(1500);
      // Just under the cap, the same answer is read whole: the cap, not the transport, refused the first.
      reply = JSON.stringify({ ok: true, rows: ["x".repeat(ANSWER_MAX - 64)] }) + "\n";
      expect(await madeAsk(path, { op: "active", day_start: "2026-12-08T05:00:00.000Z" }, 10_000)).toMatchObject({ ok: true });
      reply = "{ok:\n";
      expect(await madeAsk(path, { op: "active", day_start: "2026-12-08T05:00:00.000Z" })).toBeNull();
    } finally { big.stop(true); rmSync(dir, { recursive: true, force: true }); }
  });
});
