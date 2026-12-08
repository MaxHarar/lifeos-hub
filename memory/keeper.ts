#!/usr/bin/env bun
/**
 * keeper.ts: the hub's committer of the memory record (design 3.2). After cutover it is the only process that
 * commits to or pushes the USER repo's `main`.
 *
 *   bun memory/keeper.ts tick [--shadow] [--final]   one keeper tick (does nothing unless the memory mode allows it)
 *   bun memory/keeper.ts status [--json]             the keeper's state: names, paths and rules only
 *   bun memory/keeper.ts release <hold-id|path>      release a hub-side hold (logged)
 *   bun memory/keeper.ts probe                       write MEMORY/HUB/probe.json {nonce, at} for the live checks
 *   bun memory/keeper.ts nightly                     both scanners over the record's whole history, without the lock
 *   bun memory/keeper.ts prompt                      rebuild the run prompt from the last mirror (the m2 pull unit calls it)
 *
 * Inert until cutover: `tick` reads `~/hub-state/memory-mode`. Absent or `m1`, it exits 0 and touches nothing.
 * `shadow` lets only `tick --shadow` run, against `~/lifeos-memory-shadow`, never pushing, never mirroring.
 * `m2` lets plain `tick` run against `~/lifeos-memory`.
 * Every git call runs with hooks and fsmonitor off. Nothing here prints file content or scanner output.
 * EXIT: 0 tick done or nothing to do · 1 the tick failed (named in keeper.json) · 2 usage
 */
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { appendFileSync, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { changes, COMMIT_MESSAGE, commitTree, committerTime, entryAt, fetchChecks, formatMessage, git, type GitOptions, inIndex, isAncestor, LINK_MODES, message, must, nonUtf8Paths, objectsDir, parseTrailers, revParse, pushesToGithub, slugFromUrl, throwaway, trailer, treeOf, updateRef } from "./git";
import { type Hold, historyHolds, holdsFor, HUB_RELEASABLE, hubPathspec, macPathspec, ownerOf, parseReleaseTrailers, pathId, pathLabel, type ReleaseCheck, trailerReleaseCheck } from "./owners";
import { DEFAULT_SCANNERS, type Finding, type Scanners, scanRange } from "./scan";

export const KEEPER = { name: "LifeOS Hub Keeper", email: "keeper@hub.invalid" };
export const MAC_SILENT_AFTER_S = 2 * 3600;
export type Mode = "m1" | "shadow" | "m2";
/** "gone": GitHub answers 404 to an anonymous read and the push URL cannot be reached either (renamed away, deleted, or the key lost access). */
export type PrivateAnswer = "private" | "public" | "unknown" | "gone";

export interface KeeperConfig {
  /** The record clone (`~/lifeos-memory`, or `~/lifeos-memory-shadow` in shadow). */
  record: string;
  /** Where keeper.json, keeper.jsonl and conflicts/ live (`~/hub-state`). */
  stateDir: string;
  /** File name stem of the state files: `keeper` or `keeper-shadow`. */
  stateName: string;
  shadow: boolean;
  /** The secrets guard (`~/lifeos/LIFEOS/TOOLS/githooks/pre-commit` on the hub). */
  guardFile: string;
  scanners: Scanners;
  /** Whether the repo the record pushes to is private (ISC-232); the keeper pushes only on "private". See recordPrivacy. */
  privateCheck: () => Promise<PrivateAnswer>;
  /** Whether the Mac's tailnet node is online, or null when that cannot be told. */
  macOnline: () => boolean | null;
  /** After a commit in m2: copy the commit to the run copy and rebuild the prompt. */
  mirror?: (head: string) => { ok: boolean; detail: string };
  now?: () => Date;
}

export interface Applied { seq: number; time: number; commit: string }

/**
 * A release a person made on the hub (`keeper.ts release`), the only channel that can lift an employer hold here.
 * A path release is bound to one blob (the content the newest batch carried when it was made) and lapses once that
 * content is on main or the path's content changes. A deletion release names the hold's id, which is already
 * bound to its exact path set, and lapses once a batch it lifted is committed.
 */
export type HubRelease = ({ path: string; blob: string } | { hold: string }) & { at: string; by: string };
const HUB_RELEASES_MAX = 50;

/**
 * A content hold as the hub person reviews it: the path, its rule, the blob the batch carried there when the hold
 * was made, and a hold id derived from path and blob. `keeper.ts status` shows these (never in the record's
 * status.json), and a release must name the blob or the hold id, so it releases the content that was shown.
 */
export interface HeldContent { path: string; rule: string; blob: string; hold: string }
/** The id of one held version of one path: `hold-id:` and the full sha256 of path NUL blob (no short form). */
export const holdId = (path: string, blob: string): string => `hold-id:${createHash("sha256").update(`${path}\0${blob}`).digest("hex")}`;
const HOLD_ID = /^hold-id:[0-9a-f]{64}$/;

export interface KeeperState {
  /** The commit the keeper last knew to be GitHub's main (after its own push, or after adopting a foreign one). */
  base: string | null;
  applied: Applied | null;
  /** Releases made on the hub. A batch's `Mac-Released` trailers are never stored: they count for that batch only. */
  released: HubRelease[];
  holds: Hold[];
  /** The held content of the last batch, blob by blob (hub-local; see HeldContent). */
  heldContent: HeldContent[];
  quarantined: Array<{ path: string; rule: string }>;
  foreign: Array<{ commits: string[]; at: string; findings: Array<{ file: string; rule: string }> }>;
  conflicts: Array<{ stamp: string; paths: string[] }>;
  refused: Array<{ commit: string; reason: string; at: string }>;
  push: { state: "none" | "ok" | "blocked" | "failed"; at: string | null; detail: string };
  pushBlocked: string | null;
  comparison: { batch: number; equal: boolean; differing: number } | null;
  comparisons: Array<{ batch: number; equal: boolean }>;
  macSilentSince: string | null;
  batchesApplied: number;
  errors: number;
  lastTick: { at: string; result: string } | null;
}

const fresh = (): KeeperState => ({
  base: null, applied: null, released: [], holds: [], heldContent: [], quarantined: [], foreign: [], conflicts: [], refused: [],
  push: { state: "none", at: null, detail: "" }, pushBlocked: null, comparison: null, comparisons: [], macSilentSince: null,
  batchesApplied: 0, errors: 0, lastTick: null,
});

export const statePath = (c: Pick<KeeperConfig, "stateDir" | "stateName">) => join(c.stateDir, `${c.stateName}.json`);
export const nightlyPath = (c: Pick<KeeperConfig, "stateDir" | "stateName">) => join(c.stateDir, `${c.stateName}-nightly.json`);

const OBJECT_ID = /^([0-9a-f]{40}|[0-9a-f]{64})$/;
/** A stored release of the right shape. Anything else, including the unbound path strings of earlier keepers, is dropped (fail closed). */
const isHubRelease = (r: unknown): r is HubRelease => {
  if (!r || typeof r !== "object") return false;
  const x = r as Record<string, unknown>;
  if (typeof x.at !== "string" || typeof x.by !== "string") return false;
  if (typeof x.hold === "string") return /^deletions:[0-9a-f]{12}$/.test(x.hold);
  return typeof x.path === "string" && x.path !== "" && typeof x.blob === "string" && OBJECT_ID.test(x.blob);
};

const isHeldContent = (h: unknown): h is HeldContent => {
  if (!h || typeof h !== "object") return false;
  const x = h as Record<string, unknown>;
  return typeof x.path === "string" && x.path !== "" && typeof x.rule === "string" && typeof x.blob === "string" && OBJECT_ID.test(x.blob) && x.hold === holdId(x.path, x.blob);
};

export function loadState(c: Pick<KeeperConfig, "stateDir" | "stateName">): KeeperState {
  let s: KeeperState;
  try { s = { ...fresh(), ...JSON.parse(readFileSync(statePath(c), "utf8")) }; } catch { return fresh(); }
  s.released = Array.isArray(s.released) ? s.released.filter(isHubRelease) : [];
  s.heldContent = Array.isArray(s.heldContent) ? s.heldContent.filter(isHeldContent) : [];
  return s;
}
function saveState(c: Pick<KeeperConfig, "stateDir" | "stateName">, s: KeeperState) {
  mkdirSync(c.stateDir, { recursive: true, mode: 0o700 });
  const p = statePath(c), tmp = `${p}.tmp`;
  writeFileSync(tmp, JSON.stringify(s, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, p);
}
function log(c: Pick<KeeperConfig, "stateDir" | "stateName">, row: Record<string, unknown>) {
  mkdirSync(c.stateDir, { recursive: true, mode: 0o700 });
  appendFileSync(join(c.stateDir, `${c.stateName}.jsonl`), JSON.stringify(row) + "\n", { mode: 0o600 });
}

/**
 * The part of the state the Mac sees, in the record at `MEMORY/HUB/keeper/status.json`. Names, paths and rules
 * only, and a path that is itself held content (it names the employer) by its `path-id:` only (pathLabel).
 */
export function publicStatus(s: KeeperState, nightly: unknown) {
  const byPath = <T extends { path: string }>(xs: T[]) => xs.map((x) => ({ ...x, path: pathLabel(x.path) }));
  const byFile = <T extends { file: string }>(xs: T[]) => xs.map((x) => ({ ...x, file: pathLabel(x.file) }));
  return {
    applied: s.applied ? { seq: s.applied.seq, mac_time: new Date(s.applied.time * 1000).toISOString() } : null,
    holds: byPath(s.holds), quarantined: byPath(s.quarantined),
    foreign: s.foreign.slice(-10).map((f) => ({ ...f, findings: byFile(f.findings) })),
    conflicts: s.conflicts.slice(-10).map((x) => ({ ...x, paths: x.paths.map((p) => pathLabel(p)) })),
    refused: s.refused.slice(-10), push: s.push.state === "ok" ? { state: "ok" } : { state: s.push.state, detail: s.push.detail },
    push_blocked: s.pushBlocked, mac_silent_since: s.macSilentSince,
    nightly: nightly && typeof nightly === "object" && Array.isArray((nightly as { findings?: unknown }).findings)
      ? { ...nightly, findings: byFile((nightly as { findings: Array<{ file: string; rule: string }> }).findings) } : nightly,
  };
}
export const STATUS_FILE = "MEMORY/HUB/keeper/status.json";

const literal = (p: string) => `:(literal)${p}`;

/**
 * Put paths back to HEAD's version: those HEAD has are restored, those it lacks are dropped from the index
 * (and, with `worktree`, from the keeper's own working tree, which only ever held them from a batch).
 */
function revertToHead(paths: string[], o: GitOptions, worktree: boolean, forBatch = false) {
  const uniq = [...new Set(paths)].filter(Boolean);
  if (!uniq.length) return;
  if (forBatch) for (const p of uniq) {
    const why = batchPathRefusal(p);
    if (why) throw new Error(`a batch named a path the keeper will not touch (${why}); nothing is committed`);
  }
  const inHead = new Set<string>();
  for (const ch of chunks(uniq)) for (const p of must(["ls-tree", "-r", "--name-only", "-z", "HEAD", "--", ...ch.map(literal)], o, "ls-tree").split("\0")) if (p) inHead.add(p);
  const keep = uniq.filter((p) => inHead.has(p)), drop = uniq.filter((p) => !inHead.has(p));
  for (const ch of chunks(keep)) must(["restore", "--source=HEAD", "--staged", ...(worktree ? ["--worktree"] : []), "--", ...ch.map(literal)], o, "restore to HEAD");
  // Only paths the index holds by exactly this name are removed, and without --ignore-unmatch: a removal that
  // matches nothing fails loudly. A dropped path the index lacks is already absent. The caller verifies the result.
  const present = [...inIndex(drop, o)];
  for (const ch of chunks(present)) must(["rm", "-q", "--cached", "--", ...ch.map(literal)], o, "rm --cached");
  if (worktree) for (const p of drop) removeDropped(o.cwd, p);
}

/**
 * True for a path component git would read as its own directory: `.git` in any case, with trailing dots or
 * spaces, or its 8.3 short name `git~1`. The same set git's own check refuses (read-tree with protectHFS and
 * protectNTFS, as in gitRefusesAPath; measured 2026-12-08: `git~2` and `.git~1` are accepted), so a batch git
 * accepts is never refused later for its names.
 */
const isGitName = (name: string): boolean => {
  const n = name.toLowerCase().replace(/[. ]+$/, "");
  return n === ".git" || n === "git~1";
};

/**
 * Why a path that came from a batch (its trailers, its holds) must not be reverted, removed or released, or
 * null when it may be: it is relative, has no empty, `.` or `..` component, no `.git` component in any
 * disguise, and is Mac-owned.
 */
export function batchPathRefusal(p: string): string | null {
  if (!p || p.startsWith("/")) return "not a relative path";
  const parts = p.split("/");
  if (parts.some((x) => x === "" || x === "." || x === "..")) return "an empty, . or .. component";
  if (parts.some(isGitName)) return "a .git component";
  if (ownerOf(p) !== "mac") return "a hub-owned path";
  return null;
}

/**
 * Throws unless the index, as it will be committed, carries no hold against `head`: every held or never-regress
 * path is at HEAD's version (or absent from both), and the hold rules find nothing left. A hold that silently did
 * not apply (a path that named no entry) would otherwise let the content ship. Names rules only.
 */
function verifyHoldsApplied(i: { head: string; kept: string[]; guardFile: string; released: Set<string> | ReleaseCheck; o: GitOptions }) {
  const staged = must(["write-tree"], i.o, "write-tree verify").trim();
  const regressed = i.kept.filter((p) => entryAt(staged, p, i.o) !== entryAt(i.head, p, i.o)).length;
  const left = holdsFor({ base: i.head, tip: staged, guardFile: i.guardFile, released: i.released, o: i.o }).holds;
  if (regressed || left.length) {
    const rules = [...new Set(left.map((h) => h.rule))].sort().join(", ");
    throw new Error(`a hold did not apply (${regressed} held path(s) not at HEAD's version${rules ? `; still held: ${rules}` : ""}); nothing is committed`);
  }
}

/**
 * Remove a dropped path from the keeper's working tree. A held gitlink is checked out as an empty directory,
 * which is removed; a directory with anything in it is left alone (it is not the batch's to take away).
 */
function removeDropped(root: string, rel: string) {
  // The checks hold for every caller, batch or not: the file must sit inside the record, below no .git.
  const base = resolve(root), file = resolve(base, rel);
  if (!file.startsWith(base + sep) || rel.split("/").some((x) => x === ".." || isGitName(x))) throw new Error("a path to remove lies outside the record's tree; nothing is committed");
  let st;
  try { st = lstatSync(file); } catch { return; }
  if (!st.isDirectory()) { rmSync(file, { force: true }); return; }
  if (readdirSync(file).length === 0) rmdirSync(file);
}
const chunks = <T>(xs: T[], n = 200) => { const out: T[][] = []; for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n)); return out; };
const iso = (d: Date) => d.toISOString();
const stampOf = (d: Date) => iso(d).replace(/[:.]/g, "-");

