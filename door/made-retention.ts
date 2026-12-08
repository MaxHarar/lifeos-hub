/**
 * made-retention.ts: what stays on the hub, and for how long (MEDIA-DESIGN § 7.4, G1, F16, M28; build step 1.9).
 *
 * Retention is fixed code run once a day by hub-made (the timer is integration: INTEGRATION-TODO § G). It reads
 * the record, works out when each version's bytes stop being needed, and deletes an object only when every
 * reference to it, in every piece and every version, is past its time (F16: an object shared with a live
 * piece stays). Each deletion is written to the record first, as a `purge` event per piece, and only then
 * unlinked; a run that stops between the two leaves an object the next run finds and removes.
 *
 * The rows of § 7.4, as this code reads them (the stricter reading where the table is silent is recorded in
 * BUILD-NOTES.md):
 *   - Test frames: 7 days after the frames ask settles (sent back or decided), a newer frames version, or the drop.
 *   - Draft renditions and poster: 7 days after superseded (a newer draft) or decided.
 *   - Final renditions, poster, thumbnails: kept until YouTube reports the upload processed (the piece reaches
 *     `scheduled` or `public` after its post approval), then 7 days. A final never posted: 7 days after a newer
 *     final supersedes it.
 *   - A final marked ready (L0): 30 days after Mark Ready.
 *   - Script, cue text, the record, notes, facts: forever. Text is never purged.
 *   - A dropped piece: every byte 7 days after the drop; the record stays.
 *   - Partial uploads and `work/` folders: 24 hours after their last write.
 *   - Narration audio (not in the table): 7 days after a newer narration, else with the piece's finals.
 * Nothing under an open ask is ever purged (§ 2.3), and nothing a queued, leased or held job still reads.
 */
