#!/usr/bin/env bun
/**
 * jobkeys.ts: each job on the hub gets the key names it declares here, and no others (design 4.3, ISC-239).
 *
 *   bun memory/jobkeys.ts names <job>     the names a job receives (names only, never a value)
 *   bun memory/jobkeys.ts check           every declared name is in deploy/hub-keys.txt and present in the key
 *                                         file; prints names, mode and owner only
 *
 * The key file (~/hub-state/keys.env, written by deploy/push-keys.ts) is never a systemd EnvironmentFile and a
 * value never goes into a command line. A job either reads its own names in-process (`keysFor`) or is started
 * with an environment that holds its names and none of the others (`jobEnv`, `runJob`), even when the parent
 * process happened to carry more.
 *
 * Single owner of each refreshing credential (design 4.5): a name may sit on the hub while its rotating grant
 * stays with the Mac. TWITTER_CLIENT_ID and TWITTER_CLIENT_SECRET are only ever used to refresh the X user grant
 * the Mac owns, so no hub job declares them; a refresh from here would consume the Mac's refresh token and X
 * revokes the grant on reuse. Telegram getUpdates and webhooks have one consumer per bot, so no hub job polls.
 *
 * EXIT: 0 ok · 1 unknown job, undeclared name or a name missing from the key file
 */
import { spawnSync, type SpawnSyncOptions } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

/** The jobs that may hold keys, and the names each one gets. The door's own list stays in door/keys.ts. */
export const JOB_KEYS = {
  /** The door: voice. Mirrors door/keys.ts KEY_NAMES; a test holds the two together. */
  door: ["ELEVENLABS_API_KEY", "ELEVENLABS_VOICE_ID"],
  /** Read-only reachability probes (memory/keyprobe.ts), one per integration. */
  "probe-elevenlabs": ["ELEVENLABS_API_KEY", "ELEVENLABS_VOICE_ID"],
  "probe-garmin": ["GARMIN_PERSONAL_API_KEY"],
  "probe-x-bearer": ["X_BEARER_TOKEN"],
  "probe-x-app": ["TWITTER_API_KEY", "TWITTER_API_KEY_SECRET", "X_BEARER_TOKEN"],
  "probe-telegram": ["TELEGRAM_BOT_TOKEN", "TELEGRAM_ALLOWED_USERS"],
  /** Deferred work 1 (design 10): the Garmin training pull, once Max says yes. Each pull mints its own token. */
  "garmin-pull": ["GARMIN_PERSONAL_API_KEY"],
} as const satisfies Record<string, readonly string[]>;
export type Job = keyof typeof JOB_KEYS;

/** Names that sit on the hub with no job allowed to use them, and why. */
export const PARKED: Record<string, string> = {
  TWITTER_CLIENT_ID: "refreshes the X user grant, which the Mac owns (one refresh chain per grant)",
  TWITTER_CLIENT_SECRET: "refreshes the X user grant, which the Mac owns (one refresh chain per grant)",
};

export const DEFAULT_KEY_FILE = join(homedir(), "hub-state", "keys.env");
const ROOT = join(dirname(import.meta.path), "..");

/** The names in deploy/hub-keys.txt, when this copy has one (the hub's ~/hub/memory has none: then null). */
export function listedNames(file = join(ROOT, "deploy", "hub-keys.txt")): string[] | null {
  try { return readFileSync(file, "utf8").split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#")); } catch { return null; }
}

/** Every NAME=value line of a key file. A missing or unreadable file is no keys. Values never leave this module except to the job. */
function parse(path: string): Map<string, string> {
  const out = new Map<string, string>();
  let text: string;
  try { text = readFileSync(path, "utf8"); } catch { return out; }
  for (const line of text.split("\n")) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/);
    if (!m) continue;
    let v = m[2]!.trim();
    if (v.length >= 2 && ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")))) v = v.slice(1, -1);
    if (v) out.set(m[1]!, v);
  }
  return out;
}

export function isJob(job: string): job is Job { return Object.prototype.hasOwnProperty.call(JOB_KEYS, job); }

/** The job's own names from the key file, and the declared names that are missing. Nothing else is returned. */
export function keysFor(job: Job, path = DEFAULT_KEY_FILE): { keys: Record<string, string>; missing: string[] } {
  const all = parse(path), keys: Record<string, string> = {}, missing: string[] = [];
  for (const n of JOB_KEYS[job]) { const v = all.get(n); if (v === undefined) missing.push(n); else keys[n] = v; }
  return { keys, missing };
}

/**
 * The environment a job is started with: the base environment with every name the key file holds (and every
 * name any job declares) removed, then the job's own names added. A parent that carried other keys cannot pass
 * them on.
 */
export function jobEnv(job: Job, base: NodeJS.ProcessEnv = process.env, path = DEFAULT_KEY_FILE): Record<string, string> {
  const strip = new Set<string>([...parse(path).keys(), ...Object.values(JOB_KEYS).flat(), ...Object.keys(PARKED)]);
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) if (v !== undefined && !strip.has(k)) env[k] = v;
  return { ...env, ...keysFor(job, path).keys };
}

/** Start a job with its own names in its environment. The command line never carries a value. */
export function runJob(job: Job, cmd: string, args: string[], opts: SpawnSyncOptions = {}, path = DEFAULT_KEY_FILE) {
  return spawnSync(cmd, args, { ...opts, env: jobEnv(job, opts.env ?? process.env, path) });
}

/** Names, mode and owner of the key file, and declared names it lacks. Reads no value out. */
export function check(path = DEFAULT_KEY_FILE): { ok: boolean; lines: string[] } {
  const lines: string[] = [], listed = listedNames();
  let ok = true;
  let mode = "absent", uid = -1;
  try { const s = statSync(path); mode = (s.mode & 0o777).toString(8); uid = s.uid; } catch { /* absent */ }
  const present = [...parse(path).keys()].sort();
  lines.push(`key file ${path}: mode ${mode}, owner uid ${uid}, names ${present.join(", ") || "none"}`);
  if (mode !== "600") { ok = false; lines.push("FAIL mode is not 600"); }
  if (typeof process.getuid === "function" && uid !== -1 && uid !== process.getuid()) { ok = false; lines.push("FAIL owner is not this user"); }
  for (const [job, names] of Object.entries(JOB_KEYS)) {
    const notListed = listed ? names.filter((n) => !listed.includes(n)) : [];
    const absent = names.filter((n) => !present.includes(n));
    if (notListed.length) { ok = false; lines.push(`FAIL ${job}: not in hub-keys.txt: ${notListed.join(", ")}`); }
    lines.push(`${job}: ${names.join(", ")}${absent.length ? ` (missing from the key file: ${absent.join(", ")})` : ""}`);
    if (absent.length) ok = false;
  }
  for (const [n, why] of Object.entries(PARKED)) lines.push(`parked ${n}: ${why}`);
  return { ok, lines };
}

if (import.meta.main) {
  const [cmd, arg] = process.argv.slice(2);
  if (cmd === "names" && arg) {
    if (!isJob(arg)) { console.error(`[jobkeys] unknown job ${arg}; jobs: ${Object.keys(JOB_KEYS).join(", ")}`); process.exit(1); }
    console.log(JOB_KEYS[arg].join("\n"));
  } else if (cmd === "check") {
    const r = check(process.env.HUB_KEYS_FILE ?? DEFAULT_KEY_FILE);
    console.log(r.lines.join("\n"));
    process.exit(r.ok ? 0 : 1);
  } else {
    console.error("usage: jobkeys.ts names <job> | check");
    process.exit(1);
  }
}