/**
 * Paths named in a batch's own trailers (`<label> <rule>`), which the keeper must not take from it. The window
 * names a path by its label (pathLabel): its text, or `path-id:<12 hex>` for one that names the employer or
 * carries a control character. An id is mapped back to every Mac-owned path whose id it is among the paths the
 * batch changes against `head`; a path the batch does not change cannot regress, so an id that maps to none
 * needs nothing kept.
 */
export function trailerPaths(t: Map<string, string[]>, keys: string[], i: { head: string; batch: string; o: GitOptions }): { paths: string[]; refused: number } {
  const labels: string[] = [];
  for (const k of keys) for (const v of t.get(k) ?? []) labels.push(v.replace(/\s+\S+$/, "").trim());
  if (!labels.length) return { paths: [], refused: 0 };
  // Only what git says the batch changes, Mac-owned and a name the keeper may touch, can be named at all.
  const changed = changes(i.head, i.batch, macPathspec(), i.o).map((c) => c.path).filter((p) => batchPathRefusal(p) === null);
  const byName = new Set(changed);
  const out = new Set<string>();
  let refused = 0;
  for (const l of labels) {
    const hits = /^path-id:[0-9a-f]{12}$/.test(l) ? changed.filter((p) => pathId(p) === l) : byName.has(l) ? [l] : [];
    if (hits.length) for (const p of hits) out.add(p);
    else refused++;
  }
  return { paths: [...out], refused };
}

