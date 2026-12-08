#!/usr/bin/env bun
/**
 * window.ts: the Mac's window onto the memory record (design 3.1). It ships the Mac's state as one snapshot
 * commit to the record's `mac-outbox` branch, brings the hub's files back, and moves the Mac's `main` forward
 * to the record. After cutover it replaces `com.lifeos.userbackup`; the keeper on the hub is the only committer
 * of `main`.
 *
 *   bun memory/window.ts tick [--shadow] [--dry] [--timing]   one window tick (does nothing unless the mode allows it)
 *   bun memory/window.ts status [--json]                      the window's state: names, paths and rules only
 *   bun memory/window.ts release <path>                       release a held path (logged)
 *   bun memory/window.ts release --deletions <hold-id>        release a set of held deletions (logged)
 *   bun memory/window.ts resolve-pin <seq>                    move main to the record past a pinned Mac commit (kept under refs/mac-folded/<seq>)
 *   bun memory/window.ts install --mode shadow|m2             write the mode and the LaunchAgent, load it
 *   bun memory/window.ts uninstall                            unload the LaunchAgent, remove its plist, mode m1
 *   bun memory/window.ts probe                                write MEMORY/SYNC/mac-probe.json {nonce, at} for the live checks
 *
 * Modes, read from <state>/mode: absent or `m1`, a tick does nothing; `shadow`, a tick ships batches but never
 * writes the real HEAD, the real index or any hub-owned file; `m2`, everything. `--dry` builds, holds and scans
 * a batch in any mode and sends nothing (the G9 timing check).
 * Nothing here prints file content or scanner output: paths, rules, ids and counts only.
 * EXIT: 0 tick done or nothing to do · 1 the tick failed (named in the log) · 2 usage
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { appendFileSync, closeSync, constants as fsConstants, copyFileSync, existsSync, fchmodSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { blob, type Change, changes, COMMIT_MESSAGE, commitTree, entryAt, forwardMain, formatMessage, git, type GitOptions, isAncestor, message, must, objectsDir, parseTrailers, revParse, pushesToGithub, slugFromUrl, sshHostOf, throwaway, trailer, updateRef } from "./git";
import { deletionHoldId, type Hold, type HoldRule, historyHolds, holdsFor, HUB_OWNED, macPathspec, pathLabel, type ReleaseCheck, type ReleaseQuery, releaseTrailerValue, TRAILER_RELEASABLE } from "./owners";
import { DEFAULT_SCANNERS, type Finding, type Scanners, scanRange } from "./scan";

export const WINDOW = { name: "LifeOS Mac Window", email: "window@mac.invalid" };
export const OUTBOX = "refs/heads/mac-outbox";
export const LOCK_STALE_MS = 10 * 60_000;
/** Consecutive failed ticks before the lag alert: 6 ticks of 5 minutes. */
export const LAG_TICKS = 6;
export const TORN_ALERT_TICKS = 3;
export const DEFAULT_FLOOR_GIB = 5;
const GIB = 1024 ** 3;
const MIB = 1024 ** 2;
/**
 * A tick stops itself, as failed, once it has run this long: under LOCK_STALE_MS, so a tick that runs out its
 * time never overlaps the tick that takes its lock. Every remote call and scanner gets at most what is left.
 */
export const TICK_DEADLINE_MS = 8 * 60_000;
/** `status` calls the last good tick stale after this long: the design's 30-minute lag line, six ticks. */
export const STALE_AFTER_MS = 30 * 60_000;
/** The record's Applied-Mac-Seq counts only up to this far past the Mac's own sequence. */
/** keeper/status.json is not read past this size. */
export const STATUS_MAX_BYTES = 4 * MIB;
const DAY_MS = 24 * 3600_000;
/** The alert state never holds more keys than this (keys come from a fixed set; this only bounds an old state file). */
const ALERT_KEYS_MAX = 64;

/**
 * Caps on what the hub can make the window write (round three, M2), derived from what the hub writes today:
 * the keeper's `keeper/status.json` (kilobytes) and `probe.json` (under 100 bytes); the largest deferred hub
 * producer, a daily STATVS segment, peaks at 3.0 MiB on the Mac's own busiest stream (`tool_workflows.jsonl`,
 * 2026-11-12), and the hub writes far less than the Mac.
 *   fileMax 8 MiB: one hub file, over twice that peak.
 *   treeMax 256 MiB: everything under MEMORY/HUB/ on the Mac's disk after a tick, counting files already there
 *     (the window never deletes, so renamed files accumulate); six times the Mac's whole 30-day STATVS tree (41 MB).
 *   fileCount 5,000: hub files the record may name, over twenty-five times the Mac's own 30-day STATVS tree
 *     (188 files on 2026-12-08); checked from ls-tree before any blob is read.
 *   conflictStamps 20 and conflictBytes 64 MiB: `.hub-sync/conflicts/`. Nothing in it is ever removed by the
 *     window: when it is full, the Mac's file stays in place and one fixed alert asks a person to clear it.
 */
export interface HubLimits { fileMax: number; treeMax: number; fileCount: number; conflictStamps: number; conflictBytes: number }
/** The forward check reads at most this many changed, or exempted, Mac-owned paths; more is foreign. */
export const FORWARD_PATHS_MAX = 5_000;
/** Refused hub paths shown in a tick result, a log row or an alert; the total is always given. */
export const HUB_SKIPS_SHOWN = 20;
/** Bytes ls-tree may print per hub file named (a 4,096-byte path plus its mode, type, id and size). */
const LS_TREE_ENTRY_MAX = 4_096 + 128;
export const HUB_LIMITS: HubLimits = { fileMax: 8 * MIB, treeMax: 256 * MIB, fileCount: 5_000, conflictStamps: 20, conflictBytes: 64 * MIB };

export type Mode = "m1" | "shadow" | "m2";
/** "gone": an anonymous 404 that the push URL cannot reach either (renamed away, deleted, or access lost). */
export type PrivateAnswer = "private" | "public" | "unknown" | "gone";
/**
 * One Vigil event. `key` is one of a fixed set of reasons (never a commit, a path or hub text), and `title` and
 * `summary` carry only fixed text, counts, ids (`path-id:` form for anything the hub named) and the Mac's own labels.
 */
export interface VigilEvent { key: string; title: string; summary: string; severity: "low" | "medium" | "high" }

export interface WindowConfig {
  /** The Mac's USER repo working tree. */
  repo: string;
  /** The record's remote (GitHub in the real profile). Fetched from and pushed to by URL, never by a named remote. */
  remote: string;
  /** state.json, mode, lock, releases.jsonl, m2-cutover.json. */
  stateDir: string;
  /** One JSON row per tick (gitignored in the real repo). */
  logFile: string;
  /** The secrets guard (`LIFEOS/TOOLS/githooks/pre-commit`); missing means nothing ships. */
  guardFile: string;
  scanners: Scanners;
  /** The hooks directory a push runs (the repo's own pre-push); null runs none. */
  hooksPath: string | null;
  /** Anonymous read of the repo's visibility; null skips it (a local scratch remote only). */
  privateCheck: (() => Promise<PrivateAnswer>) | null;
  host: string;
  vigil: (e: VigilEvent) => void;
  freeBytes: () => number;
  floorBytes: number;
  now?: () => Date;
  /** Extra env for git calls that reach the remote (GIT_SSH_COMMAND for a scratch remote). */
  remoteEnv?: Record<string, string>;
  /** Overrides of HUB_LIMITS (tests only). */
  hubLimits?: Partial<HubLimits>;
  /** Override of FORWARD_PATHS_MAX (tests only). */
  forwardMax?: number;
}

export interface WindowState {
  seq: number;
  lastShipped: { seq: number; time: string; commit: string; rec: string; folded: string | null } | null;
  /** The record commit whose hub-owned files the Mac last took in full (not advanced when a path was skipped). */
  lastRec: string | null;
  /** Each hub path's object id as last written to, or found on, the Mac's disk: the baseline for telling a Mac edit. */
  hubBase: Record<string, string>;
  /**
   * The last record commit that passed forwardCheck, or, before any has, the Mac's HEAD when it first shipped. With
   * the Mac's HEAD, the only versions an exempted path may hold: never a record the hub shaped and nothing checked.
   */
  trustedRec: string | null;
  /** A HEAD shipped as a fold that the record has not yet taken. */
  fold: { seq: number; head: string } | null;
  torn: Record<string, number>;
  failStreak: number;
  lastOk: string | null;
  alerts: Record<string, string>;
  pins: Array<{ seq: number; head: string; reason: string; at: string }>;
}
const fresh = (): WindowState => ({ seq: 0, lastShipped: null, lastRec: null, hubBase: {}, trustedRec: null, fold: null, torn: {}, failStreak: 0, lastOk: null, alerts: {}, pins: [] });

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const natural = (v: unknown): number => (Number.isSafeInteger(v) && (v as number) >= 0 ? (v as number) : 0);

export const statePath = (c: Pick<WindowConfig, "stateDir">) => join(c.stateDir, "state.json");
/** The window's own state; a field of the wrong type falls back to its fresh value, so a damaged file cannot stall the sequence. */
export function loadState(c: Pick<WindowConfig, "stateDir">): WindowState {
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(statePath(c), "utf8")); } catch { return fresh(); }
  if (!isRecord(raw)) return fresh();
  const s = { ...fresh(), ...raw } as WindowState;
  s.seq = natural(s.seq);
  s.failStreak = natural(s.failStreak);
  if (!isRecord(s.alerts)) s.alerts = {};
  if (!isRecord(s.torn)) s.torn = {};
  if (!Array.isArray(s.pins)) s.pins = [];
  if (!(typeof s.trustedRec === "string" && OID.test(s.trustedRec))) s.trustedRec = null;
  s.hubBase = isRecord(s.hubBase) ? Object.fromEntries(Object.entries(s.hubBase).filter(([, v]) => typeof v === "string" && OID.test(v))) as Record<string, string> : {};
  return s;
}
function saveState(c: WindowConfig, s: WindowState) {
  mkdirSync(c.stateDir, { recursive: true, mode: 0o700 });
  const p = statePath(c);
  writeFileSync(`${p}.tmp`, JSON.stringify(s, null, 2) + "\n", { mode: 0o600 });
  renameSync(`${p}.tmp`, p);
}
export function readMode(stateDir: string): Mode {
  try { const m = readFileSync(join(stateDir, "mode"), "utf8").trim(); return m === "m2" || m === "shadow" ? m : "m1"; } catch { return "m1"; }
}
export function writeMode(stateDir: string, m: Mode) {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(stateDir, "mode"), `${m}\n`, { mode: 0o600 });
}

interface ReleaseRow { path?: string; blob?: string; hold?: string }
function releaseRows(c: Pick<WindowConfig, "stateDir">): ReleaseRow[] {
  const f = join(c.stateDir, "releases.jsonl");
  if (!existsSync(f)) return [];
  const out: ReleaseRow[] = [];
  for (const l of readFileSync(f, "utf8").split("\n")) {
    if (!l.trim()) continue;
    try { const r = JSON.parse(l) as unknown; if (isRecord(r)) out.push(r as ReleaseRow); } catch { /* a torn row is skipped */ }
  }
  return out;
}

/** Released paths and `deletions:<id>` entries, from the release log (for `status`). */
export function released(c: Pick<WindowConfig, "stateDir">): string[] {
  const out: string[] = [];
  for (const r of releaseRows(c)) { const v = r.path ?? r.hold; if (typeof v === "string" && !out.includes(v)) out.push(v); }
  return out;
}

/**
 * The release log as a check (keeper F1 contract): a path is released only at the content it had when it was
 * released (`blob`), so a later edit is held again until it is released again; a row without a blob (written
 * before content binding) releases nothing. A `deletions:<id>` release is bound to its path set by its id.
 */
export function releaseCheck(c: Pick<WindowConfig, "stateDir">): ReleaseCheck {
  const paths = new Map<string, Set<string>>();
  const deletions = new Set<string>();
  for (const r of releaseRows(c)) {
    if (typeof r.path === "string" && typeof r.blob === "string" && OID.test(r.blob)) {
      if (!paths.has(r.path)) paths.set(r.path, new Set());
      paths.get(r.path)!.add(r.blob);
    } else if (typeof r.hold === "string" && /^deletions:[0-9a-f]{12}$/.test(r.hold)) deletions.add(r.hold);
  }
  return (q) => (q.blob === null ? deletions.has(q.path) : !!paths.get(q.path)?.has(q.blob));
}

/**
 * Log a release. A path is released at its current content in the Mac's working tree (its object id as `git add`
 * would store it); a path that is not a regular file there cannot be released.
 */
export function release(c: Pick<WindowConfig, "stateDir" | "repo">, what: { path?: string; hold?: string }, by: string, now = new Date()) {
  let row: ReleaseRow;
  if (what.path !== undefined) {
    let st;
    try { st = lstatSync(join(c.repo, what.path)); } catch { st = null; }
    if (!st?.isFile() || !plainPath(c.repo, what.path)) throw new Error(`nothing to release: ${pathLabel(what.path)} is not a regular file in the working tree`);
    const blobId = must(["hash-object", "--", what.path], { cwd: c.repo }, "hash-object release").trim();
    row = { path: what.path, blob: blobId };
  } else if (what.hold !== undefined && /^deletions:[0-9a-f]{12}$/.test(what.hold)) row = { hold: what.hold };
  else throw new Error("a release names a path or a deletions:<12 hex> id");
  mkdirSync(c.stateDir, { recursive: true, mode: 0o700 });
  appendFileSync(join(c.stateDir, "releases.jsonl"), JSON.stringify({ ...row, at: now.toISOString(), by }) + "\n", { mode: 0o600 });
}

