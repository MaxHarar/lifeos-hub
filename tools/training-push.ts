#!/usr/bin/env bun
/**
 * training-push.ts: the Mac sends Garmin's training readings to the hub's door (ISA F10, build step 6, D2).
 *
 *   bun HUB/tools/training-push.ts [--dry-run] [--days N] [--plist]
 *
 * Reads the newest N Garmin day files (14 by default, at most 400) from the Mac's Garmin folder, cuts each
 * one down with the door's own `compactDay` (one allow-list on both machines, ISC-122), and posts them to
 * `POST /training/health` as already compacted days. The door checks each day again field by field and
 * merges them into what it holds by day, so a push of two weeks never erases the season before it.
 *
 * Only training readings leave the Mac: sleep, HRV (with Garmin's balanced band for the night), resting heart
 * rate, body battery, weight, VO2 max and a summary of each activity. Conditions, medications, notes,
 * intraday samples, FIT files and the raw Garmin answers never do: `compactDay` keeps a fixed list of fields
 * and drops the rest, and the door drops anything else again.
 *
 * One more thing travels, beside the days: `fetched_at`, the newest time the Mac fetched those days from Garmin. It
 * is a timestamp, not a reading, and lets the hub say how old Garmin's data is rather than how old the push is.
 *
 * --dry-run reads and compacts, then prints field names and counts only: no reading's value is printed.
 * --plist prints the launchd job (com.lifeos.hubtrainingpush, hourly at :20) built from this Mac's own paths.
 *   It is printed, never installed: loading it is the owner's step (see the build notes).
 *
 * The hub is found the way the terminal client finds it: this Mac's own tailnet device named hub, by its DNS name,
 * owner and address range (cli/hub.ts). No address is written here. If Tailscale is off or the hub is not there,
 * nothing is sent. HUB_URL overrides that only with an https address, this machine itself (a test door), or the
 * http address of that same verified hub; any other http address is refused before a request is made, because
 * readings would cross a network in the clear to a machine nobody checked. The door answers only this Mac's own
 * tailnet identity. The session token is asked for on each run and never stored. The Garmin
 * folder is HUB_GARMIN_DIR, else <LIFEOS_DIR>/USER/HEALTH/DATA/garmin.
 * EXIT: 0 sent (or a dry run) · 1 the hub could not be reached or refused, or no day could be read · 2 bad arguments
 */
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { findDoor, readTailnet, type Tailnet } from "../cli/hub";
import { compactDay, DAY_RE, HEALTH_KEEP_DAYS, type HealthDay } from "../door/training";

export const DEFAULT_DAYS = 14;
/** A Garmin day file is 3 to 20 KB; anything far past that is not one. */
export const MAX_DAY_BYTES = 2_000_000;
const DAY_FILE_RE = /^(\d{4}-\d{2}-\d{2})\.json$/;
export const LABEL = "com.lifeos.hubtrainingpush";
/** A few minutes after com.lifeos.healthpush (:15), which runs after the hourly Garmin pull. */
export const PLIST_MINUTE = 20;