/**
 * The release check for one batch: a release made on the hub (HUB_RELEASABLE rules, each path at its one blob),
 * or a `Mac-Released` trailer of this batch (TRAILER_RELEASABLE rules only, each path at the blob it names). Every
 * hub release that lifts a hold is added to `used`.
 */
function releaseCheck(hub: HubRelease[], trailers: ReturnType<typeof parseReleaseTrailers>, used: Set<HubRelease>): ReleaseCheck {
  const fromTrailers = trailerReleaseCheck(trailers);
  return (q) => {
    if (HUB_RELEASABLE.has(q.rule)) {
      const r = hub.find((x) => (q.blob === null ? "hold" in x && x.hold === q.path : "path" in x && x.path === q.path && x.blob === q.blob));
      if (r) { used.add(r); return true; }
    }
    return fromTrailers(q);
  };
}

/**
 * Hub releases still owed after `committed`: a path release lapses once its blob is on main at that path; a
 * deletion release lapses once a committed batch used it. The newest HUB_RELEASES_MAX are kept.
 */
function openReleases(rs: HubRelease[], used: Set<HubRelease>, committed: string, o: GitOptions): HubRelease[] {
  return rs.filter((r) => {
    if ("hold" in r) return !used.has(r);
    return entryAt(committed, r.path, o)?.split(" ")[1] !== r.blob;
  }).slice(-HUB_RELEASES_MAX);
}

/**
 * A release made on the hub by a person (`keeper.ts release`): the one channel that may lift an employer hold.
 * `what` is `deletions:<id>`, a `hold-id:` from `keeper.ts status`, or a held path (or its `path-id:`) with
 * `opts.blob`, the blob status showed. The release is refused unless the newest batch still carries exactly that
 * blob, and (from the CLI) the blob read before waiting for the lock; so it never lifts content nobody was shown,
 * nor a later version. Logged with who made it.
 */
export function releaseOnHub(c: Pick<KeeperConfig, "record" | "stateDir" | "stateName">, what: string, by: string, now = new Date(), opts: { blob?: string; seenBlob?: string | null } = {}): { ok: boolean; detail: string } {
  const s = loadState(c);
  const o: GitOptions = { cwd: c.record, noHooks: true };
  let entry: HubRelease;
  if (/^deletions:[0-9a-f]{12}$/.test(what)) entry = { hold: what, at: iso(now), by };
  else {
    const held = heldContentFor(s, what, opts.blob);
    if ("error" in held) return { ok: false, detail: held.error };
    const h = held.held;
    // The newest batch must still carry exactly the content the hold showed, and the same as before the lock.
    const current = outboxBlob(o, h.path);
    if (current !== h.blob) return { ok: false, detail: `the newest batch carries other content at ${pathLabel(h.path)} than the hold shown; run status again; nothing released` };
    if (opts.seenBlob !== undefined && opts.seenBlob !== current) return { ok: false, detail: `the newest batch changed at ${pathLabel(h.path)} while the release waited for the lock; nothing released` };
    entry = { path: h.path, blob: h.blob, at: iso(now), by };
  }
  const same = (r: HubRelease) => ("hold" in r && "hold" in entry ? r.hold === entry.hold : "path" in r && "path" in entry && r.path === entry.path && r.blob === entry.blob);
  s.released = [...s.released.filter((r) => !same(r)), entry].slice(-HUB_RELEASES_MAX);
  saveState(c, s);
  log(c, { at: iso(now), release: "hold" in entry ? entry.hold : entry.path, ...("blob" in entry ? { blob: entry.blob } : {}), by });
  return { ok: true, detail: `released ${"hold" in entry ? entry.hold : `${pathLabel(entry.path)} at ${entry.blob.slice(0, 12)}`}` };
}

/**
 * The held content a release names: the full `hold-id:<64 hex>`, or a path (or its `path-id:`) together with
 * the blob `keeper.ts status` showed for it. A path without a blob, a blob no current hold shows, or a name that
 * matches more than one hold, is refused.
 */
function heldContentFor(s: KeeperState, what: string, blob: string | undefined): { held: HeldContent } | { error: string } {
  const one = (hs: HeldContent[], none: string): { held: HeldContent } | { error: string } =>
    hs.length === 1 ? { held: hs[0] } : { error: hs.length ? `${what} matches more than one hold; nothing released` : none };
  if (what.startsWith("hold-id:")) {
    if (!HOLD_ID.test(what)) return { error: "a hold id is the full hold-id:<64 hex> keeper.ts status shows; nothing released" };
    return one(s.heldContent.filter((x) => x.hold === what), `no current hold has id ${what}; run status again; nothing released`);
  }
  const byPath = s.heldContent.filter((x) => (/^path-id:[0-9a-f]{12}$/.test(what) ? pathId(x.path) === what : x.path === what));
  if (!byPath.length) return { error: `no hold carries ${what}; nothing released` };
  if (!blob || !OBJECT_ID.test(blob)) return { error: "name the blob keeper.ts status shows for this hold, or its hold id; nothing released" };
  return one(byPath.filter((x) => x.blob === blob), `the hold on ${what} shows another blob now; run status again; nothing released`);
}