// ── The lock (design 3.1 step 2) ────────────────────────────────────────────

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; } };

/** Take the window's lock. A lock whose pid is gone, or older than 10 minutes, is taken over and the takeover logged. */
export function takeLock(c: WindowConfig, now: Date): { ok: boolean; takeover?: string } {
  mkdirSync(c.stateDir, { recursive: true, mode: 0o700 });
  const f = join(c.stateDir, "lock");
  const body = JSON.stringify({ pid: process.pid, started: now.toISOString() });
  try { writeFileSync(f, body, { flag: "wx", mode: 0o600 }); return { ok: true }; } catch { /* held */ }
  let held: { pid?: number; started?: string } = {};
  try { held = JSON.parse(readFileSync(f, "utf8")); } catch { /* unreadable: treat as stale */ }
  const age = now.getTime() - Date.parse(held.started ?? "");
  const stale = !Number.isFinite(age) || age > LOCK_STALE_MS || !held.pid || !alive(held.pid);
  if (!stale) return { ok: false };
  writeFileSync(f, body, { mode: 0o600 });
  return { ok: true, takeover: `took over the lock of pid ${held.pid ?? "?"} started ${held.started ?? "?"}` };
}
function dropLock(c: WindowConfig) {
  const f = join(c.stateDir, "lock");
  try { if (JSON.parse(readFileSync(f, "utf8")).pid === process.pid) rmSync(f, { force: true }); } catch { /* gone */ }
}

// ── Helpers ─────────────────────────────────────────────────────────────────

const iso = (d: Date) => d.toISOString();
const stampOf = (d: Date) => iso(d).replace(/[:.]/g, "-");
const literal = (p: string) => `:(literal)${p}`;
const chunks = <T>(xs: T[], n = 200) => { const out: T[][] = []; for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n)); return out; };
const REGULAR = new Set(["100644", "100755"]);

function log(c: WindowConfig, row: Record<string, unknown>) {
  try {
    mkdirSync(dirname(c.logFile), { recursive: true });
    appendFileSync(c.logFile, JSON.stringify(row) + "\n", { mode: 0o600 });
  } catch { /* the log is best effort; state.json still records the tick */ }
}

/** Post a Vigil event at most once a day per key. Keys are fixed reasons; see VigilEvent for what the text may carry. */
function alert(c: WindowConfig, s: WindowState, e: VigilEvent, now: Date) {
  const last = s.alerts[e.key];
  const age = now.getTime() - Date.parse(last ?? "");
  if (Number.isFinite(age) && age >= 0 && age < DAY_MS) return;
  s.alerts[e.key] = iso(now);
  try { c.vigil(e); } catch { /* an alert that cannot be posted must not stop the tick */ }
}

/** Drop alert keys older than a day (they no longer hold anything back) and keep at most ALERT_KEYS_MAX, newest first. */
export function pruneAlerts(s: WindowState, now: Date) {
  const live = Object.entries(s.alerts).filter(([, at]) => {
    const age = now.getTime() - Date.parse(String(at));
    return Number.isFinite(age) && age >= 0 && age < DAY_MS;
  });
  live.sort((a, b) => Date.parse(b[1]) - Date.parse(a[1]));
  s.alerts = Object.fromEntries(live.slice(0, ALERT_KEYS_MAX));
}

/** A name the hub supplied, as the Mac shows it: by `path-id:` always, never word for word. */
const PATH_ID = /^path-id:[0-9a-f]{12}$/;
export const hubId = (name: string): string => (PATH_ID.test(name) ? name : pathLabel(name, true));
/** Up to ten ids, then a count of the rest. */
const idList = (names: string[]): string => {
  const ids = [...new Set(names.map(hubId))];
  return ids.slice(0, 10).join(", ") + (ids.length > 10 ? `, and ${ids.length - 10} more` : "");
};

const OID = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
/**
 * A sequence number from the record (round three, L1): digits only, 1 to 12 of them, and no greater than the
 * Mac's own sequence, since the record can only have applied a batch the Mac sent. Anything else is null.
 */
export function seqFromRecord(v: string | undefined, localSeq: number): number | null {
  const t = (v ?? "").trim();
  if (!/^[0-9]{1,12}$/.test(t)) return null;
  const n = Number(t);
  return n <= localSeq ? n : null;
}

/**
 * The newest batch the record says it applied: the first commit on `rec`'s first-parent line (200 deep) that
 * carries an `Applied-Mac-Seq` or `Applied-Mac-Commit` trailer (a later hub-only keeper commit carries neither).
 * `seq` is 0 and `seqValid` false when the number is not one the Mac could have sent (L1); `commit` is null
 * unless it is an object id.
 */
export interface AppliedMark { at: string | null; commit: string | null; seq: number; seqValid: boolean }
function lastApplied(rec: string, o: GitOptions, expected: number): AppliedMark {
  const r = git(["log", "--first-parent", "-n", "200", "--format=%x1e%H%x1f%B", rec], o);
  for (const row of r.out.split("\x1e")) {
    const sep = row.indexOf("\x1f");
    if (sep < 0) continue;
    const t = parseTrailers(row.slice(sep + 1));
    const rawSeq = trailer(t, "Applied-Mac-Seq"), rawCommit = trailer(t, "Applied-Mac-Commit");
    if (rawSeq === undefined && rawCommit === undefined) continue;
    const seq = seqFromRecord(rawSeq, expected);
    return { at: row.slice(0, sep).trim(), commit: rawCommit && OID.test(rawCommit.trim()) ? rawCommit.trim() : null, seq: seq ?? 0, seqValid: seq !== null };
  }
  return { at: null, commit: null, seq: 0, seqValid: true };
}

/** Refs under refs/mac-folded/: Mac commits that could not ship as history (pins). Local, never pushed. */
export function pins(repo: string): Array<{ ref: string; id: string }> {
  const r = git(["for-each-ref", "--format=%(refname) %(objectname)", "refs/mac-folded/"], { cwd: repo });
  return r.out.split("\n").filter(Boolean).map((l) => { const [ref, id] = l.split(" "); return { ref, id }; });
}

// ── Step 1: the lag check, before the lock ──────────────────────────────────

/** The part of keeper.ts publicStatus the window reads, after checkKeeperStatus. */
export interface KeeperStatus {
  applied: { seq: number; mac_time: string } | null;
  holds: Array<{ path: string; rule: string; id?: string }>;
  quarantined: Array<{ path: string; rule: string }>;
  foreign: Array<{ commits: string[]; at: string; findings: Array<{ file: string; rule: string }> }>;
  conflicts: Array<{ stamp: string; paths: string[] }>;
  refused: Array<{ commit: string; reason: string; at: string }>;
  push: { state: "none" | "ok" | "blocked" | "failed"; detail?: string };
  push_blocked: string | null;
  mac_silent_since: string | null;
}
export type StatusCheck = { ok: true; status: KeeperStatus } | { ok: false; reason: string };

/** The hold rules owners.ts names; a keeper rule outside this list is shown as "other". */
// Every HoldRule in owners.ts: a Record over the union, so a rule added there and missed here is a type error.
const EVERY_RULE: Record<HoldRule, true> = {
  held: true, "employer-path": true, "employer-term": true, "env-path": true, link: true, "git-control": true,
  unparsed: true, "large-file": true, "mass-delete": true, "protected-delete": true, scanner: true, torn: true,
};
const HOLD_RULES: ReadonlySet<string> = new Set(Object.keys(EVERY_RULE));
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?Z$/;
/** A path or file as the keeper names it (pathLabel output): no control characters. */
const PATH_TEXT = /^[^\u0000-\u001f\u007f]{1,4096}$/;
/** A hold rule, scanner rule or detector name. */
const RULE_TEXT = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const STAMP_TEXT = /^[A-Za-z0-9._-]{1,64}$/;

/** A status that fails its schema; the reason is fixed text that never echoes the file. */
class StatusInvalid extends Error {}
const invalid = (reason: string): never => { throw new StatusInvalid(reason); };
function fields(v: unknown, keys: readonly string[], required: readonly string[] = keys): Record<string, unknown> {
  if (!isRecord(v)) return invalid("a field that should be an object is not");
  for (const k of Object.keys(v)) if (!keys.includes(k)) invalid("an unknown key");
  for (const k of required) if (!(k in v)) invalid("a required key is missing");
  return v;
}
function items(v: unknown, max: number): unknown[] {
  if (v === undefined) return [];
  if (!Array.isArray(v)) return invalid("a field that should be a list is not");
  if (v.length > max) invalid("a list longer than its bound");
  return v;
}
function text(v: unknown, re: RegExp | null, max: number): string {
  if (typeof v !== "string") return invalid("a field that should be text is not");
  if (v.length > max) invalid("text longer than its bound");
  if (re && !re.test(v)) invalid("text outside its allowed form");
  return v;
}
const time = (v: unknown): string => {
  const s = text(v, ISO_TIME, 40);
  if (!Number.isFinite(Date.parse(s))) invalid("a time that is not a time");
  return s;
};
function count(v: unknown, max: number): number {
  if (!Number.isSafeInteger(v) || (v as number) < 0 || (v as number) > max) invalid("a number out of range");
  return v as number;
}
const nullable = <T>(v: unknown, f: (x: unknown) => T): T | null => (v === null || v === undefined ? null : f(v));

/**
 * keeper/status.json checked against keeper.ts publicStatus before any field is used: known keys only, each of
 * its type, every list and string bounded, every number in range. A key the keeper does not write is an error;
 * a key it may leave out is empty. The free-text fields (push.detail, push_blocked, refused[].reason,
 * nightly.error) are checked for type and length only, and nothing in the window ever shows them.
 */
export function checkKeeperStatus(raw: unknown): StatusCheck {
  try {
    const k = fields(raw, ["applied", "holds", "quarantined", "foreign", "conflicts", "refused", "push", "push_blocked", "mac_silent_since", "nightly"], []);
    const applied = nullable(k.applied, (v) => { const a = fields(v, ["seq", "mac_time"]); return { seq: count(a.seq, 1e9), mac_time: time(a.mac_time) }; });
    const holds = items(k.holds, 50_000).map((v) => {
      const h = fields(v, ["path", "rule", "id"], ["path", "rule"]);
      return { path: text(h.path, PATH_TEXT, 4096), rule: text(h.rule, RULE_TEXT, 64), ...(h.id === undefined ? {} : { id: text(h.id, /^[0-9a-f]{12}$/, 12) }) };
    });
    const pair = (v: unknown, key: "path" | "file") => { const p = fields(v, [key, "rule"]); return { path: text(p[key], PATH_TEXT, 4096), rule: text(p.rule, RULE_TEXT, 64) }; };
    const quarantined = items(k.quarantined, 50_000).map((v) => pair(v, "path"));
    const foreign = items(k.foreign, 50).map((v) => {
      const f = fields(v, ["commits", "at", "findings"]);
      return { commits: items(f.commits, 100).map((x) => text(x, OID, 64)), at: time(f.at), findings: items(f.findings, 1000).map((x) => { const p = pair(x, "file"); return { file: p.path, rule: p.rule }; }) };
    });
    const conflicts = items(k.conflicts, 50).map((v) => { const x = fields(v, ["stamp", "paths"]); return { stamp: text(x.stamp, STAMP_TEXT, 64), paths: items(x.paths, 50_000).map((p) => text(p, PATH_TEXT, 4096)) }; });
    const refused = items(k.refused, 50).map((v) => { const x = fields(v, ["commit", "reason", "at"]); return { commit: text(x.commit, OID, 64), reason: text(x.reason, null, 1000), at: time(x.at) }; });
    const pushRaw = k.push === undefined ? { state: "none" } : fields(k.push, ["state", "detail"], ["state"]);
    const state = text(pushRaw.state, /^(none|ok|blocked|failed)$/, 7) as KeeperStatus["push"]["state"];
    if (pushRaw.detail !== undefined) text(pushRaw.detail, null, 2000);
    const push_blocked = nullable(k.push_blocked, (v) => text(v, null, 2000));
    const mac_silent_since = nullable(k.mac_silent_since, time);
    nullable(k.nightly, (v) => {
      const n = fields(v, ["at", "ok", "commits", "findings", "error"]);
      time(n.at);
      if (typeof n.ok !== "boolean") invalid("a field that should be true or false is not");
      count(n.commits, 1e7);
      items(n.findings, 10_000).forEach((x) => pair(x, "file"));
      nullable(n.error, (e) => text(e, null, 2000));
      return true;
    });
    return { ok: true, status: { applied, holds, quarantined, foreign, conflicts, refused, push: { state }, push_blocked, mac_silent_since } };
  } catch (e) {
    if (e instanceof StatusInvalid) return { ok: false, reason: e.message };
    return { ok: false, reason: "the check could not finish" };
  }
}