import { lstatSync, readdirSync, realpathSync, rmSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { objectPath } from "./made-ingest";
import { checkRoot, Refused } from "./made-strict";
import { CAP, currentVersion, isSha, shasOf, type Index, type MadeRecord, type Piece, type Role, type Sha, type Ulid, type Version } from "./made-record";

export const DAY_MS = 86_400_000;
export const RETAIN = { frames: 7 * DAY_MS, draft: 7 * DAY_MS, finalGrace: 7 * DAY_MS, ready: 30 * DAY_MS, dropped: 7 * DAY_MS, narration: 7 * DAY_MS, scratch: DAY_MS, orphan: DAY_MS } as const;

/** Why a version's bytes are kept, or from when they may go. */
export type Rule =
  | "dropped" | "frames_settled" | "frames_superseded" | "draft_superseded" | "draft_decided"
  | "final_processed" | "final_ready" | "final_superseded" | "narration_superseded" | "with_finals"
  | "live" | "waiting" | "posted_unprocessed";
export interface Reference { piece: Ulid; role: Role; v: number; sha: Sha; rule: Rule; due: number | null }

const ms = (iso: string | null | undefined) => (iso ? Date.parse(iso) : NaN);
const earliest = (...xs: number[]) => { const ok = xs.filter((x) => Number.isFinite(x)); return ok.length ? Math.min(...ok) : null; };
/** The bytes of a version: its media and its audio. Its text is kept forever and never listed here. */
export const bytesOf = (x: Version): Sha[] => [...x.media.map((m) => m.sha256), ...(x.audio ? [x.audio.sha256] : [])];

/** When YouTube reported the posted upload processed: the first `scheduled` or `public` after the approval. */
export function processedAt(p: Piece): number | null {
  if (!p.posted) return null;
  const from = ms(p.posted.at);
  const t = p.timeline.find((s) => (s.stage === "scheduled" || s.stage === "public") && ms(s.at) >= from);
  return t ? ms(t.at) : null;
}

/** When the piece's finals stop being needed, by the rows for a posted or marked-ready final; null keeps them. */
function finalsDue(p: Piece): { due: number | null; rule: Rule } {
  if (p.posted) {
    const at = processedAt(p);
    return at === null ? { due: null, rule: "posted_unprocessed" } : { due: at + RETAIN.finalGrace, rule: "final_processed" };
  }
  const ready = p.asks.find((a) => a.role === "final" && a.verb === "mark_ready" && a.closing === "decided");
  if (ready) return { due: ms(ready.settled_at) + RETAIN.ready, rule: "final_ready" };
  return { due: null, rule: "waiting" };
}

/** One version's due time under § 7.4. */
export function versionDue(p: Piece, x: Version): { due: number | null; rule: Rule } {
  if (p.dropped_at) return { due: ms(p.dropped_at) + RETAIN.dropped, rule: "dropped" };
  const cur = currentVersion(p);
  if (cur && cur.role === x.role && cur.v === x.v) return { due: null, rule: "live" };
  const newer = p.versions.filter((y) => y.role === x.role && y.v > x.v).map((y) => ms(y.made_at));
  const superseded = newer.length ? Math.min(...newer) : NaN;
  const settled = (closings: readonly string[], verb?: string) =>
    p.asks.filter((a) => a.role === x.role && a.v === x.v && a.closing !== null && closings.includes(a.closing) && (!verb || a.verb === verb)).map((a) => ms(a.settled_at));
  switch (x.role) {
    case "frames": {
      const s = earliest(...settled(["sent_back", "decided"]));
      const at = earliest(s ?? NaN, superseded);
      if (at === null) return { due: null, rule: "waiting" };
      return { due: at + RETAIN.frames, rule: at === s ? "frames_settled" : "frames_superseded" };
    }
    case "draft": {
      const d = earliest(...settled(["decided"]));
      const at = earliest(d ?? NaN, superseded);
      if (at === null) return { due: null, rule: "waiting" };
      return { due: at + RETAIN.draft, rule: at === d ? "draft_decided" : "draft_superseded" };
    }
    case "final": {
      if (p.posted && p.posted.v === x.v) return finalsDue(p);
      const ready = settled(["decided"], "mark_ready");
      if (ready.length) return { due: Math.min(...ready) + RETAIN.ready, rule: "final_ready" };
      if (Number.isFinite(superseded)) return { due: superseded + RETAIN.draft, rule: "final_superseded" };
      // An older final than the one posted is superseded by it; any other final waits.
      return p.posted && p.posted.v > x.v ? { due: ms(p.posted.at) + RETAIN.draft, rule: "final_superseded" } : { due: null, rule: "waiting" };
    }
    case "narration": {
      if (Number.isFinite(superseded)) return { due: superseded + RETAIN.narration, rule: "narration_superseded" };
      const f = finalsDue(p);
      return f.due === null ? f : { due: f.due, rule: "with_finals" };
    }
    default:
      return { due: null, rule: "waiting" }; // script and captions carry text only
  }
}

/** Every byte reference in the record, each with its due time. */
export function references(ix: Index): Reference[] {
  const out: Reference[] = [];
  for (const p of Object.values(ix.pieces)) {
    for (const x of p.versions) {
      const bytes = bytesOf(x);
      if (!bytes.length) continue;
      const { due, rule } = versionDue(p, x);
      for (const sha of bytes) out.push({ piece: p.piece, role: x.role, v: x.v, sha, rule, due });
    }
  }
  return out;
}

export interface Plan {
  /** Per piece, the hashes to write in its purge event: every reference is due and nothing else holds the bytes. */
  purge: Record<Ulid, Sha[]>;
  /** Objects every piece already purged: unlink only (a run that stopped after the record line). */
  unlinkOnly: Sha[];
  /** Hashes held by a reference that is not yet due, by a live ask, by a running job, or by text. */
  kept: Array<{ sha: Sha; why: Rule | "shared" | "job_input" | "text" }>;
}

/**
 * What to purge at `now`. `keep` is every hash a queued, leased or held job still reads (the queue's inputs);
 * those stay whatever the record says.
 */
export function retentionPlan(ix: Index, now: number, keep: ReadonlySet<Sha> = new Set()): Plan {
  const refs = references(ix);
  const texts = new Set<Sha>();
  const live = new Set<Sha>();
  for (const p of Object.values(ix.pieces)) {
    for (const x of p.versions) if (x.text) texts.add(x.text.sha256);
    const cur = currentVersion(p);
    if (cur) for (const s of shasOf(cur)) live.add(s);
  }
  const bySha = new Map<Sha, Reference[]>();
  for (const r of refs) bySha.set(r.sha, [...(bySha.get(r.sha) ?? []), r]);
  const plan: Plan = { purge: {}, unlinkOnly: [], kept: [] };
  for (const [sha, rs] of bySha) {
    const open = rs.filter((r) => !ix.pieces[r.piece]!.purged.includes(sha));
    if (!open.length) { plan.unlinkOnly.push(sha); continue; }
    if (texts.has(sha)) { plan.kept.push({ sha, why: "text" }); continue; }
    if (live.has(sha)) { plan.kept.push({ sha, why: "live" }); continue; }
    if (keep.has(sha)) { plan.kept.push({ sha, why: "job_input" }); continue; }
    const notDue = rs.filter((r) => r.due === null || r.due > now);
    if (notDue.length) {
      // Due in one piece but still needed by another: the other piece's reference holds the bytes (F16).
      const dueElsewhere = rs.some((r) => r.due !== null && r.due <= now && !notDue.some((n) => n.piece === r.piece));
      plan.kept.push({ sha, why: dueElsewhere ? "shared" : notDue[0]!.rule });
      continue;
    }
    for (const piece of new Set(open.map((r) => r.piece))) (plan.purge[piece] ??= []).push(sha);
  }
  for (const k of Object.keys(plan.purge)) plan.purge[k]!.sort();
  plan.unlinkOnly.sort();
  return plan;
}

export interface Applied { events: number; unlinked: Sha[]; missing: Sha[]; /** Objects left alone because their folder is not the store's own (a link, a moved folder): an alert. */ outside: Sha[] }

/**
 * An object's path, only if every folder on the way is the store's own (M4): `objects/` passes `checkRoot`,
 * `objects/sha256` and the shard are real folders and not links, and the shard's real path is where it should
 * be. Null when any of that fails; nothing is ever unlinked through a link.
 */
export function storePath(objects: string, sha: Sha): string | null {
  checkRoot(objects, "the objects folder");
  const path = objectPath(objects, sha);
  const top = join(objects, "sha256"), shard = join(top, sha.slice(0, 2));
  for (const d of [top, shard]) {
    const st = lstatSync(d, { throwIfNoEntry: false });
    if (!st) return path; // nothing there: the caller sees the object missing
    if (st.isSymbolicLink() || !st.isDirectory()) return null;
  }
  return realpathSync(shard) === join(realpathSync(objects), "sha256", sha.slice(0, 2)) ? path : null;
}
/**
 * Carry out a plan: the purge events first (at most CAP.purge hashes each), then the unlinks. An object
 * already gone is noted, not an error. The record's own checks (not live, not text, the piece's own, not
 * twice) stand behind every line.
 */
export function applyRetention(rec: MadeRecord, objects: string, now: number, keep: ReadonlySet<Sha> = new Set()): Applied & { plan: Plan } {
  const plan = retentionPlan(rec.index, now, keep);
  let events = 0;
  for (const [piece, shas] of Object.entries(plan.purge)) {
    for (let k = 0; k < shas.length; k += CAP.purge) { rec.append({ ev: "purge", piece, shas: shas.slice(k, k + CAP.purge) }); events++; }
  }
  const purged = new Set<Sha>(Object.values(plan.purge).flat());
  const unlinked: Sha[] = [], missing: Sha[] = [], outside: Sha[] = [];
  for (const sha of [...new Set([...purged, ...plan.unlinkOnly])].sort()) {
    const path = storePath(objects, sha);
    if (path === null) { outside.push(sha); continue; }
    const st = lstatSync(path, { throwIfNoEntry: false });
    if (!st) { if (purged.has(sha)) missing.push(sha); continue; }
    if (!st.isFile()) continue; // never follow or remove anything but a plain object file
    unlinkSync(path);
    unlinked.push(sha);
  }
  return { events, unlinked, missing, outside, plan };
}

/** Newest modification time of a folder and everything directly or deeply in it, read without following links. */
function newest(path: string): number {
  const st = lstatSync(path);
  let t = st.mtimeMs;
  if (st.isDirectory() && !st.isSymbolicLink()) for (const name of readdirSync(path)) t = Math.max(t, newest(join(path, name)));
  return t;
}
const PARTIAL_RE = /^[0-7][0-9A-HJKMNP-TV-Z]{25}-[0-9a-f]{12}\.partial$/;
const JOB_DIR_RE = /^[0-9a-f]{16}$/;

/**
 * Partial uploads and job folders older than a day go (§ 7.4). An entry that is not one hub-made makes there
 * (a link, a stray file, a name off the grammar) is removed at once, without following it. `openBundles` are
 * the queue's leased or reserved bundles: a held or requeued job keeps its partial files however old.
 */
export function sweepScratch(dirs: { upload: string; work: string }, now: number, openBundles: ReadonlySet<string> = new Set()): { removed: string[] } {
  const removed: string[] = [];
  // Neither root is ever read through a link (M4).
  checkRoot(dirs.upload, "the upload folder");
  checkRoot(dirs.work, "the work folder");
  const sweep = (root: string, re: RegExp) => {
    for (const name of readdirSync(root)) {
      const path = join(root, name);
      const st = lstatSync(path);
      const dir = st.isDirectory() && !st.isSymbolicLink();
      const open = root === dirs.upload && openBundles.has(name.slice(0, -".partial".length));
      if (re.test(name) && dir && (open || now - newest(path) <= RETAIN.scratch)) continue;
      // A link is removed as a link; a real folder with everything in it (rm does not follow links inside it).
      rmSync(path, { recursive: dir, force: true });
      removed.push(`${root === dirs.upload ? "upload" : "work"}/${name}`);
    }
  };
  sweep(dirs.upload, PARTIAL_RE);
  sweep(dirs.work, JOB_DIR_RE);
  return { removed: removed.sort() };
}

/**
 * Objects no version of any piece names, older than a day: what a refused record line or a crash between
 * ingest and the record left behind. `keep` holds the queue's inputs, which the record does not name.
 */
export function sweepOrphans(ix: Index, objects: string, now: number, keep: ReadonlySet<Sha> = new Set()): { removed: Sha[] } {
  const named = new Set<Sha>([...keep]);
  for (const p of Object.values(ix.pieces)) for (const x of p.versions) for (const s of shasOf(x)) named.add(s);
  const removed: Sha[] = [];
  checkRoot(objects, "the objects folder");
  const root = join(objects, "sha256");
  const top = lstatSync(root, { throwIfNoEntry: false });
  if (top && (top.isSymbolicLink() || !top.isDirectory())) throw new Refused("objects/sha256 is not a plain folder");
  const shards = top ? readdirSync(root) : [];
  for (const shard of shards) {
    const dir = join(root, shard);
    const st = lstatSync(dir);
    if (!/^[0-9a-f]{2}$/.test(shard) || st.isSymbolicLink() || !st.isDirectory()) continue;
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      const st = lstatSync(path);
      if (!isSha(name) || name.slice(0, 2) !== shard || !st.isFile() || named.has(name)) continue;
      if (now - st.mtimeMs <= RETAIN.orphan) continue;
      unlinkSync(path);
      removed.push(name);
    }
  }
  return { removed: removed.sort() };
}

/**
 * The record's sentence once a piece's video files are gone (§ 7.4): "The video files left the hub on Nov 13."
 * Null while any of its media or audio is still kept.
 */
export function purgeLine(p: Piece, timeZone = "America/New_York"): string | null {
  const bytes = new Set(p.versions.flatMap(bytesOf));
  if (!bytes.size || !p.purged_at || [...bytes].some((s) => !p.purged.includes(s))) return null;
  const day = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone }).format(new Date(p.purged_at));
  return `The video files left the hub on ${day}.`;
}