/** The blob the newest fetched batch carries at `path` (a plain file only), or null. */
function outboxBlob(o: GitOptions, path: string): string | null {
  const outbox = revParse("refs/remotes/origin/mac-outbox", o);
  const e = outbox ? entryAt(outbox, path, o) : null;
  const [mode, blob] = (e ?? "").split(" ");
  return e && blob && !LINK_MODES.has(mode) ? blob : null;
}

/** For the CLI: the newest batch's blob at the path a release names, read before waiting for the lock. */
export function releaseSeenBlob(c: Pick<KeeperConfig, "record" | "stateDir" | "stateName">, what: string, blob: string | undefined): string | null {
  const held = heldContentFor(loadState(c), what, blob);
  return "error" in held ? null : outboxBlob({ cwd: c.record, noHooks: true }, held.held.path);
}

/**
 * True when git itself refuses a path of `commit`'s tree (git's verify_path, with the HFS and NTFS checks on): a
 * `.git` component in any case or disguise, `.`, `..` or an empty name. Run before a batch is restored, since a
 * fetch checks only objects it receives and the record may already hold the batch's objects.
 */
function gitRefusesAPath(commit: string, o: GitOptions): boolean {
  const t = throwaway(objectsDir(o.cwd), "hub-keeper-paths-");
  try {
    return !git(["-c", "core.protectHFS=true", "-c", "core.protectNTFS=true", "read-tree", commit], { ...t.o, env: { ...t.o.env, GIT_INDEX_FILE: join(t.dir, "index") } }).ok;
  } finally { t.dispose(); }
}

/**
 * Why a batch commit must not become a parent of `main`, or null when it may. A parent makes every object the
 * batch reaches reachable from `main`, so any hold on the batch, a path the Mac held that the batch still carries
 * at a version `main` lacks, or a content hold on any single commit of `head..batch` (folded Mac commits
 * included) keeps it off. Names rules only, never content.
 */
export function batchParentRefusal(i: { head: string; batch: string; holds: Hold[]; neverRegress: string[]; guardFile: string; released: Set<string> | ReleaseCheck; o: GitOptions }): string | null {
  const rules = (hs: Hold[]) => [...new Set(hs.map((h) => h.rule))].sort().join(", ");
  if (i.holds.length) return `held in the batch (${rules(i.holds)})`;
  for (const p of i.neverRegress) {
    const inBatch = entryAt(i.batch, p, i.o);
    if (inBatch !== null && inBatch !== entryAt(i.head, p, i.o)) return "the batch carries a path the Mac held";
  }
  const h = historyHolds({ base: i.head, tip: i.batch, guardFile: i.guardFile, released: i.released, o: i.o });
  if (h.error) return `its history could not be checked (${h.error})`;
  if (h.holds.length) return `held in its history (${rules(h.holds)})`;
  return null;
}

/** Copy Mac-owned files a hub process changed in the record to conflicts/<stamp>/ before anything replaces them (ISC-249). */
function saveConflicts(c: KeeperConfig, s: KeeperState, o: GitOptions, now: Date): string[] {
  // --no-renames: a rename would add a second NUL field (the old path) with no `XY ` prefix to cut.
  const st = git(["status", "--porcelain", "-z", "--no-renames", "--untracked-files=all", "--", ...macPathspec()], o);
  if (!st.ok) throw new Error("git status failed before applying a batch");
  const paths = st.out.split("\0").filter(Boolean).map((l) => l.slice(3));
  if (!paths.length) return [];
  const stamp = stampOf(now);
  const dest = join(c.stateDir, "conflicts", stamp);
  for (const p of paths) {
    const from = join(c.record, p);
    try {
      if (!lstatSync(from).isFile()) continue;
      mkdirSync(dirname(join(dest, p)), { recursive: true, mode: 0o700 });
      copyFileSync(from, join(dest, p));
    } catch { /* deleted by the hub process: the record still has it */ }
  }
  s.conflicts.push({ stamp, paths });
  return paths;
}

export interface TickResult { result: string; committed?: string; pushed?: boolean; applied?: number; holds?: Hold[]; findings?: Finding[] }

/** One keeper tick, steps 2 to 9 of design 3.2. The caller holds the memory lock. */
export async function tick(c: KeeperConfig, opts: { final?: boolean } = {}): Promise<TickResult> {
  const now = (c.now ?? (() => new Date()))();
  const o: GitOptions = { cwd: c.record, noHooks: true };
  const s = loadState(c);
  const before = JSON.stringify(publicStatus(s, readNightly(c)));
  const ctx = { touchedMac: false };
  try {
    const r = await tickInner(c, s, o, now, opts, ctx);
    s.lastTick = { at: iso(now), result: r.result };
    return r;
  } catch (e) {
    s.errors++;
    const msg = (e as Error).message.split("\n")[0];
    s.lastTick = { at: iso(now), result: `failed: ${msg}` };
    // Never reset --hard: hub producers' unstaged files must survive. Mac-owned paths go back to HEAD only
    // when this tick wrote them from a batch (any hub write there was saved to conflicts/ first); the hub's
    // subtree is only unstaged.
    if (revParse("HEAD", o)) {
      if (ctx.touchedMac) git(["restore", "--source=HEAD", "--staged", "--worktree", "--", ...macPathspec()], o);
      else git(["restore", "--staged", "--", ...macPathspec()], o);
      git(["restore", "--staged", "--", ...hubPathspec()], o);
    }
    return { result: `failed: ${msg}` };
  } finally {
    saveState(c, s);
    log(c, { at: iso(now), result: s.lastTick?.result, head: revParse("HEAD", o), applied: s.applied?.seq ?? null, push: s.push.state });
    // status.json is rewritten only when what the Mac sees changes; the next tick commits it.
    const after = publicStatus(s, readNightly(c));
    const file = join(c.record, STATUS_FILE);
    if (JSON.stringify(after) !== before || !existsSync(file)) {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(`${file}.tmp`, JSON.stringify(after, null, 2) + "\n");
      renameSync(`${file}.tmp`, file);
    }
  }
}

function readNightly(c: Pick<KeeperConfig, "stateDir" | "stateName">): unknown {
  try { return JSON.parse(readFileSync(nightlyPath(c), "utf8")); } catch { return null; }
}

