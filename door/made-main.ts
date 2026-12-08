#!/usr/bin/env bun
/**
 * made-main.ts: hub-made's entry point (MEDIA-DESIGN § 7.2; INTEGRATION-TODO § A).
 *
 * It opens the record of made things and answers the door on a unix socket, one JSON request per line and one
 * JSON answer per line. The socket's whole behaviour is `doorRequest` (door/made-record.ts) over the record's
 * index: the door reads the record through here and nowhere else (M8), and nothing it sends can write to it.
 *
 *   HUB_MADE_SOCKET   the socket path; default /run/hub-made/door.sock
 *   HUB_MEDIA_ROOT    the media tree (records/ under it); default /srv/hub-media
 *
 * Rules (INTEGRATION-TODO § A): a request line is at most 4 KiB; a longer one is answered `bad_request` and the
 * connection is closed. A line that is not JSON, or not one of the five request shapes, is `bad_request`. At
 * most 8 connections are open at once; a ninth is closed at once. A connection idle for 30 s is closed. The
 * socket file is made 0600; on the hub the unit's root step widens it to 0660 for the door's group.
 *
 * Not here yet: the render listener on 8790 (INTEGRATION-TODO § E). It is tested through Listener.handle.
 */
import { chmodSync, lstatSync, rmSync } from "node:fs";
import { join } from "node:path";
import { doorRequest, MadeRecord, type Index } from "./made-record";

export const MADE_SOCKET_DEFAULT = "/run/hub-made/door.sock";
export const MADE_MEDIA_DEFAULT = "/srv/hub-media";
/** The longest request line, the most connections open at once, and how long one may sit idle. */
export const SOCKET_LINE_MAX = 4096;
export const SOCKET_CONNS_MAX = 8;
export const SOCKET_IDLE_S = 30;

const BAD = JSON.stringify({ ok: false, error: "bad_request" }) + "\n";

/**
 * Clears a socket left by a hub-made that died, and nothing else: a link or a plain file where the socket
 * should be is never removed or followed, and the start is refused.
 */
export function clearStaleSocket(path: string): void {
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (!st) return;
  if (!st.isSocket()) throw new Error("made-main: something that is not a socket is where the socket goes; refusing to start");
  rmSync(path);
}

interface Conn { buf: Uint8Array; out: Uint8Array[]; closing: boolean }

export interface DoorSocket { path: string; open(): number; stop(): void }

/** The door's socket over `index()`, read afresh for every request so an append is seen at once. */
export function serveDoorSocket(path: string, index: () => Index, o: { mode?: number } = {}): DoorSocket {
  clearStaleSocket(path);
  let open = 0;
  const enc = new TextEncoder();
  const dec = new TextDecoder("utf-8", { fatal: true });
  /** Writes what the kernel takes now and keeps the rest for `drain`: a 256 KiB view is never cut short. */
  const flush = (s: { write(b: Uint8Array): number; end(): void; data: Conn }) => {
    while (s.data.out.length) {
      const head = s.data.out[0]!;
      const n = s.write(head);
      if (n < head.length) { s.data.out[0] = head.subarray(Math.max(0, n)); return; }
      s.data.out.shift();
    }
    if (s.data.closing) s.end();
  };
  const listener = Bun.listen<Conn>({
    unix: path,
    socket: {
      open(s) {
        s.data = { buf: new Uint8Array(0), out: [], closing: false };
        if (++open > SOCKET_CONNS_MAX) { s.data.closing = true; s.end(); return; }
        s.timeout(SOCKET_IDLE_S);
      },
      data(s, chunk) {
        if (s.data.closing) return;
        const joined = new Uint8Array(s.data.buf.length + chunk.length);
        joined.set(s.data.buf); joined.set(chunk, s.data.buf.length);
        let start = 0, nl: number;
        while ((nl = joined.indexOf(0x0a, start)) >= 0) {
          const line = joined.subarray(start, nl);
          start = nl + 1;
          if (line.length > SOCKET_LINE_MAX) { s.data.out.push(enc.encode(BAD)); s.data.closing = true; flush(s); return; }
          let req: unknown = null;
          try { req = JSON.parse(dec.decode(line)); } catch { req = null; }
          // doorRequest refuses anything but the five shapes; it never throws on a request.
          s.data.out.push(enc.encode(JSON.stringify(doorRequest(index(), req)) + "\n"));
        }
        s.data.buf = joined.slice(start);
        if (s.data.buf.length > SOCKET_LINE_MAX) { s.data.out.push(enc.encode(BAD)); s.data.closing = true; }
        flush(s);
      },
      drain(s) { flush(s); },
      timeout(s) { s.end(); },
      close() { open--; },
      error() { /* the connection closes; the next request opens a new one */ },
    },
  });
  try { chmodSync(path, o.mode ?? 0o600); } catch (err) { listener.stop(true); throw err; }
  return {
    path,
    open: () => open,
    stop() {
      listener.stop(true);
      // Only the socket this process made: if something else now sits there, it is left alone.
      try { if (lstatSync(path, { throwIfNoEntry: false })?.isSocket()) rmSync(path); } catch { /* already gone */ }
    },
  };
}

if (import.meta.main) {
  const sockPath = process.env.HUB_MADE_SOCKET || MADE_SOCKET_DEFAULT;
  const root = process.env.HUB_MEDIA_ROOT || MADE_MEDIA_DEFAULT;
  let record: MadeRecord;
  try { record = MadeRecord.open(join(root, "records")); }
  catch (err) { console.error(`[hub-made] the record would not open: ${(err as Error).message}`); process.exit(1); }
  // A refused line or a repaired tail is a fact to raise before serving (INTEGRATION-TODO § A); the counts only.
  if (record.report.refused > 0 || record.report.tail !== "none") console.error(`[hub-made] record opened with ${record.report.refused} refused lines, tail ${record.report.tail}`);
  let sock: DoorSocket;
  try { sock = serveDoorSocket(sockPath, () => record.index); }
  catch (err) { record.close(); console.error(`[hub-made] ${(err as Error).message}`); process.exit(1); }
  const stop = () => { sock.stop(); record.close(); process.exit(0); };
  process.on("SIGTERM", stop); process.on("SIGINT", stop);
  console.log(`[hub-made] answering the door; ${Object.keys(record.index.pieces).length} pieces`);
}