/** The keeper's status as last fetched (origin/main:MEMORY/HUB/keeper/status.json), checked; null when the record has none. */
function keeperStatus(repo: string): StatusCheck | null {
  const spec = "refs/remotes/origin/main:MEMORY/HUB/keeper/status.json";
  const o: GitOptions = { cwd: repo };
  const type = git(["cat-file", "-t", spec], o);
  if (!type.ok) return null;
  if (type.out.trim() !== "blob") return { ok: false, reason: "not a file" };
  const size = Number(git(["cat-file", "-s", spec], o).out.trim());
  if (!Number.isSafeInteger(size) || size > STATUS_MAX_BYTES) return { ok: false, reason: "larger than its bound" };
  const r = git(["cat-file", "blob", spec], o);
  if (!r.ok) return { ok: false, reason: "unreadable" };
  let raw: unknown;
  try { raw = JSON.parse(r.out); } catch { return { ok: false, reason: "not JSON" }; }
  return checkKeeperStatus(raw);
}

/**
 * The lag check (design 3.1 step 1). Everything it posts is fixed text, counts and ids: a status that fails its
 * schema is one fixed alert and nothing in it is used; a valid status shows hub-named paths by `path-id:` only,
 * and never shows its free-text fields (they say on the hub, through `keeper.ts status`).
 */
export function lagCheck(c: WindowConfig, s: WindowState, now: Date) {
  if (s.failStreak >= LAG_TICKS) alert(c, s, { key: "lag", severity: "high", title: "memory not reaching the record", summary: `${s.failStreak} window ticks in a row have not finished; last good tick ${s.lastOk ?? "never"}` }, now);
  const k = keeperStatus(c.repo);
  if (!k) return;
  if (!k.ok) {
    alert(c, s, { key: "keeper-status", severity: "high", title: "the keeper's status.json failed its schema check: nothing in it is used", summary: `${k.reason}; read it on the hub with keeper.ts status` }, now);
    return;
  }
  const st = k.status;
  const rules = (xs: Array<{ rule: string }>) => [...new Set(xs.map((x) => (HOLD_RULES.has(x.rule) ? x.rule : "other")))].sort().join(", ");
  const ON_HUB = "the detail is on the hub (keeper.ts status)";
  if (st.holds.length) alert(c, s, { key: "keeper-holds", severity: "medium", title: "the keeper held paths", summary: `${st.holds.length} path(s), rules ${rules(st.holds)}: ${idList(st.holds.map((h) => h.path))}` }, now);
  if (st.quarantined.length) alert(c, s, { key: "keeper-quarantine", severity: "medium", title: "the keeper quarantined paths", summary: `${st.quarantined.length} path(s): ${idList(st.quarantined.map((q) => q.path))}` }, now);
  if (st.push.state === "blocked" || st.push.state === "failed") alert(c, s, { key: "keeper-push", severity: "high", title: `the keeper's push ${st.push.state}`, summary: ON_HUB }, now);
  if (st.push_blocked !== null) alert(c, s, { key: "keeper-push-blocked", severity: "high", title: "the keeper stopped pushing", summary: ON_HUB }, now);
  if (st.mac_silent_since !== null) alert(c, s, { key: "keeper-mac-silent", severity: "high", title: "the keeper has had no batch from the Mac", summary: `silent since ${st.mac_silent_since}` }, now);
  if (st.refused.length) alert(c, s, { key: "keeper-refused", severity: "medium", title: "the keeper refused a batch", summary: `${st.refused.length} batch(es) refused; ${ON_HUB}` }, now);
  if (st.conflicts.length) alert(c, s, { key: "keeper-conflicts", severity: "medium", title: "a hub process wrote a Mac-owned path", summary: `${st.conflicts.length} save(s): ${idList(st.conflicts.flatMap((x) => x.paths))}` }, now);
  if (st.foreign.length) alert(c, s, { key: "keeper-foreign", severity: "medium", title: "something other than the keeper pushed main", summary: `${st.foreign.length} foreign push(es) adopted` }, now);
  const applied = st.applied?.seq ?? 0;
  const age = s.lastShipped ? now.getTime() - Date.parse(s.lastShipped.time) : 0;
  if (s.lastShipped && applied < s.lastShipped.seq && !(age <= 30 * 60_000)) {
    alert(c, s, { key: "keeper-lag", severity: "high", title: "the keeper has not applied the Mac's batch", summary: `batch ${s.lastShipped.seq} shipped ${s.lastShipped.time}; the record has ${applied}` }, now);
  }
}

// ── Step 5: hub-owned files back to the Mac ─────────────────────────────────

/** True when no directory between the repo and `path` is a symlink (so a write cannot leave the tree). */
function plainPath(repo: string, path: string): boolean {
  const parts = path.split("/");
  let cur = repo;
  for (let i = 0; i < parts.length - 1; i++) {
    cur = join(cur, parts[i]);
    try { const st = lstatSync(cur); if (st.isSymbolicLink() || !st.isDirectory()) return false; } catch { return true; } // absent from here on: mkdir makes plain dirs
  }
  try { if (lstatSync(join(repo, path)).isSymbolicLink()) return false; } catch { /* absent */ }
  return true;
}

/** Code points HFS+ ignores when it compares names (the list git's is_hfs_dotgit strips). */
const HFS_IGNORABLE = /[‌-‏‪-‮⁪-⁯﻿]/g;

/** One path component as a case-insensitive, normalising filesystem could see it: HFS ignorables stripped, NFKC, lower case, trailing dots and spaces dropped. */
const fold = (part: string) => part.replace(HFS_IGNORABLE, "").normalize("NFKC").toLowerCase().replace(/[. ]+$/, "");

/**
 * The only file types the hub writes under MEMORY/HUB/, derived from its producers (design 3.4 and section 10):
 * today `keeper.ts` writes `keeper/status.json` and `probe.json`; the deferred hub producers are JSON as well
 * (`conduit.insight` output) and JSON Lines (hub STATVS segments, `<class>/<date>/hub_<slug>.jsonl`). A new hub
 * producer with another file type is added here on purpose, never accepted by default.
 */
export const HUB_DATA_EXTENSIONS = [".json", ".jsonl"] as const;
/** A plain name: ASCII letters, digits, `.`, `_` and `-`, starting with a letter or digit (no dot files, no `~`, no non-ASCII). */
const PLAIN_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
/**
 * Names that make up a git directory (a bare repository needs no `.git` name: HEAD with objects and refs, or a
 * commondir file, is enough for git to treat a folder as a repository and run its config and hooks). Refused
 * as any component, always, folded; hub data has no use for them, so no sibling check is needed for the refusal.
 */
const GIT_DIR_NAMES = new Set(["head", "config", "hooks", "objects", "refs", "commondir", "packed-refs", "info", "index"]);
/**
 * JSON file names a runtime, package manager or build tool reads as its own configuration when it runs in, or
 * walks up through, the folder (npm and bun lifecycle scripts, path mapping, task runners). The extension
 * allowlist lets `.json` through, so these are refused by name, folded. Editor configs live in dot folders
 * (`.vscode/`, `.devcontainer/`), which the plain-name rule already refuses.
 */
const TOOL_CONFIG_JSON = new Set([
  "package.json", "package-lock.json", "npm-shrinkwrap.json", "tsconfig.json", "jsconfig.json", "deno.json",
  "composer.json", "biome.json", "turbo.json", "nx.json", "lerna.json", "vercel.json", "now.json", "firebase.json",
  "renovate.json", "pyrightconfig.json",
]);

/**
 * Why a path is not hub data the window may write, or null when it is (a positive allowlist, checked after
 * hubPathRefusal): every component a plain ASCII name and not a git-directory name; the leaf a `.json` or
 * `.jsonl` file (HUB_DATA_EXTENSIONS) that no tool reads as configuration. This closes, by construction, every
 * file the Mac would execute or interpret by its name or type: scripts and hooks of any kind, launchd plists,
 * shell rc fragments, `.envrc`, `.tool-versions`, `bunfig.toml`, `package.json` and its kin. Fixed reasons only.
 */
export function hubDataRefusal(path: string): string | null {
  const parts = path.split("/");
  for (const part of parts) {
    if (!PLAIN_NAME.test(part)) return "a name outside the hub data allowlist (ASCII letters, digits, . _ -; no leading dot)";
    if (GIT_DIR_NAMES.has(fold(part))) return "a git-directory name (HEAD, config, hooks, objects, refs, commondir and kin)";
  }
  const leaf = fold(parts[parts.length - 1]);
  if (!HUB_DATA_EXTENSIONS.some((e) => leaf.endsWith(e))) return `a file type the hub does not write (allowed: ${HUB_DATA_EXTENSIONS.join(", ")})`;
  if (TOOL_CONFIG_JSON.has(leaf)) return "a file name a tool reads as its configuration";
  return null;
}

/** True when a folder's (folded) child names give it a git directory's layout: HEAD with objects or refs, or commondir. */
const gitDirShaped = (names: Set<string>) => (names.has("head") && (names.has("objects") || names.has("refs"))) || names.has("commondir");

/**
 * The `paths` that sit under a folder with a git directory's layout, now or after this tick. A folder's names
 * are counted from what is already on disk in the Mac's tree (the window never deletes, so a layout could be
 * assembled over several ticks, or left by an older window) together with every path the record carries under
 * the hub's folders, written or refused. Every folder from the hub's root down to the file's own is checked.
 */
function gitDirLayoutPaths(repo: string, recordPaths: string[], paths: string[]): Set<string> {
  const names = new Map<string, Set<string>>();
  const add = (dir: string, name: string) => { if (!names.has(dir)) names.set(dir, new Set()); names.get(dir)!.add(fold(name)); };
  const hubDirs = (path: string) => {
    const parts = path.split("/");
    const out: string[] = [];
    for (let i = 1; i < parts.length; i++) { const d = parts.slice(0, i).join("/"); if (HUB_OWNED.some((p) => `${d}/`.startsWith(p))) out.push(d); }
    return out;
  };
  for (const p of recordPaths) { const parts = p.split("/"); for (let i = 1; i < parts.length; i++) add(parts.slice(0, i).join("/"), parts[i]); }
  const onDisk = new Set<string>();
  for (const p of paths) for (const d of hubDirs(p)) {
    if (onDisk.has(d)) continue;
    onDisk.add(d);
    try {
      const st = lstatSync(join(repo, d));
      if (st.isDirectory() && !st.isSymbolicLink()) for (const n of readdirSync(join(repo, d))) add(d, n);
    } catch { /* absent: the record's names are all there will be */ }
  }
  return new Set(paths.filter((p) => hubDirs(p).some((d) => gitDirShaped(names.get(d) ?? new Set()))));
}

/**
 * Why a hub-owned path must not be written into the Mac's tree, or null when it may. Stricter than git's own
 * verify_path, and independent of this Mac's core.protectHFS/protectNTFS: each component is folded the way a
 * case-insensitive, normalising filesystem could fold it (HFS ignorable code points stripped, NFKC, lower case,
 * trailing dots and spaces dropped), then refused when it
 *   - is empty, `.` or `..`;
 *   - starts with `.git`: `.git` itself makes a nested repository whose hooks and config run code on the Mac,
 *     and `.gitattributes`, `.gitignore`, `.gitmodules` and the like are git control files a hub data folder has
 *     no use for (git reads the first two per directory), so the whole family is refused rather than listed;
 *   - is an NTFS 8.3 short name of such a file (`git~1`, `gitmod~1`, `gi7eba~1`);
 *   - carries `.hub-sync`, the window's own reserved names (its temp files and conflict folder).
 * A path with a control character, a backslash or U+FFFD (a name that was not valid UTF-8, so the string is
 * not the bytes git holds) is refused whole. The reasons are fixed text: they never echo the path.
 */
export function hubPathRefusal(path: string): string | null {
  if (!path || path.startsWith("/") || path.endsWith("/")) return "a path that is not plain and relative";
  if (/[\u0000-\u001f\u007f\\]/.test(path)) return "a control character or backslash in the path";
  if (path.includes("�")) return "a path that is not valid UTF-8";
  for (const part of path.split("/")) {
    if (part === "" || part === "." || part === "..") return "an empty, . or .. component";
    const folded = fold(part);
    if (folded.startsWith(".git")) return "a .git-family component (nested repository or git control file)";
    if (/^gi[a-z0-9]{0,4}~[0-9]+$/.test(folded)) return "a .git-family component in NTFS 8.3 short form";
    if (folded.includes(".hub-sync")) return "reserved .hub-sync name";
  }
  return null;
}

/**
 * The subset of `entries` (ls-tree records) that git itself refuses to put in an index: each is loaded into a
 * temporary index with core.protectHFS and core.protectNTFS forced on, so git's verify_path judges every path
 * before any file is written. `update-index --index-info` drops a refused path with "Ignoring path" and goes on,
 * so the verdict is per path: whatever does not come back from ls-files was refused. (`read-tree` would refuse
 * the whole tree at the first bad name, which cannot say which path to skip.)
 */