async function tickInner(c: KeeperConfig, s: KeeperState, o: GitOptions, now: Date, opts: { final?: boolean }, ctx: { touchedMac: boolean }): Promise<TickResult> {
  if (git(["symbolic-ref", "-q", "HEAD"], o).out.trim() !== "refs/heads/main") throw new Error("the record is not on main");
  if (git(["config", "--get", "core.symlinks"], o).out.trim() !== "false") throw new Error("the record clone must have core.symlinks=false (ISC-243)");

  // 2. Fetch, then adopt a foreign push of main.
  let fetched = git([...fetchChecks(), "fetch", "-q", "origin"], { ...o, timeoutMs: 120_000 }).ok;
  /** The outbox commit a fetch check refused: refused by name below, so one hostile batch cannot stall the record. */
  let outboxFailedCheck: string | null = null;
  if (!fetched) {
    // Which ref failed the checks? main alone, with the same checks; if main is fine, the outbox carried it.
    fetched = git([...fetchChecks(), "fetch", "-q", "--no-write-fetch-head", "origin", "+refs/heads/main:refs/remotes/origin/main"], { ...o, timeoutMs: 120_000 }).ok;
    const id = fetched ? git(["ls-remote", "origin", "refs/heads/mac-outbox"], { ...o, timeoutMs: 60_000 }).out.split(/\s/)[0] ?? "" : "";
    if (OBJECT_ID.test(id) && !git([...fetchChecks(), "fetch", "-q", "--no-write-fetch-head", "origin", "+refs/heads/mac-outbox:refs/remotes/origin/mac-outbox"], { ...o, timeoutMs: 120_000 }).ok) outboxFailedCheck = id;
  }
  const originMain = revParse("refs/remotes/origin/main", o);
  let head = revParse("HEAD", o)!;
  if (s.base === null) s.base = originMain ?? head;
  if (fetched && originMain && originMain !== s.base && !isAncestor(originMain, head, o)) {
    if (isAncestor(s.base, originMain, o)) {
      const scan = scanRange(c.record, s.base, originMain, c.scanners);
      const findings = scan.ok ? scan.findings.map((f) => ({ file: f.file, rule: f.rule })) : [{ file: "*", rule: `scan failed: ${scan.error}` }];
      const commits = must(["rev-list", `${s.base}..${originMain}`], o).split("\n").filter(Boolean);
      const unpushed = head !== s.base;
      const date = new Date((s.applied?.time ?? committerTime(head, o)) * 1000);
      const k = commitTree(treeOf(head, o), unpushed ? [originMain, head] : [originMain], formatMessage("keeper: adopt a foreign push of main", [
        ["Applied-At", iso(now)], ...commits.slice(0, 20).map((x) => ["Foreign", x] as [string, string]),
      ]), { ...o, who: KEEPER, authorDate: now, committerDate: date });
      if (!updateRef("refs/heads/main", k, head, "keeper: adopt foreign main", o)) throw new Error("main moved during adoption");
      head = k;
      s.foreign.push({ commits: commits.slice(0, 20), at: iso(now), findings });
      s.base = originMain;
    } else {
      // History on GitHub was rewritten. Never force: keep committing here and bundle what GitHub lacks.
      s.pushBlocked = `GitHub's main is not a descendant of ${s.base.slice(0, 12)}; pushes stopped`;
      const bundle = join(c.stateDir, `rewritten-${stampOf(now)}.bundle`);
      if (must(["rev-list", "--count", `${originMain}..HEAD`], o).trim() !== "0") git(["bundle", "create", "-q", bundle, `^${originMain}`, "HEAD"], o);
    }
  }

  // 3. Apply the newest batch.
  /** `noParent`: why the batch commit must not become a parent of `main` (its content or history is held), or null. */
  let batch: { commit: string; seq: number; time: number; kept: string[]; noParent: string | null } | null = null;
  /** Hub releases that lifted a hold in this tick's batch. */
  const usedReleases = new Set<HubRelease>();
  if (outboxFailedCheck && !s.refused.some((r) => r.commit === outboxFailedCheck)) {
    s.refused.push({ commit: outboxFailedCheck, reason: "git's fetch checks refuse an object or path in it", at: iso(now) });
    s.refused = s.refused.slice(-50);
  }
  const b = fetched && !outboxFailedCheck ? revParse("refs/remotes/origin/mac-outbox", o) : null;
  if (b && b !== s.applied?.commit && !s.refused.some((r) => r.commit === b)) {
    const t = parseTrailers(message(b, o));
    const seq = Number(trailer(t, "Mac-Seq")), time = Math.floor(Date.parse(trailer(t, "Mac-Time") ?? "") / 1000);
    const parent = revParse(`${b}^1`, o);
    const refuse = (reason: string) => { s.refused.push({ commit: b, reason, at: iso(now) }); s.refused = s.refused.slice(-50); };
    if (!Number.isFinite(seq) || !Number.isFinite(time)) refuse("no Mac-Seq or Mac-Time trailer");
    else if (s.applied && !(seq > s.applied.seq || time > s.applied.time)) refuse(`older than batch ${s.applied.seq} by both sequence and Mac time`);
    else if (!parent || !isAncestor(parent, head, o)) refuse("its base is not in the record (unknown base)");
    // A path that is not valid UTF-8 cannot be named back to git exactly, so no hold could be applied to it by
    // name. The batch is refused before anything of it is restored.
    else if (nonUtf8Paths(head, b, ["."], o) > 0) refuse("a path in it is not valid UTF-8");
    // A name git refuses (a `.git` in disguise, `.`, `..`) would fail every restore; refused by name instead.
    else if (gitRefusesAPath(b, o)) refuse("git refuses a path in it");
    else {
      saveConflicts(c, s, o, now);
      // A batch's own Mac-Released trailers count for this batch only, for TRAILER_RELEASABLE rules only, each
      // at the content it names; they are never stored. Raw path values are ignored (and counted in the log).
      const fromTrailers = parseReleaseTrailers(t.get("Mac-Released") ?? []);
      if (fromTrailers.ignored) log(c, { at: iso(now), batch: b, released_values_ignored: fromTrailers.ignored });
      const released = releaseCheck(s.released, fromTrailers, usedReleases);
      const { holds } = holdsFor({ base: head, tip: b, guardFile: c.guardFile, released, o });
      const named = trailerPaths(t, ["Mac-Held", "Mac-Quarantined", "Mac-Torn"], { head, batch: b, o });
      if (named.refused) log(c, { at: iso(now), batch: b, held_values_refused: named.refused });
      const neverRegress = named.paths;
      const kept = [...new Set([...holds.map((h) => h.path), ...neverRegress])];
      // Every path the keeper would put back is checked before anything is restored. One it will not touch is
      // refused by name, once, and the tick goes on; the throw in revertToHead stays only as a last resort.
      if (kept.some((p) => batchPathRefusal(p) !== null)) {
        refuse("a held path in it is one the keeper will not touch");
        usedReleases.clear(); // nothing of the batch is committed, so no hub release was used
      }
      else {
        const noParent = batchParentRefusal({ head, batch: b, holds, neverRegress, guardFile: c.guardFile, released, o });
        ctx.touchedMac = true;
        must(["restore", `--source=${b}`, "--staged", "--worktree", "--", ...macPathspec()], o, "restore batch");
        revertToHead(kept, o, true, true);
        verifyHoldsApplied({ head, kept, guardFile: c.guardFile, released, o });
        s.holds = holds;
        s.heldContent = holds.filter((h) => HUB_RELEASABLE.has(h.rule) && h.rule !== "mass-delete" && h.rule !== "protected-delete").flatMap((h) => {
          const [mode, blob] = (entryAt(b, h.path, o) ?? "").split(" ");
          return blob && OBJECT_ID.test(blob) && !LINK_MODES.has(mode) ? [{ path: h.path, rule: h.rule, blob, hold: holdId(h.path, blob) }] : [];
        });
        batch = { commit: b, seq, time, kept, noParent };
      }
    }
  }

  // 4. Stage the hub's own producers.
  must(["add", "-A", "--", ...hubPathspec()], o, "add hub");

  // 5. Commit.
  let committed: string | undefined;
  const staged = !git(["diff", "--cached", "--quiet", "HEAD", "--"], o).ok;
  if (staged || batch) {
    // The batch becomes a second parent only when nothing in it or its history is held; otherwise its content
    // is taken (minus the holds) but the batch commit, and every object only it reaches, stays off `main`.
    let parents = batch && !batch.noParent ? [head, batch.commit] : [head];
    let findings: Finding[] = [];
    const quarantined: Array<{ path: string; rule: string }> = [];
    let historyRefused = false;
    /** Name every path in the trailers by id: set when a scanner flags the keeper's own message. */
    let opaque = false;
    for (let attempt = 0; ; attempt++) {
      const tree = must(["write-tree"], o).trim();
      const mac = batch ? batch.time : (s.applied?.time ?? committerTime(head, o));
      const trailers: Array<[string, string]> = [["Applied-At", iso(now)]];
      if (batch) trailers.push(["Applied-Mac-Seq", String(batch.seq)], ["Applied-Mac-Time", iso(new Date(batch.time * 1000))], ["Applied-Mac-Commit", batch.commit]);
      // A trailer names a path and a rule, never held content: an employer-named path is named by its id.
      for (const h of s.holds) trailers.push(["Held", `${pathLabel(h.path, opaque)} ${h.rule}`]);
      for (const q of quarantined) trailers.push(["Quarantined", `${pathLabel(q.path, opaque)} ${q.rule}`]);
      if (batch?.noParent) trailers.push(["Batch-History", `refused: ${batch.noParent}`]);
      else if (historyRefused) trailers.push(["Batch-History", "refused: a scanner flagged a commit in it"]);
      const cand = commitTree(tree, parents, formatMessage(batch ? `keeper: mac batch ${batch.seq}` : "keeper: hub changes", trailers), {
        ...o, who: KEEPER, authorDate: now, committerDate: new Date(mac * 1000),
      });
      const scan = scanRange(c.record, head, cand, c.scanners);
      if (!scan.ok) throw new Error(`scan before commit could not finish: ${scan.error}`);
      findings = scan.findings;
      if (!findings.length) { committed = cand; break; }
      if (attempt >= 3) throw new Error(`a scanner still flags the commit after ${attempt} rounds`);
      // A finding in the keeper's own message can only come from a path it names: name every path by id.
      if (findings.some((f) => f.file === COMMIT_MESSAGE && f.commit === cand)) {
        if (opaque) throw new Error("a scanner flags the keeper's own message with every path named by id");
        opaque = true;
      }
      const flagged = [...new Set(findings.map((f) => f.file).filter((f) => f && f !== COMMIT_MESSAGE))];
      revertToHead(flagged.filter((p) => ownerOf(p) === "mac"), o, true);
      revertToHead(flagged.filter((p) => ownerOf(p) === "hub"), o, false);
      for (const f of findings) {
        if (!quarantined.some((q) => q.path === f.file && q.rule === f.rule)) quarantined.push({ path: f.file, rule: f.rule });
        if (f.commit !== cand && batch && parents.length > 1) { parents = [head]; historyRefused = true; }
      }
    }
    if (!updateRef("refs/heads/main", committed, head, "keeper: commit", o)) throw new Error("main moved during the commit");
    s.released = openReleases(s.released, usedReleases, committed, o);
    s.quarantined = quarantined;
    if (batch) {
      s.applied = { seq: batch.seq, time: batch.time, commit: batch.commit };
      s.batchesApplied++;
      // The comparison the shadow phase reads: Mac-owned paths of the record against the batch, held ones aside.
      const diff = changes(batch.commit, committed, macPathspec(), o).filter((d) => !batch!.kept.includes(d.path) && !quarantined.some((q) => q.path === d.path));
      s.comparison = { batch: batch.seq, equal: diff.length === 0, differing: diff.length };
      s.comparisons = [...s.comparisons, { batch: batch.seq, equal: diff.length === 0 }].slice(-20);
    }
    head = committed;
  }

  // 6. Push (m2 only).
  let pushed = false;
  if (!c.shadow && !s.pushBlocked && fetched && head !== originMain) {
    const answer = await c.privateCheck();
    if (answer !== "private") {
      s.push = { state: "blocked", at: iso(now), detail: `the repository is not confirmed private (${answer})` };
    } else {
      const scan = scanRange(c.record, originMain && isAncestor(originMain, head, o) ? originMain : null, head, c.scanners);
      if (!scan.ok) s.push = { state: "blocked", at: iso(now), detail: `scan before push could not finish: ${scan.error}` };
      else if (scan.findings.length) s.push = { state: "blocked", at: iso(now), detail: `scan before push flagged ${scan.findings.map((f) => `${pathLabel(f.file)} ${f.rule}`).join(", ")}` };
      else {
        const p = git(["push", "-q", "origin", "HEAD:refs/heads/main"], { ...o, timeoutMs: 180_000 });
        const remote = git(["ls-remote", "origin", "refs/heads/main"], { ...o, timeoutMs: 60_000 }).out.split(/\s/)[0];
        if (p.ok && remote === head) { pushed = true; s.base = head; s.push = { state: "ok", at: iso(now), detail: "" }; }
        else s.push = { state: "failed", at: iso(now), detail: /non-fast-forward|fetch first|rejected/.test(p.err) ? "rejected: GitHub's main moved; the next tick adopts it" : `push failed (exit ${p.code})` };
      }
    }
  } else if (c.shadow && head !== originMain) {
    s.push = { state: "none", at: null, detail: "shadow: the keeper never pushes" };
  }

  // 7. Mirror (m2 only), after a commit.
  if (committed && !c.shadow && c.mirror) {
    const m = c.mirror(head);
    if (!m.ok) throw new Error(`mirror failed: ${m.detail}`);
  }

  // 9. A silent Mac: online on the tailnet, and no batch for two hours (ISC-251).
  const online = c.macOnline();
  const outboxTime = b ? Math.floor(Date.parse(trailer(parseTrailers(message(b, o)), "Mac-Time") ?? "") / 1000) : NaN;
  const outbox = b ? (Number.isFinite(outboxTime) ? outboxTime : committerTime(b, o)) : null;
  const ageS = outbox === null ? Infinity : now.getTime() / 1000 - outbox;
  if (online === true && ageS > MAC_SILENT_AFTER_S) s.macSilentSince = s.macSilentSince ?? (outbox === null ? "no batch yet" : iso(new Date(outbox * 1000)));
  else if (ageS <= MAC_SILENT_AFTER_S) s.macSilentSince = null;

  if (opts.final) return { result: committed ? "final tick: committed" : "final tick: nothing to commit", committed, pushed, holds: s.holds };
  return { result: committed ? (batch ? `applied batch ${batch.seq}` : "committed hub changes") : "nothing to do", committed, pushed, applied: batch?.seq, holds: s.holds };
}