export const lifeosDir = (env: Record<string, string | undefined> = process.env): string =>
  env.LIFEOS_DIR ?? join(env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"), "LIFEOS");
export const garminDir = (env: Record<string, string | undefined> = process.env): string =>
  env.HUB_GARMIN_DIR ?? join(lifeosDir(env), "USER", "HEALTH", "DATA", "garmin");
const LOOPBACK: ReadonlySet<string> = new Set(["127.0.0.1", "localhost", "[::1]"]);
/**
 * Where the readings go, or the one-line reason they go nowhere. With no HUB_URL it is the verified hub on the
 * tailnet. A HUB_URL must be https, this machine, or plain http to that same verified hub's address.
 */
export function hubBase(env: Record<string, string | undefined> = process.env, tailnet: () => Tailnet | null = readTailnet): { base: string } | { problem: string } {
  if (!env.HUB_URL) return findDoor(env, tailnet);
  let u: URL;
  try { u = new URL(env.HUB_URL); } catch { return { problem: "HUB_URL is not a URL" }; }
  if (u.username || u.password) return { problem: "HUB_URL must not carry a user name or password" };
  const base = env.HUB_URL.replace(/\/+$/, "");
  if (u.protocol === "https:") return { base };
  if (u.protocol !== "http:") return { problem: "HUB_URL must be an http or https address" };
  if (LOOPBACK.has(u.hostname)) return { base };
  const t = tailnet();
  if (t?.running && t.hub && t.hub.ip === u.hostname) return { base };
  return { problem: "HUB_URL is plain http to an address that is not this Mac's verified hub on the tailnet; nothing sent" };
}

/** The newest `n` day files in the folder by their name (YYYY-MM-DD.json), oldest first. Nothing else in the folder is read. */
export function newestDayFiles(dir: string, n: number): string[] {
  return readdirSync(dir).filter((f) => DAY_FILE_RE.test(f) && DAY_RE.test(f.slice(0, 10))).sort().slice(-n);
}

/**
 * `fetched_at` is the newest Garmin fetch time among the day files read (each file's top-level `fetched_at`, which
 * the Mac's Garmin pull writes), as an ISO UTC timestamp, or null when none of them carries one. It is metadata,
 * not a reading: the door shows its age, so a failing Garmin pull reads as old even though the push is fresh.
 */
export interface Read { days: HealthDay[]; skipped: Array<{ day: string; why: string }>; fetched_at: string | null }

/** A day file's own fetch time in milliseconds, or null when it has none that parses. */
function fetchedMs(raw: unknown): number | null {
  const v = typeof raw === "object" && raw !== null ? (raw as { fetched_at?: unknown }).fetched_at : undefined;
  if (typeof v !== "string") return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
}

/** Each named day file read and compacted. A day that cannot be read is skipped and named; the rest still go. */
export function readDays(dir: string, files: string[]): Read {
  const out: Read = { days: [], skipped: [], fetched_at: null };
  let newest: number | null = null;
  for (const f of files) {
    const day = f.slice(0, 10);
    const skip = (why: string) => out.skipped.push({ day, why });
    let st;
    try { st = lstatSync(join(dir, f)); } catch { skip("could not be opened"); continue; }
    if (!st.isFile()) { skip("is not a plain file"); continue; }
    if (st.size > MAX_DAY_BYTES) { skip("is too large to be a Garmin day"); continue; }
    let raw: unknown;
    try { raw = JSON.parse(readFileSync(join(dir, f), "utf8")); } catch { skip("is not valid JSON"); continue; }
    const c = compactDay(day, raw);
    if (!c) { skip("holds no Garmin day"); continue; }
    out.days.push(c);
    const t = fetchedMs(raw);
    if (t !== null && (newest === null || t > newest)) newest = t;
  }
  out.fetched_at = newest === null ? null : new Date(newest).toISOString();
  return out;
}

/**
 * What is posted: days the Mac already compacted, which the door checks as compacted days, and the newest Garmin
 * fetch time when one is known. Nothing else rides at the top level (ISC-122).
 */
export const payloadOf = (r: Pick<Read, "days" | "fetched_at">) => ({ compact: true as const, days: r.days, ...(r.fetched_at ? { fetched_at: r.fetched_at } : {}) });

/** The dry run's report: counts and field names (the payload's own top-level ones too), never a reading's value or the fetch time. */
export function describe(r: Read): { days: number; activities: number; payload_fields: string[]; fields: string[]; activity_fields: string[]; skipped: Read["skipped"] } {
  const fields = new Set<string>(), activityFields = new Set<string>();
  let activities = 0;
  for (const d of r.days) {
    for (const k of Object.keys(d)) if (k !== "activities") fields.add(k);
    for (const a of d.activities) { activities++; for (const k of Object.keys(a)) activityFields.add(k); }
  }
  return { days: r.days.length, activities, payload_fields: Object.keys(payloadOf(r)).sort(), fields: [...fields].sort(), activity_fields: [...activityFields].sort(), skipped: r.skipped };
}

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

/** Ask the door for this session's token, then post the days and the Garmin fetch time. The door's answer: days taken, days now kept. */
export async function push(hub: string, read: Pick<Read, "days" | "fetched_at">, f: Fetch = fetch): Promise<{ days: number; kept: number }> {
  const s = await f(`${hub}/session`, { signal: AbortSignal.timeout(15_000) });
  if (!s.ok) throw new Error(`the hub answered ${s.status} to /session`);
  const token = ((await s.json()) as { token?: unknown }).token;
  if (typeof token !== "string" || !token) throw new Error("the hub gave no session token");
  const r = await f(`${hub}/training/health`, { method: "POST", headers: { "content-type": "application/json", "x-hub-token": token }, body: JSON.stringify(payloadOf(read)), signal: AbortSignal.timeout(30_000) });
  if (!r.ok) throw new Error(`the hub answered ${r.status} to /training/health`);
  const a = (await r.json()) as { days?: unknown; kept?: unknown };
  // A door older than the merge (it answers without `kept`) replaces its file with what it is sent: say so plainly.
  if (typeof a.days !== "number" || typeof a.kept !== "number") throw new Error("the hub's door is older than this push (no merge by day); deploy the door first");
  return { days: a.days, kept: a.kept };
}

const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
/** The launchd job, from this Mac's paths: bun, this tool, a log outside the repo. Printed for review, never installed here. */
export function plistFor(o: { bun: string; script: string; home: string; minute?: number; tailscale?: string | null }): string {
  const log = join(o.home, ".local", "state", "lifeos", "hubtrainingpush.log");
  // launchd gives a job a bare PATH, so the tailscale command the hub is found with is named in full.
  const env = o.tailscale ? `\n  <key>EnvironmentVariables</key><dict><key>HUB_TAILSCALE_BIN</key><string>${xml(o.tailscale)}</string></dict>` : "";
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xml(o.bun)}</string>
    <string>${xml(o.script)}</string>
  </array>
  <key>WorkingDirectory</key><string>${xml(join(o.home, ".claude"))}</string>${env}
  <key>StartCalendarInterval</key><dict><key>Minute</key><integer>${o.minute ?? PLIST_MINUTE}</integer></dict>
  <key>StandardOutPath</key><string>${xml(log)}</string>
  <key>StandardErrorPath</key><string>${xml(log)}</string>
</dict>
</plist>
`;
}

/** Arguments to a plan, or the reason they are wrong, in words. */
export function parseArgs(argv: string[]): { dry: boolean; plist: boolean; days: number } | { error: string } {
  let dry = false, plist = false, days = DEFAULT_DAYS;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--dry-run") dry = true;
    else if (a === "--plist") plist = true;
    else if (a === "--days") {
      const n = Number(argv[++i]);
      if (!Number.isInteger(n) || n < 1 || n > HEALTH_KEEP_DAYS) return { error: `--days takes a whole number from 1 to ${HEALTH_KEEP_DAYS}.` };
      days = n;
    } else return { error: `Unknown argument: ${a}. Use --dry-run, --days N or --plist.` };
  }
  return { dry, plist, days };
}

if (import.meta.main) {
  const args = parseArgs(process.argv.slice(2));
  if ("error" in args) { console.error(`[training-push] ${args.error}`); process.exit(2); }
  // bun as found on PATH (the stable link, not a versioned Cellar path); the tool under LIFEOS_DIR, as the other jobs name it.
  if (args.plist) { process.stdout.write(plistFor({ bun: Bun.which("bun") ?? process.execPath, script: join(lifeosDir(), "USER", "HUB", "tools", "training-push.ts"), home: homedir(), tailscale: Bun.which("tailscale") })); process.exit(0); }
  const dir = garminDir();
  let files: string[];
  try { files = newestDayFiles(dir, args.days); } catch { console.error(`[training-push] the Garmin folder could not be read: ${dir}`); process.exit(1); }
  const r = readDays(dir, files);
  for (const s of r.skipped) console.error(`[training-push] skipped ${s.day}: ${s.why}`);
  if (args.dry) { console.log(JSON.stringify({ ok: true, dry_run: true, ...describe(r) })); process.exit(0); }
  if (!r.days.length) { console.error("[training-push] no Garmin day could be read; nothing sent"); process.exit(1); }
  const door = hubBase();
  if ("problem" in door) { console.error(`[training-push] ${door.problem}`); process.exit(1); }
  try {
    const a = await push(door.base, r);
    console.log(JSON.stringify({ ok: true, at: new Date().toISOString(), sent: a.days, kept: a.kept, skipped: r.skipped.map((s) => s.day) }));
  } catch (e) { console.error(`[training-push] ${(e as Error).message}`); process.exit(1); }
}
