#!/usr/bin/env bun
/**
 * idle.ts: wait until a door has no run in progress, so a restart never cuts one off (ISA ISC-90).
 *
 *   bun idle.ts --url http://<ip>:<port>/health --host <ip>:<port> --timeout <seconds>
 *
 * Deploy calls this before restarting either door, and the certificate renewal before restarting the
 * main one. A door that does not answer is not running anything, so it counts as idle.
 * EXIT: 0 idle or not answering · 3 still busy when the time ran out · 1 bad arguments
 */

export type IdleOutcome = "idle" | "down" | "busy";

export interface IdleOptions {
  url: string;
  /** The Host header the door accepts; its host allowlist refuses any other name. */
  host: string;
  timeoutMs: number;
  intervalMs?: number;
  fetchFn?: (url: string, init: RequestInit) => Promise<Response>;
  now?: () => number;
  sleep?: (ms: number) => Promise<unknown>;
}

export async function waitUntilIdle(o: IdleOptions): Promise<IdleOutcome> {
  const now = o.now ?? Date.now, sleep = o.sleep ?? Bun.sleep, fetchFn = o.fetchFn ?? fetch;
  const end = now() + o.timeoutMs;
  for (;;) {
    let res: Response;
    try { res = await fetchFn(o.url, { headers: { host: o.host }, signal: AbortSignal.timeout(5000) }); }
    catch { return "down"; }
    // A door that answers but will not say (a refusal, a body that is not health) may be busy: keep waiting.
    let busy = true;
    if (res.ok) {
      try {
        const h = (await res.json()) as { busy?: unknown; queued?: unknown };
        busy = h.busy === true || (typeof h.queued === "number" && h.queued > 0);
      } catch { busy = true; }
    }
    if (!busy) return "idle";
    if (now() >= end) return "busy";
    await sleep(o.intervalMs ?? 2000);
  }
}

if (import.meta.main) {
  const arg = (k: string) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : undefined; };
  const url = arg("--url"), host = arg("--host"), timeout = Number(arg("--timeout") ?? "600");
  if (!url || !host || !Number.isFinite(timeout) || timeout < 0) { console.error("usage: idle.ts --url <health-url> --host <host:port> --timeout <seconds>"); process.exit(1); }
  const outcome = await waitUntilIdle({ url, host, timeoutMs: timeout * 1000 });
  console.log(`[idle] ${host}: ${outcome}`);
  process.exit(outcome === "busy" ? 3 : 0);
}