/** The nightly full-history scan. It reads the record without the memory lock and writes only its own file (ISC-242). */
export function nightly(c: KeeperConfig): { ok: boolean; findings: Array<{ file: string; rule: string }>; error?: string } {
  const o: GitOptions = { cwd: c.record, noHooks: true };
  const tip = revParse("HEAD", o);
  const r = tip ? scanRange(c.record, null, tip, c.scanners) : { ok: false, findings: [], error: "no HEAD", commits: 0 };
  const row = { at: iso((c.now ?? (() => new Date()))()), ok: r.ok, commits: r.commits, findings: r.findings.map((f) => ({ file: f.file, rule: f.rule })), error: r.error ?? null };
  mkdirSync(c.stateDir, { recursive: true, mode: 0o700 });
  writeFileSync(`${nightlyPath(c)}.tmp`, JSON.stringify(row, null, 2) + "\n", { mode: 0o600 });
  renameSync(`${nightlyPath(c)}.tmp`, nightlyPath(c));
  return { ok: r.ok, findings: row.findings, error: r.error };
}

/** Write MEMORY/HUB/probe.json for the live checks (ISC-225). */
export function probe(c: Pick<KeeperConfig, "record">, now = new Date()): string {
  const nonce = randomBytes(8).toString("hex");
  const file = join(c.record, "MEMORY/HUB/probe.json");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(`${file}.tmp`, JSON.stringify({ nonce, at: iso(now) }) + "\n");
  renameSync(`${file}.tmp`, file);
  return nonce;
}