function gitRefusedPaths(repo: string, entries: Array<{ record: string; path: string }>): Set<string> {
  if (!entries.length) return new Set();
  const dir = mkdtempSync(join(tmpdir(), "hub-window-verify-"));
  try {
    const vo: GitOptions = { cwd: repo, env: { GIT_INDEX_FILE: join(dir, "index") } };
    const protect = ["-c", "core.protectHFS=true", "-c", "core.protectNTFS=true"];
    must([...protect, "update-index", "-z", "--index-info"], { ...vo, input: entries.map((e) => e.record).join("\0") + "\0" }, "update-index verify");
    const kept = new Set(must([...protect, "ls-files", "-z"], vo, "ls-files verify").split("\0").filter(Boolean));
    return new Set(entries.filter((e) => !kept.has(e.path)).map((e) => e.path));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Write `data` to `file` as a 0644 regular file through a fresh temp name in the same folder, opened with
 * O_CREAT|O_EXCL|O_NOFOLLOW so nothing already there (a planted symlink, a tree entry of a guessed name) is
 * followed or reused, then renamed over `file` (rename replaces a link, it never follows one).
 */
function writeHubFile(file: string, data: Buffer) {
  const tmp = join(dirname(file), `.${basename(file)}.hub-sync-${randomBytes(8).toString("hex")}`);
  const fd = openSync(tmp, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, 0o644);
  try {
    writeFileSync(fd, data);
    fchmodSync(fd, 0o644);
  } catch (e) {
    closeSync(fd);
    rmSync(tmp, { force: true });
    throw e;
  }
  closeSync(fd);
  try { renameSync(tmp, file); } catch (e) { rmSync(tmp, { force: true }); throw e; }
}

export interface HubSkip { path: string; reason: string }

/** A path as a case-insensitive, normalising filesystem could see it (fold, component by component). */
const foldPath = (path: string) => path.split("/").map(fold).join("/");

/**
 * The `paths` whose names collide after folding (round three, M2): two record paths whose folded forms meet at
 * any level (`a.json` and `A.json`, or `d/x.json` and `D/y.json`), or a path one of whose components is already
 * on disk under another spelling (`Keeper/` for `keeper/`). On a case-insensitive disk such a pair is one file,
 * and taking both would overwrite one with the other on every tick, saving a conflict copy each time.
 */
function foldClashes(repo: string, paths: string[]): Set<string> {
  const spellings = new Map<string, Set<string>>();
  for (const p of paths) {
    const parts = p.split("/");
    for (let i = 1; i <= parts.length; i++) {
      const key = foldPath(parts.slice(0, i).join("/"));
      if (!spellings.has(key)) spellings.set(key, new Set());
      spellings.get(key)!.add(parts.slice(0, i).join("/"));
    }
  }
  const listings = new Map<string, string[] | null>();
  const list = (dir: string) => {
    if (!listings.has(dir)) {
      try { const st = lstatSync(join(repo, dir)); listings.set(dir, st.isDirectory() && !st.isSymbolicLink() ? readdirSync(join(repo, dir)) : null); } catch { listings.set(dir, null); }
    }
    return listings.get(dir)!;
  };
  const out = new Set<string>();
  for (const p of paths) {
    const parts = p.split("/");
    for (let i = 1; i <= parts.length; i++) {
      if (spellings.get(foldPath(parts.slice(0, i).join("/")))!.size > 1) { out.add(p); break; }
      const names = list(parts.slice(0, i - 1).join("/"));
      if (!names) break;
      const part = parts[i - 1], folded = fold(part);
      if (names.some((n) => n !== part && fold(n) === folded)) { out.add(p); break; }
      if (!names.includes(part)) break; // absent from here down
    }
  }
  return out;
}

/** Bytes of every regular file under `dir` (symlinks are not followed and count nothing). */
function treeBytes(dir: string): number {
  let n = 0;
  let names: string[];
  try { names = readdirSync(dir); } catch { return 0; }
  for (const name of names) {
    const p = join(dir, name);
    try {
      const st = lstatSync(p);
      if (st.isDirectory()) n += treeBytes(p);
      else if (st.isFile()) n += st.size;
    } catch { /* gone meanwhile */ }
  }
  return n;
}

const mib = (n: number) => `${(n / MIB).toFixed(n % MIB ? 1 : 0)} MiB`;

/** What `.hub-sync/conflicts/` holds now: its stamp folders and their bytes (links are not followed). */
function conflictsUsage(repo: string): { stamps: Set<string>; bytes: number } | null {
  if (!plainPath(repo, ".hub-sync/conflicts/x")) return null;
  const root = join(repo, ".hub-sync", "conflicts");
  try {
    if (!lstatSync(root).isDirectory()) return null;
    return { stamps: new Set(readdirSync(root)), bytes: treeBytes(root) };
  } catch { return { stamps: new Set(), bytes: 0 }; }
}

/** The object id of `bytes` as git stores it in this repo (no filters: hub files are written byte for byte). */
function objectIdOf(bytes: Buffer, o: GitOptions): string | null {
  const r = git(["hash-object", "--no-filters", "--stdin"], { ...o, input: bytes });
  const id = r.out.trim();
  return r.ok && OID.test(id) ? id : null;
}

export interface HubTake {
  written: string[];
  conflicts: string[];
  skipped: HubSkip[];
  /**
   * The per-path baseline after this take: each hub path's object id as last written to, or found on, the Mac's
   * disk. A skipped path keeps the baseline it had, so a later tick still tells the Mac's own edit from the hub's.
   */
  base: Record<string, string>;
  /** The conflicts folder had no room for a Mac file: that file was left in place, and nothing was removed. */
  full: boolean;
}

/**
 * Write every hub-owned file of `rec` into the Mac's working tree (design 3.1 step 5). A file a Mac process
 * changed (it differs from its baseline: the object id last written to or found on disk at that path, or, for a
 * path with none yet, the record last taken or the Mac's own HEAD) is copied to `.hub-sync/conflicts/<stamp>/`
 * first. Nothing is ever deleted, in MEMORY/HUB/ or in the conflicts folder: when that folder is full, the Mac's
 * file is left in place and the path is skipped (`full`). Nothing outside MEMORY/HUB/ is written.
 * Every path is checked before anything is read or written: hubPathRefusal (the .git family), hubDataRefusal (the
 * positive allowlist of hub data), the size cap on one file, the git-directory layout of every folder on its way
 * (on disk and in the record), name collisions after folding, then git's own verify_path. Then, from the sizes
 * `ls-tree -l` gives and before any blob is read, the number of hub files and the whole hub-owned tree as it would
 * stand on disk must fit their caps, or nothing is taken this tick. Blobs are then read and written one at a
 * time, with `due` (the tick's deadline) checked before each. A refused path is returned in `skipped` with a fixed
 * reason, never written and never dropped silently. Hub data files are written 0644 whatever mode the record
 * carries. The paths returned are the record's own; the tick shows them only as `path-id:` (hubId).
 */
export function bringHubFiles(c: WindowConfig, rec: string, lastRec: string | null, now: Date, opts: { base?: Record<string, string>; due?: () => void } = {}): HubTake {
  const lim: HubLimits = { ...HUB_LIMITS, ...c.hubLimits };
  const o: GitOptions = { cwd: c.repo };
  const due = opts.due ?? (() => {});
  const prior = opts.base ?? {};
  const out: HubTake = { written: [], conflicts: [], skipped: [], base: {}, full: false };
  // The listing is bounded: ls-tree stops (its output buffer is full) once more than fileCount entries could fit.
  const lsRun = spawnSync("git", ["-c", "core.fsmonitor=false", "-c", "core.quotePath=false", "ls-tree", "-r", "-z", "-l", "--full-tree", rec, "--", ...HUB_OWNED.map((p) => p.replace(/\/$/, ""))],
    { cwd: c.repo, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } as NodeJS.ProcessEnv, encoding: "utf8", maxBuffer: (lim.fileCount + 1) * LS_TREE_ENTRY_MAX, timeout: 120_000 });
  const overCount = (n: string) => { out.skipped.push({ path: "MEMORY/HUB/", reason: `the record names more than ${lim.fileCount} hub files (${n}); nothing is taken this tick` }); return out; };
  if ((lsRun.error as NodeJS.ErrnoException | undefined)?.code === "ENOBUFS") return overCount("its listing passed the cap");
  if (lsRun.status !== 0 || lsRun.error) throw new Error("ls-tree hub failed");
  const records = String(lsRun.stdout).split("\0").filter(Boolean).map((line) => {
    const tab = line.indexOf("\t");
    const [mode, type, oid, size] = line.slice(0, tab).split(/\s+/);
    const path = line.slice(tab + 1);
    return { record: `${mode} ${type} ${oid}\t${path}`, mode, oid, path, size: Number(size) };
  });
  // A path the record still names keeps its baseline until it is written or confirmed again.
  for (const r of records) if (typeof prior[r.path] === "string" && OID.test(prior[r.path])) out.base[r.path] = prior[r.path];
  if (records.length > lim.fileCount) return overCount(`${records.length} named`);
  const named: Array<{ record: string; path: string; oid: string; size: number }> = [];
  for (const { record, mode, oid, path, size } of records) {
    const refusal = !HUB_OWNED.some((p) => path.startsWith(p)) ? "outside the hub-owned folders"
      : hubPathRefusal(path) ?? hubDataRefusal(path) ?? (!REGULAR.has(mode) || !OID.test(oid) ? "not a regular file (a link, submodule or folder)" : null)
        ?? (!(Number.isSafeInteger(size) && size >= 0 && size <= lim.fileMax) ? `larger than the ${mib(lim.fileMax)} cap on one hub file` : null);
    if (refusal) { out.skipped.push({ path, reason: refusal }); continue; }
    named.push({ record, path, oid, size });
  }
  // A folder that has, or would have, a git directory's layout takes nothing, whatever its files are called.
  const layout = gitDirLayoutPaths(c.repo, records.map((r) => r.path), named.map((n) => n.path));
  const clashes = foldClashes(c.repo, named.map((n) => n.path));
  const candidates = named.filter((n) => {
    if (layout.has(n.path)) { out.skipped.push({ path: n.path, reason: "a folder with a git repository's layout (HEAD with objects or refs, or commondir)" }); return false; }
    if (clashes.has(n.path)) { out.skipped.push({ path: n.path, reason: "a name that collides with another after case and Unicode folding (in the record or on disk)" }); return false; }
    return true;
  });
  const gitRefused = gitRefusedPaths(c.repo, candidates);
  // Sizes only, from ls-tree and lstat: no blob and no Mac file is read before the caps are known to hold.
  const todo: Array<{ path: string; file: string; oid: string; size: number; curSize: number | null }> = [];
  for (const { path, oid, size } of candidates) {
    if (gitRefused.has(path)) { out.skipped.push({ path, reason: "git refuses the path (verify_path)" }); continue; }
    if (!plainPath(c.repo, path)) { out.skipped.push({ path, reason: "a symlink or non-folder on the way in the Mac's tree" }); continue; }
    const file = join(c.repo, path);
    let curSize: number | null = null;
    try {
      const st = lstatSync(file);
      if (st.isFile() && st.size > lim.fileMax) { out.skipped.push({ path, reason: `the Mac's file here is larger than the ${mib(lim.fileMax)} cap; left in place` }); continue; }
      if (st.isFile()) curSize = st.size;
    } catch { curSize = null; }
    todo.push({ path, file, oid, size, curSize });
  }
  // The window never deletes, so files the record has stopped naming stay on disk and count toward the cap.
  const projected = HUB_OWNED.reduce((n, p) => n + treeBytes(join(c.repo, p)), 0) + todo.reduce((n, t) => n + t.size - (t.curSize ?? 0), 0);
  if (projected > lim.treeMax) {
    for (const t of todo) out.skipped.push({ path: t.path, reason: `the hub-owned tree would pass its ${mib(lim.treeMax)} cap; nothing is taken this tick` });
    return out;
  }
  const stamp = stampOf(now);
  const usage = conflictsUsage(c.repo);
  let written = 0;
  for (const t of todo) {
    due();
    let cur: Buffer | null = null;
    if (t.curSize !== null) { try { cur = readFileSync(t.file); } catch { cur = null; } }
    const curId = cur ? objectIdOf(cur, o) : null;
    if (cur && curId === null) { out.skipped.push({ path: t.path, reason: "the Mac's file could not be hashed; left in place" }); continue; }
    if (curId === t.oid) { out.base[t.path] = t.oid; continue; } // already on disk: confirmed
    const want = blob(rec, t.path, o);
    // The blob must be what ls-tree sized; a running total stops the take if it ever is not.
    if (want === null || want.length !== t.size) { out.skipped.push({ path: t.path, reason: "the blob could not be read at the size the record gave" }); continue; }
    written += want.length;
    if (written > lim.treeMax) { out.skipped.push({ path: t.path, reason: `the hub-owned tree would pass its ${mib(lim.treeMax)} cap; nothing more is taken this tick` }); continue; }
    if (cur) {
      // The baseline: the object id last written to or found on disk here; with none yet, the record last taken
      // or, before the first take, the Mac's own HEAD.
      let baseId: string | null = out.base[t.path] ?? null;
      if (baseId === null) { try { baseId = entryAt(lastRec ?? "HEAD", t.path, o)?.split(" ")[1] ?? null; } catch { baseId = null; } }
      if (curId !== baseId) {
        const rel = `.hub-sync/conflicts/${stamp}/${t.path}`;
        const stamps = usage ? usage.stamps.size + (usage.stamps.has(stamp) ? 0 : 1) : Number.POSITIVE_INFINITY;
        if (!usage || stamps > lim.conflictStamps || usage.bytes + cur.length > lim.conflictBytes) {
          out.full = true;
          out.skipped.push({ path: t.path, reason: "the conflicts folder is full; the Mac's file is left in place" });
          continue;
        }
        if (!plainPath(c.repo, rel)) { out.skipped.push({ path: t.path, reason: "the conflicts folder is not a plain folder; the Mac's file is left in place" }); continue; }
        // A save already there is never overwritten.
        if ((() => { try { lstatSync(join(c.repo, rel)); return true; } catch { return false; } })()) { out.skipped.push({ path: t.path, reason: "the conflicts folder already holds a saved copy here; the Mac's file is left in place" }); continue; }
        try {
          mkdirSync(dirname(join(c.repo, rel)), { recursive: true });
          writeHubFile(join(c.repo, rel), cur);
        } catch (e) {
          out.skipped.push({ path: t.path, reason: `the Mac's file could not be saved (${errCode(e)}); left in place` });
          continue;
        }
        usage.stamps.add(stamp);
        usage.bytes += cur.length;
        out.conflicts.push(t.path);
      }
    }
    try {
      mkdirSync(dirname(t.file), { recursive: true });
      writeHubFile(t.file, want);
    } catch (e) {
      out.skipped.push({ path: t.path, reason: `could not be written safely (${errCode(e)})` });
      continue;
    }
    out.base[t.path] = t.oid;
    out.written.push(t.path);
  }
  return out;
}

/** An errno code as fixed text (`EEXIST`), never a message. */
const errCode = (e: unknown): string => { const code = (e as NodeJS.ErrnoException)?.code; return typeof code === "string" && /^E[A-Z0-9]{1,15}$/.test(code) ? code : "error"; };

// ── Step 7: the snapshot, built in a throwaway repo ─────────────────────────

/** `released`: the `Mac-Released` values for what this snapshot ships only because of a release (round three, M3). */
interface Snapshot { tree: string; holds: Hold[]; torn: string[]; released: string[] }

/**
 * The Mac's tree over `rec` with every hold applied (design 3.1 step 7). Runs with GIT_DIR in the throwaway,
 * GIT_WORK_TREE at the Mac's repo and a temp index, so the real index, HEAD and object store are untouched.
 * `quarantined` are paths a scanner flagged in an earlier attempt of this tick.
 */
function buildSnapshot(c: WindowConfig, t: ReturnType<typeof throwaway>, rec: string, quarantined: Hold[], rel: ReleaseCheck, idx: string): Snapshot {
  const to: GitOptions = { cwd: c.repo, env: { GIT_DIR: t.gitDir, GIT_WORK_TREE: c.repo, GIT_INDEX_FILE: idx } };
  rmSync(idx, { force: true });
  must(["read-tree", rec], to, "read-tree record");
  // git refuses an exclude pathspec that names an ignored folder that exists, so .hub-sync (gitignored) is
  // dropped from the index after the add instead of being excluded in it.
  must(["add", "-A", "--", ".", ":(exclude)MEMORY/HUB"], to, "add -A (temp index)");
  must(["rm", "-r", "-q", "--cached", "--ignore-unmatch", "--", ".hub-sync"], to, "drop .hub-sync");
  const tree0 = must(["write-tree"], to, "write-tree").trim();
  const { holds } = holdsFor({ base: rec, tip: tree0, guardFile: c.guardFile, released: rel, o: t.o });
  // Torn last line: a changed *.jsonl whose last byte is not a newline ships its previous version.
  const torn: string[] = [];
  for (const ch of changes(rec, tree0, macPathspec(), t.o)) {
    if (ch.status === "D" || !ch.path.endsWith(".jsonl") || !REGULAR.has(ch.newMode)) continue;
    const b = blob(tree0, ch.path, t.o);
    if (b && b.length > 0 && b[b.length - 1] !== 0x0a) torn.push(ch.path);
  }
  const all: Hold[] = [...holds, ...quarantined, ...torn.map((p) => ({ path: p, rule: "torn" as const }))];
  const seen = new Set<string>();
  const uniq = all.filter((h) => (seen.has(h.path) ? false : (seen.add(h.path), true)));
  revertToRec(uniq.map((h) => h.path), rec, to);
  const tree = must(["write-tree"], to, "write-tree after holds").trim();
  // Every hold must have applied: nothing left for the rules to hold, and each held path at the record's version.
  // The same pass collects what a release lifts on the final tree: each path at the exact content that ships.
  const lifted: ReleaseQuery[] = [];
  const check = (q: ReleaseQuery) => { const ok = rel(q); if (ok) lifted.push(q); return ok; };
  const left = holdsFor({ base: rec, tip: tree, guardFile: c.guardFile, released: check, o: t.o }).holds;
  const regressed = uniq.filter((h) => entryAt(tree, h.path, t.o) !== entryAt(rec, h.path, t.o)).length;
  if (left.length || regressed) throw new Error(`a hold did not apply (${regressed} path(s) not at the record's version; still held: ${[...new Set(left.map((h) => h.rule))].join(", ") || "none"}); nothing ships`);
  // The keeper honours a batch's own trailers only, for TRAILER_RELEASABLE rules, each path by id at the content it
  // names. Other released rules (an employer path or term) ship here and wait for a release made on the hub.
  const values = lifted.filter((q) => TRAILER_RELEASABLE.has(q.rule)).map((q) => (q.blob === null ? q.path : releaseTrailerValue(q.path, q.blob)));
  return { tree, holds: uniq, torn, released: [...new Set(values)] };
}

/** Put paths in the temp index back to `rec`'s version; a path `rec` lacks is dropped from the index. */
function revertToRec(paths: string[], rec: string, to: GitOptions) {
  if (!paths.length) return;
  const inRec = new Map<string, string>();
  for (const ch of chunks(paths)) {
    const out = must(["ls-tree", "-r", "-z", "--full-tree", rec, "--", ...ch.map(literal)], to, "ls-tree held");
    for (const r of out.split("\0").filter(Boolean)) inRec.set(r.slice(r.indexOf("\t") + 1), r);
  }
  const back = paths.filter((p) => inRec.has(p)).map((p) => inRec.get(p)!);
  if (back.length) must(["update-index", "-z", "--index-info"], { ...to, input: back.join("\0") + "\0" }, "update-index held");
  const drop = paths.filter((p) => !inRec.has(p));
  for (const ch of chunks(drop)) must(["update-index", "--force-remove", "-z", "--stdin"], { ...to, input: ch.join("\0") + "\0" }, "force-remove held");
}

// ── The tick ────────────────────────────────────────────────────────────────

export interface TickOptions {
  shadow: boolean;
  dry?: boolean;
  timing?: boolean;
  /** Overrides TICK_DEADLINE_MS (tests). */
  deadlineMs?: number;
}
export interface TickResult {
  result: string;
  seq?: number;
  commit?: string;
  pushed?: boolean;
  holds?: Array<{ path: string; rule: string }>;
  folded?: number;
  pinned?: number;
  /** Hub-named paths by `path-id:` only (hubId). */
  /** `skipped` shows at most HUB_SKIPS_SHOWN refusals; `refused` is their total. */
  hub?: { written: number; conflicts: string[]; skipped: HubSkip[]; refused: number };
  forward?: string;
  ms?: Record<string, number>;
}

/** The tick ran past its deadline (round three, L6). */
class Overdue extends Error {}

/** The local last-good-tick stamp `status` reads (round three, L6): `{at}`, written after every good tick. */
const lastGoodPath = (c: Pick<WindowConfig, "stateDir">) => join(c.stateDir, "last-good-tick");
function stampLastGood(c: WindowConfig, now: Date) {
  const p = lastGoodPath(c);
  writeFileSync(`${p}.tmp`, JSON.stringify({ at: iso(now) }) + "\n", { mode: 0o600 });
  renameSync(`${p}.tmp`, p);
}

/** A failure as the log may keep it: git's stderr, which can quote a record's paths, is cut from `git <step> failed (exit N): ...`. */
const failureText = (e: unknown): string => {
  const m = String((e as Error)?.message ?? e).split("\n")[0];
  return /^(git .+? failed \(exit -?\d+\))/.exec(m)?.[1] ?? m;
};

export async function tick(c0: WindowConfig, opts: TickOptions): Promise<TickResult> {
  // A dry run posts nothing and keeps no state.
  const c: WindowConfig = opts.dry ? { ...c0, vigil: () => {} } : c0;
  const now = (c.now ?? (() => new Date()))();
  const s = loadState(c);
  const ms: Record<string, number> = {};
  const t0 = Date.now();
  const mark = (k: string, from: number) => { ms[k] = Date.now() - from; };
  const limit = opts.deadlineMs ?? TICK_DEADLINE_MS;
  const deadline = t0 + limit;
  const clock: TickClock = {
    due: () => { if (Date.now() >= deadline) throw new Overdue(`the tick ran past its deadline (${Math.round(limit / 1000)} s); the next tick starts over`); },
    // Never 0: spawnSync reads a timeout of 0 as none.
    budget: (cap: number) => Math.max(1_000, Math.min(cap, deadline - Date.now())),
  };

  // 1. Lag check, before the lock, so a stuck tick cannot hide its own failure.
  if (!opts.dry) { pruneAlerts(s, now); lagCheck(c, s, now); saveState(c, s); }

  // 2. Lock.
  const lock = takeLock(c, now);
  if (!lock.ok) return { result: "another tick holds the lock" };
  if (lock.takeover) {
    log(c, { at: iso(now), event: "lock takeover", detail: lock.takeover });
    if (!opts.dry) alert(c, s, { key: "lock-takeover", severity: "medium", title: "a window tick took over a stale lock: the tick before it hung or died", summary: `the lock's process was gone or the lock was older than ${LOCK_STALE_MS / 60_000} minutes; this tick carried on` }, now);
  }
  // Counted as failed until it finishes: a tick that is killed or hangs still adds to the streak the lag check reads.
  if (!opts.dry) { s.failStreak++; saveState(c, s); }
  let r: TickResult;
  try {
    r = await tickInner(c, s, opts, now, mark, clock);
    if (!opts.dry && !r.result.startsWith("failed")) {
      s.failStreak = 0;
      s.lastOk = iso(now);
      try { stampLastGood(c, now); } catch { log(c, { at: iso(now), event: "the last-good-tick stamp could not be written" }); }
    }
  } catch (e) {
    r = { result: `failed: ${failureText(e)}` };
    if (e instanceof Overdue && !opts.dry) alert(c, s, { key: "tick-deadline", severity: "high", title: "a window tick ran past its deadline and stopped", summary: `deadline ${Math.round(limit / 60_000)} min; the next tick starts over` }, now);
  } finally {
    if (!opts.dry) { pruneAlerts(s, now); saveState(c, s); }
    dropLock(c);
  }
  ms.total = Date.now() - t0;
  if (opts.timing) r.ms = ms;
  log(c, { at: iso(now), mode: opts.dry ? "dry" : opts.shadow ? "shadow" : "m2", result: r.result, seq: r.seq ?? null, commit: r.commit ?? null, pushed: r.pushed ?? false, holds: r.holds ?? [], folded: r.folded ?? 0, pinned: r.pinned ?? 0, hub: r.hub ?? null, forward: r.forward ?? null, ms });
  return r;
}

interface TickClock { due: () => void; budget: (capMs: number) => number }

export type ForwardCheck = { kind: "ok" } | { kind: "waiting" } | { kind: "outbox-mismatch" } | { kind: "foreign"; count: number; ids: string };

/** Every blob entry under the Mac-owned tree of `ref` named in `want`, as `<mode> <id>`; one ls-tree per ref. */
function entriesAt(ref: string, want: Set<string>, o: GitOptions, due: () => void): Map<string, string> {
  const out = new Map<string, string>();
  const listing = must(["ls-tree", "-r", "-z", "--full-tree", ref], o, "ls-tree entries");
  let n = 0;
  for (const rec of listing.split("\0")) {
    if (++n % 1_000 === 0) due();
    const tab = rec.indexOf("\t");
    if (tab < 0) continue;
    const path = rec.slice(tab + 1);
    if (!want.has(path)) continue;
    const [mode, , id] = rec.slice(0, tab).split(" ");
    out.set(path, `${mode} ${id}`);
  }
  return out;
}

/**
 * Whether main may move to `rec` (round three, M4), from what the Mac recorded itself, never from what the remote
 * or the record says. With a batch shipped, the remote mailbox must still hold that exact commit and the record must
 * say it applied that exact commit; the batch (fetched back under that id) is the baseline. With none shipped, the
 * Mac's own HEAD is. Over Mac-owned paths the record may differ from the baseline only on exempted paths: the
 * batch's own Mac-Held, Mac-Quarantined and Mac-Torn trailers, the keeper's Quarantined trailer and status.json
 * holds and quarantines. None of those is trusted by name: an exempted path passes only when the record's entry
 * there equals the entry in the Mac's HEAD or in `s.trustedRec` (the last record that passed this check, or the
 * Mac's HEAD when it first shipped), never a record the hub shaped. More than FORWARD_PATHS_MAX changed or exempted
 * paths is foreign. Entries come from the diff for the record and one ls-tree per trusted ref, with `due`
 * (the tick's deadline) checked as it goes. Anything else, a foreign push or a hub process writing a Mac-owned
 * file, is foreign: HEAD, the index and the tree stay as they are, and nothing is built on the record.
 */
export function forwardCheck(c: WindowConfig, s: WindowState, rec: string, applied: AppliedMark, o: GitOptions, due: () => void): ForwardCheck {
  const max = c.forwardMax ?? FORWARD_PATHS_MAX;
  const shipped = s.lastShipped;
  if (shipped) {
    if (revParse("refs/remotes/origin/mac-outbox", o) !== shipped.commit) return { kind: "outbox-mismatch" };
    if (applied.commit !== shipped.commit) return { kind: "waiting" };
  }
  const tooMany = (n: number): ForwardCheck => ({ kind: "foreign", count: n, ids: `more than ${max} paths to check` });
  const base = shipped ? shipped.commit : "HEAD";
  const exempt = new Set<string>();
  const keep = (msg: string, keys: string[]) => {
    const t = parseTrailers(msg);
    for (const k of keys) for (const v of t.get(k) ?? []) { const p = v.replace(/\s+\S+$/, "").trim(); if (p) exempt.add(p); }
  };
  let diff: Change[];
  try {
    if (shipped) keep(message(shipped.commit, o), ["Mac-Held", "Mac-Quarantined", "Mac-Torn"]);
    if (applied.at) keep(message(applied.at, o), ["Quarantined"]);
    diff = changes(base, rec, macPathspec(), o);
  } catch { return { kind: "foreign", count: 1, ids: "a commit or path that could not be read" }; }
  due();
  if (diff.length > max) return tooMany(diff.length);
  const st = keeperStatus(c.repo);
  if (st?.ok) for (const h of [...st.status.holds, ...st.status.quarantined]) exempt.add(h.path);
  if (exempt.size > max) return tooMany(exempt.size);
  const extra: Change[] = [];
  const asked: Change[] = [];
  for (const d of diff) (exempt.has(pathLabel(d.path)) || exempt.has(pathLabel(d.path, true)) ? asked : extra).push(d);
  if (asked.length) {
    const want = new Set(asked.map((d) => d.path));
    let known: Array<Map<string, string>>;
    try { known = [...new Set(["HEAD", ...(s.trustedRec ? [s.trustedRec] : [])])].map((ref) => entriesAt(ref, want, o, due)); }
    catch { return { kind: "foreign", count: asked.length, ids: "a trusted version that could not be read" }; }
    for (const d of asked) {
      due();
      const e = d.status === "D" ? null : `${d.newMode} ${d.newId}`;
      if (!known.some((m) => (m.get(d.path) ?? null) === e)) extra.push(d);
    }
  }
  return extra.length ? { kind: "foreign", count: extra.length, ids: idList(extra.map((d) => d.path)) } : { kind: "ok" };
}

/** Labels for the Mac's own paths in an alert: up to ten, then a count. */
const labelList = (paths: string[]): string => paths.slice(0, 10).join(", ") + (paths.length > 10 ? `, and ${paths.length - 10} more` : "");
/** Hold rules whose paths come from the record (a deletion), not from the Mac's tree: shown by id. */
const DELETION_RULES: ReadonlySet<string> = new Set(["mass-delete", "protected-delete"]);
/** A hold as the log, the tick result and an alert show it. */
const holdShown = (h: Hold) => ({ path: DELETION_RULES.has(h.rule) ? hubId(h.path) : pathLabel(h.path), rule: h.rule });

async function tickInner(c: WindowConfig, s: WindowState, opts: TickOptions, now: Date, mark: (k: string, from: number) => void, clock: TickClock): Promise<TickResult> {
  const shadow = opts.shadow || !!opts.dry;
  const o: GitOptions = { cwd: c.repo };
  // 3. Disk floor. A reading or a floor that is not a finite number counts as under it: nothing ships (L2).
  const free = c.freeBytes();
  const floor = c.floorBytes;
  if (!Number.isFinite(free) || !Number.isFinite(floor) || floor <= 0 || free < floor) {
    const readable = Number.isFinite(free) && Number.isFinite(floor) && floor > 0;
    const why = readable ? `${(free / GIB).toFixed(1)} GiB free is under the ${(floor / GIB).toFixed(1)} GiB floor` : "the free space or the floor could not be read as a number";
    if (!opts.dry) alert(c, s, { key: "disk-floor", severity: "high", title: "the Mac is below its free-space floor, or cannot read it: memory is not shipping", summary: why }, now);
    return { result: `failed: ${why}; nothing ships` };
  }
  clock.due();

  // 4. Fetch with the default refspec, by URL (no named remote is used or made). git checks every object it
  // receives (fetch.fsckObjects), and a tree entry named .git (any case, HFS ignorables, 8.3 form), `.` or `..`
  // fails the fetch, so a hostile record never lands in the Mac's store. Objects already held are not re-checked;
  // bringHubFiles checks every path again before it writes.
  let t = Date.now();
  const fsck = ["fetch.fsckObjects=true", "fetch.fsck.hasDotgit=error", "fetch.fsck.hasDot=error", "fetch.fsck.hasDotdot=error", "fetch.fsck.fullPathname=error", "fetch.fsck.emptyName=error"].flatMap((kv) => ["-c", kv]);
  const f = git([...fsck, "fetch", "-q", "--no-write-fetch-head", c.remote, "+refs/heads/*:refs/remotes/origin/*"], { ...o, env: c.remoteEnv, timeoutMs: clock.budget(120_000) });
  mark("fetch", t);
  if (!f.ok) {
    // git's fsck message id (a fixed name such as hasDotgit) says why; the object and path text are not kept.
    const check = /error: object [0-9a-f]+: ([A-Za-z]+):/.exec(f.err)?.[1];
    return { result: `failed: fetch from the record's remote failed (exit ${f.code}${check ? `, git object check ${check}` : ""}); the Mac's state waits in its working tree` };
  }
  const rec = revParse("refs/remotes/origin/main", o);
  if (!rec) return { result: "failed: the remote has no main" };
  clock.due();
  if (!shadow) git(["gc", "--auto", "-q"], { ...o, timeoutMs: clock.budget(600_000) });

  // The newest batch the record applied; its sequence counts only up to the Mac's own (L1).
  const applied = lastApplied(rec, o, s.seq);
  if (!applied.seqValid) alert(c, s, { key: "applied-seq", severity: "medium", title: "the record's Applied-Mac-Seq is not a number the Mac could have sent: it is ignored", summary: `accepted: 1 to 12 digits, no more than ${s.seq}` }, now);
  const recSeq = applied.seq;
  // A fold the record has applied but does not descend from could not ship as history: pin it.
  if (s.fold && recSeq >= s.fold.seq && !isAncestor(s.fold.head, rec, o)) {
    pin(c, s, s.fold.seq, s.fold.head, "the record took the batch but not its history", shadow, now);
    s.fold = null;
  } else if (s.fold && isAncestor(s.fold.head, rec, o)) s.fold = null;

  // 5. Hub-owned files back (m2 only). Everything the hub named is shown by id only.
  let hub: TickResult["hub"];
  if (!shadow) {
    t = Date.now();
    const h = bringHubFiles(c, rec, s.lastRec, now, { base: s.hubBase, due: clock.due });
    s.hubBase = h.base;
    if (!h.skipped.length) s.lastRec = rec;
    if (h.full) alert(c, s, { key: "conflicts-full", severity: "high", title: "the conflicts folder is full: a Mac file the hub would replace was left in place", summary: `clear .hub-sync/conflicts to let the hub's version in; ${h.skipped.filter((x) => x.reason.startsWith("the conflicts folder is full")).length} path(s) waiting, nothing was removed` }, now);
    const refused = h.skipped.length;
    const skipped = h.skipped.slice(0, HUB_SKIPS_SHOWN).map((x) => ({ path: hubId(x.path), reason: x.reason }));
    hub = { written: h.written.length, conflicts: h.conflicts.slice(0, HUB_SKIPS_SHOWN).map(hubId), skipped, refused };
    if (refused) {
      log(c, { at: iso(now), event: "hub paths refused", rec, refused, skipped });
      alert(c, s, { key: "hub-refused", severity: "high", title: "the window refused hub-owned paths from the record", summary: `${refused} path(s): ${skipped.slice(0, 10).map((x) => `${x.path} (${x.reason})`).join("; ")}${refused > 10 ? `; and ${refused - 10} more` : ""}` }, now);
    }
    if (h.conflicts.length) alert(c, s, { key: "hub-conflict", severity: "medium", title: "a Mac process wrote a hub-owned file", summary: `saved under .hub-sync/conflicts and replaced: ${idList(h.conflicts)}` }, now);
    mark("hub", t);
    clock.due();
  }

  // 6. Move the Mac's main forward, never back, and only to a record that carries nothing on Mac-owned paths
  // beyond what the Mac shipped (m2 only).
  const head = revParse("HEAD", o);
  if (!head) return { result: "failed: the Mac's repo has no HEAD" };
  const pinList = pins(c.repo);
  const pinnedNow = pinList.some((p) => isAncestor(p.id, head, o));
  let forward: string | undefined;
  let foreign = false;
  const canMove = head !== rec && !pinnedNow && isAncestor(head, rec, o);
  if (!shadow && head === rec) s.trustedRec = rec;
  // With a batch out, the record is classified every tick (its baseline is the batch, not HEAD), so a foreign
  // record is never built on even when main could not move anyway.
  if (!shadow && head !== rec && (canMove || s.lastShipped)) {
    const check = forwardCheck(c, s, rec, applied, o, clock.due);
    if (check.kind === "ok") {
      s.trustedRec = rec;
      forward = canMove ? forwardMain(c.repo, rec, "memory-window: fast-forward to the record").detail : undefined;
    } else if (check.kind === "waiting") {
      forward = "not moved: the record has not yet applied the newest batch";
      const age = s.lastShipped ? now.getTime() - Date.parse(s.lastShipped.time) : 0;
      if (s.lastShipped && !(age <= 30 * 60_000)) alert(c, s, { key: "record-behind", severity: "medium", title: "the record has not applied the Mac's newest batch: main stays put", summary: `batch ${s.lastShipped.seq} shipped ${s.lastShipped.time}` }, now);
    } else if (check.kind === "outbox-mismatch") {
      forward = "not moved: the mailbox no longer holds the batch the Mac shipped";
      log(c, { at: iso(now), event: "forward refused", rec, why: "outbox mismatch" });
      alert(c, s, { key: "outbox-mismatch", severity: "high", title: "the mailbox no longer holds the batch the Mac shipped: HEAD, the index and the tree were left alone", summary: `batch ${s.lastShipped?.seq ?? "?"} shipped ${s.lastShipped?.time ?? "?"}; someone else wrote mac-outbox` }, now);
    } else {
      foreign = true;
      forward = `not moved: the record differs from the last batch on ${check.count} Mac-owned path(s) beyond its holds`;
      log(c, { at: iso(now), event: "forward refused", rec, paths: check.count });
      alert(c, s, { key: "forward-refused", severity: "high", title: "the record carries Mac-owned changes the Mac did not ship: HEAD, the index and the tree were left alone", summary: `${check.count} Mac-owned path(s) beyond the last batch's held and quarantined paths: ${check.ids}` }, now);
    }
  }
  if (foreign) return { result: "not shipped: the record carries Mac-owned changes the Mac did not ship, so nothing is built on it", seq: s.seq, hub, forward };
  const headNow = revParse("HEAD", o)!;
  clock.due();

  // 7 to 10. Build, fold, commit, scan; rebuild until clean.
  const seq = Math.max(s.seq, recSeq) + 1;
  t = Date.now();
  const tw = throwaway(objectsDir(c.repo), "hub-window-");
  try {
    // The throwaway reads the working tree the way the real repo does: its exclude file and the core settings
    // that change what `git add` stores (line endings, case, unicode form, file modes).
    const realGit = must(["rev-parse", "--absolute-git-dir"], o).trim();
    const exclude = join(realGit, "info", "exclude");
    mkdirSync(join(tw.gitDir, "info"), { recursive: true });
    if (existsSync(exclude)) copyFileSync(exclude, join(tw.gitDir, "info", "exclude"));
    for (const k of ["core.autocrlf", "core.eol", "core.safecrlf", "core.ignorecase", "core.precomposeunicode", "core.filemode", "core.symlinks"]) {
      const v = git(["config", "--get", k], o);
      if (v.ok && v.out.trim()) must(["config", k, v.out.trim()], tw.o, "config throwaway");
    }
    const idx = join(tw.dir, "index");
    // Releases (M3). The log is the Mac's own, each path bound to its content; what reaches the record is
    // snap.released, by id and content only.
    const rel = releaseCheck(c);

    // 8. What can be folded: local commits the record lacks, unless pinned or held.
    let fold: string | null = null;
    let pinned = 0;
    if (headNow !== rec && !pinnedNow && !isAncestor(headNow, rec, o)) {
      const h = historyHolds({ base: rec, tip: headNow, guardFile: c.guardFile, released: rel, o });
      if (h.error || h.holds.length) {
        pin(c, s, seq, headNow, h.error ? `its history could not be checked (${h.error})` : `held in its history (${[...new Set(h.holds.map((x) => x.rule))].sort().join(", ")})`, shadow, now);
        pinned = 1;
      } else fold = headNow;
    }

    const quarantined: Hold[] = [];
    let opaque = false;
    let snap: Snapshot | null = null;
    let cand = "";
    let findings: Finding[] = [];
    for (let attempt = 0; ; attempt++) {
      clock.due();
      snap = buildSnapshot(c, tw, rec, quarantined, rel, idx);
      const outbox = revParse("refs/remotes/origin/mac-outbox", o);
      const outboxTree = outbox ? git(["rev-parse", `${outbox}^{tree}`], o).out.trim() : null;
      // Nothing to ship only when the record already has this state and the mailbox holds nothing it has not taken.
      const outboxApplied = !outbox || applied.commit === outbox || outboxTree === snap.tree;
      if (attempt === 0 && !fold && snap.tree === must(["rev-parse", `${rec}^{tree}`], o).trim() && outboxApplied) {
        mark("build", t);
        for (const p of snap.torn) s.torn[p] = (s.torn[p] ?? 0) + 1;
        tornAlerts(c, s, snap.torn, now);
        return { result: "nothing to ship", seq: s.seq, holds: snap.holds.map(holdShown), folded: 0, pinned, hub, forward };
      }
      // 9. Commit.
      const label = (p: string) => pathLabel(p, opaque);
      const trailers: Array<[string, string]> = [["Mac-Seq", String(seq)], ["Mac-Time", iso(now)], ["Mac-Host", c.host]];
      if (fold) for (const x of must(["log", "--format=%H %s", `${rec}..${fold}`], o).split("\n").filter(Boolean).slice(0, 50)) {
        const [id, ...subj] = x.split(" ");
        trailers.push(["Mac-Folded", opaque ? id : `${id} ${subj.join(" ").slice(0, 72)}`]);
      }
      for (const hd of snap.holds) trailers.push([hd.rule === "scanner" ? "Mac-Quarantined" : hd.rule === "torn" ? "Mac-Torn" : "Mac-Held", `${label(hd.path)} ${hd.rule}`]);
      // Only releases this batch needs (a path whose shipped content differs from the record's), never a raw path.
      for (const v of snap.released) trailers.push(["Mac-Released", v]);
      cand = commitTree(snap.tree, fold ? [rec, fold] : [rec], formatMessage(`mac batch ${seq}`, trailers), { ...tw.o, who: WINDOW, authorDate: now, committerDate: now });
      must(["update-ref", "refs/heads/window-candidate", cand], tw.o, "update-ref candidate");
      // 10. Scan everything the push carries beyond the record.
      const ts = Date.now();
      const scan = scanRange(tw.gitDir, rec, cand, { ...c.scanners, timeoutMs: clock.budget(c.scanners.timeoutMs ?? 600_000) });
      mark(`scan${attempt}`, ts);
      if (!scan.ok) {
        const why = failureText(scan.error ?? "unknown");
        if (!opts.dry) alert(c, s, { key: "scanner", severity: "high", title: "the window's scanners could not finish: nothing ships", summary: why.slice(0, 200) }, now);
        return { result: `failed: scan could not finish (${why}); nothing ships` };
      }
      findings = scan.findings;
      if (!findings.length) break;
      if (attempt >= 4) throw new Error(`a scanner still flags the batch after ${attempt} rounds; nothing ships`);
      if (findings.some((x) => x.file === COMMIT_MESSAGE && x.commit === cand)) {
        if (opaque) throw new Error("a scanner flags the window's own message with every path named by id; nothing ships");
        opaque = true;
      }
      for (const x of findings) {
        if (x.file === COMMIT_MESSAGE && x.commit === cand) continue;
        // A finding in a folded commit, or on a path the snapshot leaves at the record's version (a copy-order
        // artefact of the fold), drops the fold: the batch ships single-parent and the line is pinned.
        const changed = x.file !== COMMIT_MESSAGE && entryAt(snap.tree, x.file, tw.o) !== entryAt(rec, x.file, tw.o);
        if (x.commit !== cand || !changed) {
          if (fold) { pin(c, s, seq, fold, "a scanner flagged a commit in its history", shadow, now); fold = null; pinned = 1; }
          continue;
        }
        if (!quarantined.some((q) => q.path === x.file)) quarantined.push({ path: x.file, rule: "scanner" });
      }
    }
    mark("build", t);
    for (const p of Object.keys(s.torn)) if (!snap!.torn.includes(p)) delete s.torn[p];
    for (const p of snap!.torn) s.torn[p] = (s.torn[p] ?? 0) + 1;
    tornAlerts(c, s, snap!.torn, now);
    const heldOut = snap!.holds.map(holdShown);
    if (opts.dry) return { result: "dry run: built and scanned, nothing sent", seq, commit: cand, pushed: false, holds: heldOut, folded: fold ? 1 : 0, pinned, hub, forward };

    // 11. Push to the mailbox branch only.
    clock.due();
    if (c.privateCheck) {
      const a = await c.privateCheck();
      if (a !== "private") {
        alert(c, s, { key: "private", severity: "high", title: "the record's repository is not confirmed private: nothing ships", summary: `answer: ${a}` }, now);
        return { result: `failed: the repository is not confirmed private (${a}); nothing ships`, seq, holds: heldOut };
      }
    }
    clock.due();
    t = Date.now();
    const pre = c.hooksPath ? ["-c", `core.hooksPath=${c.hooksPath}`] : ["-c", "core.hooksPath=/dev/null"];
    const p = git([...pre, "push", "-q", c.remote, `+${cand}:${OUTBOX}`], { ...tw.o, env: { ...tw.o.env, ...c.remoteEnv }, timeoutMs: clock.budget(180_000) });
    mark("push", t);
    if (!p.ok) {
      if (s.failStreak >= LAG_TICKS) alert(c, s, { key: "push", severity: "high", title: "the window cannot push its batch", summary: `exit ${p.code}` }, now);
      return { result: `failed: push to the mailbox failed (exit ${p.code}); the Mac's state waits in its working tree`, seq, holds: heldOut };
    }
    const remote = git(["ls-remote", c.remote, OUTBOX], { ...o, env: c.remoteEnv, timeoutMs: clock.budget(60_000) }).out.split(/\s/)[0];
    if (remote !== cand) return { result: "failed: the mailbox does not hold the batch after the push", seq, holds: heldOut };
    // 12. State.
    s.seq = seq;
    s.lastShipped = { seq, time: iso(now), commit: cand, rec, folded: fold };
    if (!s.trustedRec) s.trustedRec = headNow;
    s.fold = fold ? { seq, head: fold } : null;
    // One alert per hold rule, and one for the scanner's quarantine (fixed keys; paths a deletion names come from the record, so by id).
    const byRule = new Map<string, string[]>();
    for (const hd of snap!.holds) if (hd.rule !== "scanner" && hd.rule !== "torn") byRule.set(hd.rule, [...(byRule.get(hd.rule) ?? []), holdShown(hd).path]);
    for (const [rule, paths] of byRule) alert(c, s, { key: `hold:${rule}`, severity: "low", title: `held on the Mac by rule ${rule}`, summary: `${paths.length} path(s): ${labelList(paths)}; release with window.ts release` }, now);
    const flagged = snap!.holds.filter((h) => h.rule === "scanner").map((h) => pathLabel(h.path));
    if (flagged.length) alert(c, s, { key: "quarantine", severity: "medium", title: "a scanner flagged files: they stay on the Mac", summary: `${flagged.length} path(s), named by path and rule only: ${labelList(flagged)}` }, now);
    return { result: `shipped batch ${seq}`, seq, commit: cand, pushed: true, holds: heldOut, folded: fold ? 1 : 0, pinned, hub, forward };
  } finally {
    tw.dispose();
  }
}

function tornAlerts(c: WindowConfig, s: WindowState, torn: string[], now: Date) {
  const long = torn.filter((p) => (s.torn[p] ?? 0) >= TORN_ALERT_TICKS);
  if (long.length) alert(c, s, { key: "torn", severity: "medium", title: `a JSONL file has had a torn last line for ${TORN_ALERT_TICKS} ticks or more`, summary: `${long.length} file(s): ${labelList(long.map((p) => pathLabel(p)))}` }, now);
}

/** Keep a Mac commit that cannot ship as history reachable under refs/mac-folded/<seq> (never in shadow). */
function pin(c: WindowConfig, s: WindowState, seq: number, head: string, reason: string, shadow: boolean, now: Date) {
  if (shadow) return;
  const existing = pins(c.repo);
  if (existing.some((p) => p.id === head)) return;
  // Never overwrite a pin: a second pin for the same seq gets its own name.
  let ref = `refs/mac-folded/${seq}`;
  if (existing.some((p) => p.ref === ref)) ref = `refs/mac-folded/${seq}-${head.slice(0, 12)}`;
  updateRef(ref, head, "0".repeat(40), `memory-window: pin (${reason})`, { cwd: c.repo });
  s.pins.push({ seq, head, reason, at: iso(now) });
  alert(c, s, { key: "pin", severity: "medium", title: `a Mac commit is pinned as refs/mac-folded/${seq}`, summary: `${reason}; main stays put until window.ts resolve-pin ${seq}` }, now);
}

/**
 * Move main to the record past a pinned line (design 3.1 step 8): the pinned commits stay reachable from
 * refs/mac-folded/<seq>, nothing is rewritten, and the working tree is not written. Staged entries stay staged.
 */
export function resolvePin(c: WindowConfig, seq: number): { ok: boolean; detail: string } {
  const o: GitOptions = { cwd: c.repo };
  const ref = `refs/mac-folded/${seq}`;
  const pinned = revParse(ref, o), head = revParse("HEAD", o), rec = revParse("refs/remotes/origin/main", o);
  if (!pinned || !head || !rec) return { ok: false, detail: `${ref}, HEAD or the record is missing` };
  if (!isAncestor(pinned, head, o) && !isAncestor(head, pinned, o)) return { ok: false, detail: `HEAD is not on the pinned line ${ref}` };
  if (isAncestor(head, rec, o)) return forwardMain(c.repo, rec, "memory-window: forward to the record");
  // Commits made on top of the pin are kept reachable too, before main leaves them.
  if (!isAncestor(head, pinned, o) && !pins(c.repo).some((p) => isAncestor(head, p.id, o))) {
    updateRef(`refs/mac-folded/${seq}-head-${head.slice(0, 12)}`, head, "0".repeat(40), "memory-window: keep the pinned line's head", o);
  }
  if (!pins(c.repo).some((p) => isAncestor(head, p.id, o))) return { ok: false, detail: "HEAD would become unreachable; nothing moved" };
  // main moves to the record by the index protocol; the pinned line stays reachable from refs/mac-folded/.
  return forwardMain(c.repo, rec, `memory-window: resolve pin ${seq}`, { sideways: true });
}

/**
 * What `window.ts status` prints: names, paths and rules only. `last_good_tick` is read from the local stamp a
 * good tick writes, and is `stale` when it is missing or older than STALE_AFTER_MS, so a tick that hangs or dies
 * shows here even though it never reaches its own lag check (round three, L6). `lock` is a tick in flight and its age.
 */
export function statusReport(c: WindowConfig & { label?: string }, now: Date) {
  const s = loadState(c);
  const minutes = (ms: number) => (Number.isFinite(ms) ? Math.floor(ms / 60_000) : null);
  let at: string | null = null;
  try {
    const v = (JSON.parse(readFileSync(lastGoodPath(c), "utf8")) as { at?: unknown }).at;
    if (typeof v === "string" && Number.isFinite(Date.parse(v))) at = v;
  } catch { at = null; }
  const age = at === null ? Number.NaN : now.getTime() - Date.parse(at);
  let lock: { pid: number | null; started: string | null; age_minutes: number | null } | null = null;
  try {
    const l = JSON.parse(readFileSync(join(c.stateDir, "lock"), "utf8")) as { pid?: unknown; started?: unknown };
    const started = typeof l.started === "string" ? l.started : null;
    lock = { pid: Number.isSafeInteger(l.pid) ? (l.pid as number) : null, started, age_minutes: started ? minutes(now.getTime() - Date.parse(started)) : null };
  } catch { lock = null; }
  return {
    mode: readMode(c.stateDir), label: c.label ?? null, loaded: c.label ? loaded(c.label) : null, repo: c.repo,
    seq: s.seq, last_shipped: s.lastShipped, last_ok: s.lastOk, fail_streak: s.failStreak,
    last_good_tick: { at, age_minutes: minutes(age), stale: !(age >= 0 && age <= STALE_AFTER_MS), stale_after_minutes: STALE_AFTER_MS / 60_000 },
    lock, fold: s.fold, pins: pins(c.repo), torn: Object.keys(s.torn).map((p) => pathLabel(p)),
    released: released(c).map((p) => pathLabel(p)),
  };
}

/** Write MEMORY/SYNC/mac-probe.json for the live checks (ISC-224). */
export function probe(c: Pick<WindowConfig, "repo">, now = new Date()): string {
  const nonce = randomBytes(8).toString("hex");
  const file = join(c.repo, "MEMORY/SYNC/mac-probe.json");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(`${file}.tmp`, JSON.stringify({ nonce, at: iso(now) }) + "\n");
  renameSync(`${file}.tmp`, file);
  return nonce;
}

// ── The LaunchAgent ─────────────────────────────────────────────────────────

const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** The window's plist: every 300 s and at load, low priority, its output (names only) in the state folder. */
export function plist(o: { label: string; bun: string; script: string; stateDir: string; env: Record<string, string> }): string {
  const env = Object.entries(o.env).map(([k, v]) => `    <key>${xml(k)}</key><string>${xml(v)}</string>`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${xml(o.label)}</string>
  <key>ProgramArguments</key>
  <array><string>${xml(o.bun)}</string><string>${xml(o.script)}</string><string>tick</string></array>
  <key>StartInterval</key><integer>300</integer>
  <key>RunAtLoad</key><true/>
  <key>ProcessType</key><string>Background</string>
  <key>LowPriorityIO</key><true/>
  <key>Nice</key><integer>10</integer>
  <key>EnvironmentVariables</key>
  <dict>
${env}
  </dict>
  <key>StandardOutPath</key><string>${xml(join(o.stateDir, "window.out.log"))}</string>
  <key>StandardErrorPath</key><string>${xml(join(o.stateDir, "window.err.log"))}</string>
</dict>
</plist>
`;
}

const launchctl = (args: string[]) => { const r = spawnSync("launchctl", args, { encoding: "utf8", timeout: 30_000 }); return { ok: r.status === 0, out: (r.stdout ?? "").trim(), err: (r.stderr ?? "").trim() }; };
const uid = () => String(process.getuid?.() ?? spawnSync("id", ["-u"], { encoding: "utf8" }).stdout.trim());
export const plistPath = (label: string) => join(homedir(), "Library", "LaunchAgents", `${label}.plist`);
export const loaded = (label: string) => launchctl(["print", `gui/${uid()}/${label}`]).ok;

/** The env a LaunchAgent run needs to rebuild this config (the profile's overrides only, never a secret). */
const PROFILE_ENV = ["MEMORY_WINDOW_REPO", "MEMORY_WINDOW_STATE", "MEMORY_WINDOW_REMOTE", "MEMORY_WINDOW_LOG", "MEMORY_WINDOW_HOOKS", "MEMORY_WINDOW_PRIVATE_REPO", "MEMORY_WINDOW_VIGIL", "MEMORY_WINDOW_LABEL", "MEMORY_WINDOW_SSH", "MEMORY_WINDOW_FLOOR_GIB", "MEMORY_WINDOW_GUARD", "LIFEOS_USER_DIR"];

export function install(mode: "shadow" | "m2", label: string, stateDir: string): { ok: boolean; detail: string } {
  const env: Record<string, string> = { PATH: [dirname(process.execPath), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":"), HOME: homedir() };
  for (const k of PROFILE_ENV) if (process.env[k]) env[k] = process.env[k]!;
  writeMode(stateDir, mode);
  const file = plistPath(label);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, plist({ label, bun: process.execPath, script: resolve(import.meta.path), stateDir, env }), { mode: 0o644 });
  launchctl(["enable", `gui/${uid()}/${label}`]);
  if (loaded(label)) launchctl(["bootout", `gui/${uid()}/${label}`]);
  const b = launchctl(["bootstrap", `gui/${uid()}`, file]);
  return { ok: loaded(label), detail: b.ok ? `loaded ${label}, mode ${mode}` : `bootstrap failed: ${b.err.split("\n")[0]}` };
}

export function uninstall(label: string, stateDir: string): { ok: boolean; detail: string } {
  launchctl(["disable", `gui/${uid()}/${label}`]);
  launchctl(["bootout", `gui/${uid()}/${label}`]);
  rmSync(plistPath(label), { force: true });
  writeMode(stateDir, "m1");
  const ok = !loaded(label) && !existsSync(plistPath(label)) && readMode(stateDir) === "m1";
  return { ok, detail: `loaded ${loaded(label)}, plist ${existsSync(plistPath(label))}, mode ${readMode(stateDir)}` };
}

// ── The Mac's own wiring ────────────────────────────────────────────────────

/**
 * Anonymous read of a GitHub repo's visibility (ISC-232): 200 is public, 404 is private or gone (windowPrivacy
 * tells the two apart), anything else unknown.
 */
export async function githubPrivate(repo: string, fetcher: typeof fetch = fetch, timeoutMs = 10_000): Promise<PrivateAnswer> {
  try {
    const r = await fetcher(`https://api.github.com/repos/${repo}`, { headers: { "user-agent": "lifeos-memory-window", accept: "application/vnd.github+json" }, signal: AbortSignal.timeout(timeoutMs) });
    return r.status === 404 ? "private" : r.status === 200 ? "public" : "unknown";
  } catch { return "unknown"; }
}

/**
 * Whether the repo the window pushes to is confirmed private (round three, L3). The repo is read from `remote`,
 * the URL the push itself uses, never from a separate name. An anonymous 404 counts as private only when that
 * URL can still be reached with the Mac's own credentials; otherwise the repo was renamed away or deleted, or
 * access was lost, and the answer is "gone". A URL that names no GitHub repo is "unknown". Only "private" ships.
 */
export async function windowPrivacy(remote: string, o: { cwd: string; env?: Record<string, string>; anon?: (slug: string) => Promise<PrivateAnswer>; reach?: (url: string) => boolean; sshHost?: (alias: string) => string | null }): Promise<PrivateAnswer> {
  const slug = slugFromUrl(remote);
  if (!slug || !onGithub(remote, o.cwd, o.env, o.sshHost)) return "unknown";
  const anon = await (o.anon ?? githubPrivate)(slug);
  if (anon !== "private") return anon;
  const reach = o.reach ?? ((u: string) => git(["ls-remote", "--heads", u, "refs/heads/main"], { cwd: o.cwd, env: o.env, timeoutMs: 60_000 }).ok);
  return reach(remote) ? "private" : "gone";
}

/**
 * The host `ssh` would connect to for `alias`, as the shared check in git.ts reads it: `ssh -G` run with the ssh
 * command git itself would use from `cwd` (GIT_SSH_COMMAND, core.sshCommand, GIT_SSH, ssh). Null when it cannot be told.
 */
export function sshHostname(alias: string, env?: Record<string, string>, cwd: string = process.cwd()): string | null {
  return sshHostOf(alias, env, cwd);
}

/**
 * Whether a push to `remote` reaches GitHub. The rule is the shared one (`pushesToGithub` in git.ts, which the
 * keeper uses too): https://github.com/ as written, or an ssh form, literal github.com included, whose effective
 * host is github.com or ssh.github.com, and no `insteadOf` or `pushInsteadOf` rule that would rewrite it. On top
 * of that, git's own reading of the URL in the environment the push uses must be the URL given.
 */
function onGithub(remote: string, cwd: string, env?: Record<string, string>, sshHost?: (alias: string) => string | null): boolean {
  const resolved = git(["ls-remote", "--get-url", remote], { cwd, env });
  if (!resolved.ok || resolved.out.replace(/\n$/, "") !== remote) return false;
  return pushesToGithub(remote, { cwd, env, sshHost });
}

/** Free bytes on the volume holding `path`, or NaN when df fails or its answer is not a whole number (the tick then ships nothing). */
export function freeBytesAt(path: string): number {
  const r = spawnSync("df", ["-k", path], { encoding: "utf8", timeout: 30_000 });
  if (r.status !== 0) return Number.NaN;
  const field = ((r.stdout ?? "").trim().split("\n").at(-1) ?? "").split(/\s+/)[3] ?? "";
  return /^[0-9]{1,15}$/.test(field) ? Number(field) * 1024 : Number.NaN;
}

/** The Mac's config, from the environment (the rehearsal profile sets MEMORY_WINDOW_*; the real profile sets none). */
export function macConfig(env: NodeJS.ProcessEnv = process.env): WindowConfig & { label: string } {
  const repo = env.MEMORY_WINDOW_REPO ?? env.LIFEOS_USER_DIR ?? resolve(dirname(import.meta.path), "..", "..");
  const stateDir = env.MEMORY_WINDOW_STATE ?? join(homedir(), ".local/state/lifeos/memory-window");
  // MEMORY_WINDOW_PRIVATE_REPO=none turns the private check off (the rehearsal's local remote). Any other value is
  // not read: the repo checked is always the one in the push URL (L3).
  const privateCheckOff = env.MEMORY_WINDOW_PRIVATE_REPO === "none";
  const remote = env.MEMORY_WINDOW_REMOTE ?? "https://github.com/example-owner/lifeos-memory.git";
  const remoteEnv = env.MEMORY_WINDOW_SSH ? { GIT_SSH_COMMAND: env.MEMORY_WINDOW_SSH } : undefined;
  const gitDir = git(["rev-parse", "--absolute-git-dir"], { cwd: repo }).out.trim();
  const hooks = env.MEMORY_WINDOW_HOOKS === "none" ? null : (env.MEMORY_WINDOW_HOOKS ?? (gitDir ? join(gitDir, "hooks") : null));
  const vigilOff = env.MEMORY_WINDOW_VIGIL === "off";
  const vigilCli = join(homedir(), ".claude", "LIFEOS", "VIGIL", "Vigil.ts");
  return {
    label: env.MEMORY_WINDOW_LABEL ?? "com.lifeos.memory-window",
    repo, stateDir,
    remote,
    logFile: env.MEMORY_WINDOW_LOG ?? join(repo, "MEMORY/OBSERVABILITY/memory-window.jsonl"),
    guardFile: env.MEMORY_WINDOW_GUARD ?? join(homedir(), ".claude", "LIFEOS", "TOOLS", "githooks", "pre-commit"),
    scanners: { gitleaks: env.HUB_GITLEAKS ?? DEFAULT_SCANNERS.gitleaks, trufflehog: env.HUB_TRUFFLEHOG ?? DEFAULT_SCANNERS.trufflehog },
    hooksPath: hooks,
    privateCheck: privateCheckOff ? null : () => windowPrivacy(remote, { cwd: repo, env: remoteEnv }),
    host: (spawnSync("hostname", ["-s"], { encoding: "utf8" }).stdout ?? "mac").trim() || "mac",
    vigil: vigilOff ? () => {} : (e) => {
      spawnSync(process.execPath, [vigilCli, "emit", "--source", "memory-window", "--kind", "infra", "--severity", e.severity, "--title", e.title.slice(0, 120), "--summary", e.summary.slice(0, 400), "--ref", e.key.slice(0, 120)], { stdio: "ignore", timeout: 30_000 });
    },
    freeBytes: () => freeBytesAt(repo),
    // A floor that is not a positive number makes every tick fail closed (tickInner), never skips the check.
    floorBytes: Number(env.MEMORY_WINDOW_FLOOR_GIB ?? DEFAULT_FLOOR_GIB) * GIB,
    remoteEnv,
  };
}

if (import.meta.main) {
  const [cmd, ...rest] = process.argv.slice(2);
  const c = macConfig();
  if (cmd === "tick") {
    const dry = rest.includes("--dry");
    const mode = readMode(c.stateDir);
    if (!dry && mode === "m1") { console.log("memory mode is m1: nothing to do"); process.exit(0); }
    const r = await tick(c, { shadow: rest.includes("--shadow") || mode === "shadow", dry, timing: rest.includes("--timing") });
    console.log(JSON.stringify(r));
    process.exit(r.result.startsWith("failed") ? 1 : 0);
  } else if (cmd === "status") {
    const out = statusReport(c, new Date());
    console.log(rest.includes("--json") ? JSON.stringify(out) : JSON.stringify(out, null, 2));
  } else if (cmd === "release" && rest[0] === "--deletions" && rest[1]) {
    try { release(c, { hold: `deletions:${rest[1]}` }, process.env.USER ?? "unknown"); } catch (e) { console.error((e as Error).message); process.exit(1); }
    console.log(`released deletions ${rest[1]}`);
  } else if (cmd === "release" && rest[0]) {
    try { release(c, { path: rest[0] }, process.env.USER ?? "unknown"); } catch (e) { console.error((e as Error).message); process.exit(1); }
    console.log(`released ${pathLabel(rest[0])} at its current content; a later edit needs its own release`);
  } else if (cmd === "resolve-pin" && rest[0]) {
    const r = resolvePin(c, Number(rest[0]));
    console.log(r.detail);
    process.exit(r.ok ? 0 : 1);
  } else if (cmd === "install" && (rest[1] === "shadow" || rest[1] === "m2") && rest[0] === "--mode") {
    const r = install(rest[1], c.label, c.stateDir);
    console.log(r.detail);
    process.exit(r.ok ? 0 : 1);
  } else if (cmd === "uninstall") {
    const r = uninstall(c.label, c.stateDir);
    console.log(r.detail);
    process.exit(r.ok ? 0 : 1);
  } else if (cmd === "probe") {
    console.log(probe(c));
  } else {
    console.error("usage: window.ts tick [--shadow] [--dry] [--timing] | status [--json] | release <path> | release --deletions <id> | resolve-pin <seq> | install --mode shadow|m2 | uninstall | probe");
    process.exit(2);
  }
}

export { deletionHoldId };