// ── The hub's own wiring ────────────────────────────────────────────────────

export function readMode(stateDir: string): Mode {
  try { const m = readFileSync(join(stateDir, "memory-mode"), "utf8").trim(); return m === "m2" || m === "shadow" ? m : "m1"; } catch { return "m1"; }
}

/** Anonymous read of the repo through GitHub's API: 404 means private (ISC-232). */
export async function githubPrivate(repo = "example-owner/lifeos-memory", fetcher: typeof fetch = fetch, timeoutMs = 10_000): Promise<PrivateAnswer> {
  try {
    const r = await fetcher(`https://api.github.com/repos/${repo}`, { headers: { "user-agent": "lifeos-hub-keeper", accept: "application/vnd.github+json" }, signal: AbortSignal.timeout(timeoutMs) });
    return r.status === 404 ? "private" : r.status === 200 ? "public" : "unknown";
  } catch { return "unknown"; }
}

/**
 * Whether the repo the record actually pushes to is private (security review L3): the repo is read from the
 * record's push URL, not from a separate name, so a changed remote is checked as it is. An anonymous 404 means
 * private only when the push URL can still be reached with the record's own key; otherwise the repo was renamed
 * away or deleted, or the key lost access, and the answer is "gone". A push URL that does not go to GitHub
 * (another host, an SSH alias that resolves elsewhere, a URL git rewrites) is "unknown", and the keeper pushes
 * only on "private".
 */
export async function recordPrivacy(record: string, o: { anon?: (slug: string) => Promise<PrivateAnswer>; reach?: (url: string) => boolean; sshHost?: (alias: string) => string | null } = {}): Promise<PrivateAnswer> {
  // Every push URL of origin, since `git push origin` pushes to all of them: more than one, or none, is unknown.
  const all = git(["remote", "get-url", "--push", "--all", "origin"], { cwd: record, noHooks: true });
  const urls = all.ok ? all.out.split("\n").map((l) => l.trim()).filter(Boolean) : [];
  if (urls.length !== 1) return "unknown";
  const url = urls[0]!;
  const slug = slugFromUrl(url);
  // The slug says which repo to ask GitHub about; only pushesToGithub says the push really goes to GitHub.
  if (!slug || !pushesToGithub(url, { cwd: record, sshHost: o.sshHost })) return "unknown";
  const anon = await (o.anon ?? githubPrivate)(slug);
  if (anon !== "private") return anon;
  const reach = o.reach ?? ((u: string) => git(["ls-remote", "--heads", u, "refs/heads/main"], { cwd: record, noHooks: true, timeoutMs: 60_000 }).ok);
  return reach(url) ? "private" : "gone";
}

/** The Mac's node, from `tailscale status --json`, by host name. */
export function tailnetOnline(host = process.env.HUB_MAC_NODE ?? ""): boolean | null {
  if (!host) return null;
  const r = spawnSync("tailscale", ["status", "--json"], { encoding: "utf8", timeout: 15_000 });
  if (r.status !== 0) return null;
  try {
    const peers = Object.values((JSON.parse(r.stdout).Peer ?? {}) as Record<string, { HostName?: string; DNSName?: string; Online?: boolean }>);
    const p = peers.find((x) => x.HostName === host || (x.DNSName ?? "").split(".")[0] === host);
    return p ? !!p.Online : null;
  } catch { return null; }
}

/**
 * Remove from `dir` every entry that is not a plain directory or a plain file with one link: symlinks, FIFOs,
 * devices, sockets and hard links. After this nothing read from `dir` can resolve outside it. Returns how many
 * were removed.
 */
export function stripLinks(dir: string): number {
  let removed = 0;
  const walk = (d: string) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      const st = lstatSync(p);
      if (st.isDirectory()) walk(p);
      else if (!st.isFile() || st.nlink > 1) { rmSync(p, { force: true }); removed++; }
    }
  };
  walk(dir);
  return removed;
}

/**
 * The m2 mirror: `git archive HEAD` into a stage, every link stripped from the stage, rsync into the run copy
 * without links, then the prompt. The prompt is built from the stage, so the stage must be link-free first: a
 * symlink in the record would otherwise let the prompt build read a file outside the memory record.
 */
export function hubMirror(c: { record: string; stateDir: string; target: string; promptCmd: () => { ok: boolean; detail: string }; rsync?: string }) {
  return (head: string) => {
    const stage = join(c.stateDir, "mirror-stage"), tar = join(c.stateDir, "mirror.tar");
    rmSync(stage, { recursive: true, force: true });
    mkdirSync(stage, { recursive: true, mode: 0o700 });
    // `.gitattributes` in the tree can drop files from an archive (export-ignore) or rewrite them (export-subst).
    // The archive is made in a throwaway repo over the record's objects whose info/attributes, which outranks
    // every in-tree file, turns both off; no global attributes file is read.
    const t = throwaway(objectsDir(c.record), "hub-mirror-");
    let a;
    try {
      writeFileSync(join(t.gitDir, "info", "attributes"), "* -export-ignore -export-subst\n");
      a = git(["-c", "core.attributesFile=/dev/null", "archive", "--format=tar", "-o", tar, head], t.o);
    } finally { t.dispose(); }
    if (!a.ok) return { ok: false, detail: "git archive failed" };
    const x = spawnSync("tar", ["-xf", tar, "-C", stage], { encoding: "utf8" });
    rmSync(tar, { force: true });
    if (x.status !== 0) return { ok: false, detail: "tar failed" };
    stripLinks(stage);
    if (stripLinks(stage) !== 0) return { ok: false, detail: "the mirror stage still held a link after stripping" };
    // The stage must hold exactly HEAD's plain files: nothing dropped, nothing added.
    const want = must(["ls-tree", "-r", "-z", "--full-tree", head], { cwd: c.record, noHooks: true }, "ls-tree mirror").split("\0").filter(Boolean)
      .filter((rec) => !LINK_MODES.has(rec.slice(0, 6))).map((rec) => rec.slice(rec.indexOf("\t") + 1)).sort();
    const have: string[] = [];
    const walk = (d: string, rel: string) => { for (const n of readdirSync(d)) { const p = join(d, n), r = rel ? `${rel}/${n}` : n; if (lstatSync(p).isDirectory()) walk(p, r); else have.push(r); } };
    walk(stage, "");
    have.sort();
    if (have.length !== want.length || have.some((p, k) => p !== want[k])) return { ok: false, detail: "the mirror stage does not match HEAD's files" };
    const r = spawnSync(c.rsync ?? "rsync", ["-a", "--delete", "--delete-excluded", "--no-links", "--safe-links", "--exclude=.*", "--chmod=D750,F640", `${stage}/`, `${c.target}/`], { encoding: "utf8" });
    if (r.status !== 0) return { ok: false, detail: `rsync failed (exit ${r.status})` };
    return c.promptCmd();
  };
}

/**
 * "private" only when the record's origin is a local path on this machine (the rehearsal's scratch remote),
 * which no anonymous reader can reach. Anything else is "unknown", so a mistaken setting never pushes to GitHub
 * unchecked.
 */
export function localRemotePrivate(record: string): PrivateAnswer {
  const url = git(["remote", "get-url", "origin"], { cwd: record, noHooks: true }).out.trim();
  return url.startsWith("/") && existsSync(url) ? "private" : "unknown";
}

/**
 * The hub's keeper config. With no environment overrides it is the real one. The rehearsal (design 7) sets
 * HUB_STATE_DIR_MEMORY, HUB_MEMORY_RECORD, HUB_MEMORY_MIRROR, HUB_MEMORY_PROMPT=off and
 * HUB_MEMORY_PRIVATE=local-remote, so it never writes the real record, run copy or prompt.
 */
export function hubConfig(shadow: boolean, env: NodeJS.ProcessEnv = process.env): KeeperConfig {
  const home = homedir();
  const stateDir = env.HUB_STATE_DIR_MEMORY ?? join(home, "hub-state");
  const record = env.HUB_MEMORY_RECORD ?? (shadow ? join(home, "lifeos-memory-shadow") : join(home, "lifeos-memory"));
  const mirrorTarget = env.HUB_MEMORY_MIRROR ?? "/srv/hub-memory/lifeos-memory";
  const promptOff = env.HUB_MEMORY_PROMPT === "off";
  const here = dirname(import.meta.path);
  const bun = process.execPath;
  const promptCmd = () => {
    if (promptOff) return { ok: true, detail: "prompt off (rehearsal)" };
    const stage = join(stateDir, "mirror-stage");
    const b = spawnSync(bun, [join(home, "hub/door/build-prompt.ts"), join(home, "hub/prompt/hub-prompt.md"), stage, "/srv/hub-run/prompt.md", "640", join(home, "lifeos/LIFEOS/LIFEOS_SYSTEM_PROMPT.md")], { encoding: "utf8" });
    if (b.status !== 0) return { ok: false, detail: "build-prompt failed" };
    const x = spawnSync(bun, [join(here, "prompt-extra.ts"), stage, "/srv/hub-run/prompt.md"], { encoding: "utf8" });
    return x.status === 0 ? { ok: true, detail: "" } : { ok: false, detail: "prompt-extra failed" };
  };
  return {
    record, stateDir, stateName: shadow ? "keeper-shadow" : "keeper", shadow,
    guardFile: process.env.HUB_SECRETS_GUARD ?? join(home, "lifeos/LIFEOS/TOOLS/githooks/pre-commit"),
    scanners: { gitleaks: process.env.HUB_GITLEAKS ?? "/usr/local/bin/gitleaks", trufflehog: process.env.HUB_TRUFFLEHOG ?? "/usr/local/bin/trufflehog" },
    privateCheck: env.HUB_MEMORY_PRIVATE === "local-remote" ? async () => localRemotePrivate(record) : () => recordPrivacy(record),
    macOnline: () => tailnetOnline(),
    mirror: shadow ? undefined : hubMirror({ record, stateDir, target: mirrorTarget, promptCmd }),
  };
}

if (import.meta.main) {
  const [cmd, ...rest] = process.argv.slice(2);
  const shadow = rest.includes("--shadow");
  const c = hubConfig(shadow);
  const lock = join(c.stateDir, "memory.lock");
  /** Re-run this command under flock on the memory lock unless it already holds it. */
  const underLock = () => {
    if (process.env.HUB_MEMORY_LOCK_HELD === "1") return;
    const r = spawnSync("flock", ["-w", "600", lock, process.execPath, import.meta.path, ...process.argv.slice(2)], { stdio: "inherit", env: { ...process.env, HUB_MEMORY_LOCK_HELD: "1" } });
    process.exit(r.status ?? 1);
  };
  if (cmd === "tick") {
    const mode = readMode(c.stateDir);
    if (shadow ? mode !== "shadow" : mode !== "m2") { console.log(`memory mode is ${mode}: nothing to do`); process.exit(0); }
    underLock();
    const r = await tick(c, { final: rest.includes("--final") });
    console.log(r.result);
    process.exit(r.result.startsWith("failed") ? 1 : 0);
  } else if (cmd === "status") {
    const s = loadState(c);
    const held_content = s.heldContent.map((h) => ({ path: pathLabel(h.path), rule: h.rule, blob: h.blob, hold: h.hold }));
    const out = { mode: readMode(c.stateDir), shadow, record: c.record, ...publicStatus(s, readNightly(c)), held_content, batches_applied: s.batchesApplied, comparisons: s.comparisons, errors: s.errors, last_tick: s.lastTick };
    console.log(rest.includes("--json") ? JSON.stringify(out) : JSON.stringify(out, null, 2));
  } else if (cmd === "release" && rest[0]) {
    // The newest batch's blob is read before waiting for the lock and compared again once the lock is held:
    // a tick in between cannot swap the content the person reviewed.
    const blob = rest[1] && !rest[1].startsWith("--") ? rest[1] : undefined;
    if (process.env.HUB_MEMORY_LOCK_HELD !== "1") process.env.HUB_RELEASE_SEEN = releaseSeenBlob(c, rest[0], blob) ?? "none";
    underLock();
    const seen = process.env.HUB_RELEASE_SEEN;
    const r = releaseOnHub(c, rest[0], process.env.USER ?? "unknown", new Date(), { blob, ...(seen === undefined ? {} : { seenBlob: seen === "none" ? null : seen }) });
    (r.ok ? console.log : console.error)(r.detail);
    process.exit(r.ok ? 0 : 1);
  } else if (cmd === "probe") {
    if (readMode(c.stateDir) === "m1") { console.error("memory mode is m1: the record is read-only here"); process.exit(1); }
    console.log(probe(c));
  } else if (cmd === "nightly") {
    const r = nightly(c);
    console.log(r.ok ? `nightly scan: ${r.findings.length} finding(s)` : `nightly scan failed: ${r.error}`);
    process.exit(r.ok ? 0 : 1);
  } else if (cmd === "prompt") {
    if (readMode(c.stateDir) !== "m2") { console.log("memory mode is not m2: the pull unit builds the prompt"); process.exit(0); }
    underLock();
    const head = revParse("HEAD", { cwd: c.record, noHooks: true });
    const m = head && c.mirror ? c.mirror(head) : { ok: false, detail: "no record" };
    console.log(m.ok ? "prompt rebuilt" : `prompt failed: ${m.detail}`);
    process.exit(m.ok ? 0 : 1);
  } else {
    console.error("usage: keeper.ts tick [--shadow] [--final] | status [--json] | release <hold-id> | release <path|path-id> <blob> | release deletions:<id> | probe | nightly | prompt");
    process.exit(2);
  }
}
