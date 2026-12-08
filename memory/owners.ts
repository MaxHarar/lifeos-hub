/**
 * owners.ts: who may write which path of the record, and what is held back from it.
 *
 * One owner per file of record (design 3.4): the hub owns `MEMORY/HUB/**`, the Mac owns everything else.
 * Holds (design 3.6) are applied by the Mac when it builds a batch and checked again by the keeper before a
 * batch reaches `main`. A hold is named by path and rule, never by content.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { addedLinesOf, blob, blobSize, type Change, changedMatching, changes, COMMIT_MESSAGE, emptyTree, type GitOptions, LINK_MODES, must, rawCommit, revParse } from "./git";

export const HUB_OWNED = ["MEMORY/HUB/"] as const;
/** Paths a person must release before a change reaches the record (decision 4). */
export const HELD = ["PROJECTS.md"] as const;
/** Path names that belong to employer work (case-insensitive). */
export const EMPLOYER_PATHS: readonly RegExp[] = [/(^|[/_.-])acme([/_.-]|$)/i, /workpipeline/i, /work-?docs/i, /workapp/i, /acmeco/i];
/** Employer terms, matched as whole words, case-sensitive, on added lines only (decision 7 adds more). */
export const EMPLOYER_TERMS: readonly string[] = ["ACME", "WorkApp", "WorkPipeline", "work docs", "work docs"];
/** Files whose deletion is always held. */
export const PROTECTED = [
  "PRINCIPAL/PRINCIPAL_IDENTITY.md", "PRINCIPAL/PRINCIPAL_MEMORY.md", "DIGITAL_ASSISTANT/DA_IDENTITY.md", "DIGITAL_ASSISTANT/DA_MEMORY.md",
  "TELOS/TELOS.md", "MEMORY/LEDGER/cortex-events.jsonl", "MEMORY/STATE/work.json", "HUB/ISA.md",
] as const;
export const MASS_DELETE_MAX = 50;
/** GitHub refuses blobs over 100 MB; the record holds none over 50 MiB. */
export const MAX_BLOB = 50 * 1024 * 1024;

export type Owner = "hub" | "mac";
/** The owner of a path. Total by construction: a path is hub-owned or Mac-owned, never both, never neither. */
export const ownerOf = (path: string): Owner => (HUB_OWNED.some((p) => path.startsWith(p)) ? "hub" : "mac");

/** git pathspec for every Mac-owned path (the record minus the hub's subtree and the window's conflict folder). */
export const macPathspec = (): string[] => [".", ":(exclude)MEMORY/HUB", ":(exclude).hub-sync"];
export const hubPathspec = (): string[] => ["MEMORY/HUB"];

// ── The secrets guard's own pathspecs ───────────────────────────────────────

/** Extra env-shaped paths M2 holds that the guard allows into a commit (the sealed pair). */
export const SEALED_PATHSPECS = [":(top,glob)**/.env.age", ":(top,glob)**/.env.age.meta.json"] as const;

/**
 * The pathspecs on the guard's `git diff --cached --name-only -z --diff-filter=ACMRT --` line, read from the
 * guard file itself so the two never drift. Throws (fails closed) when the file is missing, unreadable, or
 * parses to no pathspec.
 */
export function guardPathspecs(guardFile: string): string[] {
  if (!existsSync(guardFile)) throw new Error(`the secrets guard is missing at ${guardFile}; nothing ships`);
  let text: string;
  try { text = readFileSync(guardFile, "utf8"); } catch { throw new Error(`the secrets guard at ${guardFile} cannot be read; nothing ships`); }
  const lines = text.split("\n");
  const start = lines.findIndex((l) => /^\s*git diff --cached --name-only -z --diff-filter=ACMRT --\s*\\?\s*$/.test(l));
  if (start < 0) throw new Error("the secrets guard has no staged-path listing line; nothing ships");
  const specs: string[] = [];
  for (let i = start + 1; i < lines.length; i++) {
    const l = lines[i];
    for (const m of l.matchAll(/'(:\([^)]*\)[^']*)'/g)) specs.push(m[1]);
    if (!/\\\s*$/.test(l)) break;
  }
  if (specs.length === 0 || !specs.some((s) => !/exclude/.test(s))) throw new Error("the secrets guard parsed to no pathspec; nothing ships");
  return specs;
}

/** Paths among the A/C/M/R/T changes `a..b` that the guard refuses, plus any sealed env file. */
export function envPathsChanged(a: string, b: string, guardFile: string, o: GitOptions): string[] {
  const specs = guardPathspecs(guardFile);
  const refused = changedMatching(a, b, specs, o);
  const sealed = changedMatching(a, b, [...SEALED_PATHSPECS], o);
  return [...new Set([...refused, ...sealed])].sort();
}

// ── Hold rules ──────────────────────────────────────────────────────────────

/**
 * `link`: a symlink or gitlink entry, which could make a reader of the run copy leave it.
 * `unparsed`: the path's diff could not be read with certainty, so its added lines are unknown (fail closed).
 */
export type HoldRule = "held" | "employer-path" | "employer-term" | "env-path" | "link" | "git-control" | "unparsed" | "large-file" | "mass-delete" | "protected-delete" | "scanner" | "torn";
export interface Hold { path: string; rule: HoldRule; id?: string }

/**
 * `git-control`: a file git reads as instructions about the tree itself, at any depth. `.gitattributes` can drop
 * files from `git archive` (the run copy) or rewrite them on the way out; `.gitmodules` names other repositories.
 * Nothing in the record needs one, so a batch never brings one in. Matched case-insensitively (the Mac's disk is).
 */
export const GIT_CONTROL_FILES: readonly string[] = [".gitattributes", ".gitmodules"];
export const isGitControl = (path: string): boolean => GIT_CONTROL_FILES.includes((path.split("/").at(-1) ?? "").toLowerCase());

// ── Releases ────────────────────────────────────────────────────────────────

/** A path's stable id: `path-id:` and the first 12 hex of the SHA-256 of its UTF-8 bytes. Both sides compute it. */
export const pathId = (path: string): string => `path-id:${createHash("sha256").update(path).digest("hex").slice(0, 12)}`;

/**
 * One question a release answers: may the hold of `rule` on `path` be lifted, for the content `blob` (the
 * path's object id on the side being checked; null for a set of deletions, whose `path` is `deletions:<id>`)?
 */
export interface ReleaseQuery { path: string; rule: HoldRule; blob: string | null }
export type ReleaseCheck = (q: ReleaseQuery) => boolean;

/**
 * The rules a `Mac-Released` trailer may lift on the hub. A trailer is written by whatever pushed the batch, so it
 * can never lift an employer, env, link or git-control hold there: those are released only on the hub
 * (`keeper.ts release`), a channel no Mac session reaches. A deletion release is already bound to its exact
 * path set by its id.
 */
export const TRAILER_RELEASABLE: ReadonlySet<HoldRule> = new Set<HoldRule>(["held", "mass-delete", "protected-delete"]);
/** The rules a person's release on the hub may lift. `env-path`, `link`, `git-control`, `large-file` are never lifted. */
export const HUB_RELEASABLE: ReadonlySet<HoldRule> = new Set<HoldRule>(["held", "employer-path", "employer-term", "mass-delete", "protected-delete"]);

/**
 * The value of one `Mac-Released` trailer for a path: its id (never its text, so an employer-named path never
 * reaches a message) and the object id of the content released. A release for one version never carries to the
 * next. A set of deletions is released as `deletions:<id>`.
 */
export const releaseTrailerValue = (path: string, blob: string): string => `${pathId(path)} ${blob}`;

export interface TrailerReleases { paths: Array<{ id: string; blob: string }>; deletions: string[]; ignored: number }

/** Parse `Mac-Released` values. Only `path-id:<12 hex> <object id>` and `deletions:<12 hex>` count; anything else (a raw path) is ignored and counted. */
export function parseReleaseTrailers(values: readonly string[]): TrailerReleases {
  const out: TrailerReleases = { paths: [], deletions: [], ignored: 0 };
  for (const v of values) {
    const p = /^(path-id:[0-9a-f]{12}) ([0-9a-f]{40}|[0-9a-f]{64})$/.exec(v.trim());
    const d = /^(deletions:[0-9a-f]{12})$/.exec(v.trim());
    if (p) out.paths.push({ id: p[1], blob: p[2] });
    else if (d) out.deletions.push(d[1]);
    else out.ignored++;
  }
  return out;
}

/** A release check from the trailers of one batch: TRAILER_RELEASABLE rules only, each path bound to its blob. */
export function trailerReleaseCheck(t: TrailerReleases): ReleaseCheck {
  return (q) => {
    if (!TRAILER_RELEASABLE.has(q.rule)) return false;
    if (q.blob === null) return t.deletions.includes(q.path);
    const id = pathId(q.path);
    return t.paths.some((p) => p.id === id && p.blob === q.blob);
  };
}

/** The window passes its release log as a set of paths and `deletions:<id>` entries; the keeper passes a check. */
const releaseOf = (r: Set<string> | ReleaseCheck): ReleaseCheck => (typeof r === "function" ? r : (q) => r.has(q.path));

/**
 * Rules that hold back content (as opposed to a deletion). A batch any of these applies to is never made a
 * parent of `main`, since its tree and history would make the held content reachable from `main`.
 */
export const CONTENT_RULES: ReadonlySet<HoldRule> = new Set<HoldRule>(["held", "employer-path", "employer-term", "env-path", "link", "git-control", "unparsed", "large-file"]);

export const isEmployerPath = (path: string): boolean => EMPLOYER_PATHS.some((r) => r.test(path));

const TERM_RES = EMPLOYER_TERMS.map((t) => new RegExp(`(^|[^A-Za-z0-9_])${t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^A-Za-z0-9_])`));
/** True when a line names an employer term as a whole word. Only the verdict leaves this function. */
export const namesEmployer = (line: string): boolean => TERM_RES.some((r) => r.test(line));

/**
 * True when any line of a commit object (its headers and message, read byte for byte) names an employer term, or
 * any word on it is an employer-named path (a `Mac-Held` or `Mac-Folded` trailer can carry one). Verdict only.
 */
export const commitNamesEmployer = (raw: string): boolean => raw.split("\n").some((l) => namesEmployer(l) || l.split(/\s+/).some((w) => w !== "" && isEmployerPath(w)));

/**
 * How a path is named in anything the keeper writes to the record (commit trailers, status.json). A path that
 * is itself held content (it names the employer) or carries a control character is named by a stable id the
 * Mac can compute from its own path, `path-id:` and the first 12 hex of its SHA-256, never by its text.
 * `opaque` names every path by id (the fallback when a scanner flags the keeper's own message).
 */
export function pathLabel(path: string, opaque = false): string {
  if (!opaque && path === COMMIT_MESSAGE) return path;
  if (opaque || isEmployerPath(path) || namesEmployer(path) || /[\u0000-\u001f\u007f]/.test(path)) return pathId(path);
  return path;
}

/** The id of a set of held deletions: both sides compute it from the sorted paths, so a release names the same set. */
export const deletionHoldId = (paths: string[]): string => createHash("sha256").update([...paths].sort().join("\0")).digest("hex").slice(0, 12);

export interface HoldInput {
  base: string;
  tip: string;
  /** The secrets guard file (fail closed when missing). */
  guardFile: string;
  /**
   * What a person released. The window passes its release log (paths and `deletions:<id>` entries), which lifts
   * every releasable rule for a path whatever its content. The keeper passes a ReleaseCheck that names the rule
   * and the content (TRAILER_RELEASABLE from a batch's trailers, HUB_RELEASABLE from a release made on the hub).
   */
  released: Set<string> | ReleaseCheck;
  o: GitOptions;
  /** The paths to check: Mac-owned paths by default; the history check passes the whole tree. */
  pathspec?: string[];
}

/**
 * Every hold of design 3.6 that applies to the Mac-owned changes `base..tip`, except the scanner and torn-line
 * rules (the scanner rule needs the scanners; the torn rule is the window's). Throws when the guard is missing.
 * `base` and `tip` may be any tree-ish (the history check passes the empty tree as the base of a root commit).
 */
export function holdsFor(i: HoldInput): { holds: Hold[]; changes: Change[] } {
  const ch = changes(i.base, i.tip, i.pathspec ?? macPathspec(), i.o);
  const holds: Hold[] = [];
  const held = (path: string, rule: HoldRule, id?: string) => holds.push(id ? { path, rule, id } : { path, rule });
  const rel = releaseOf(i.released);
  for (const p of envPathsChanged(i.base, i.tip, i.guardFile, i.o)) held(p, "env-path");
  const live = ch.filter((c) => c.status !== "D");
  // A symlink or gitlink is held whatever else it is, released or not: nothing in the record may point outside it.
  for (const c of live) if (LINK_MODES.has(c.newMode)) held(c.path, "link");
  // So is a file git reads as instructions about the tree (.gitattributes, .gitmodules), at any depth.
  for (const c of live) if (isGitControl(c.path)) held(c.path, "git-control");
  for (const c of live) {
    if ((HELD as readonly string[]).includes(c.path)) { if (!rel({ path: c.path, rule: "held", blob: c.newId })) held(c.path, "held"); }
    else if (isEmployerPath(c.path) && !rel({ path: c.path, rule: "employer-path", blob: c.newId })) held(c.path, "employer-path");
  }
  // Deletions of an employer path or a held path are not new employer text; they ship unless the deletion rules hold them.
  // Each path is diffed on its own, so a path is never read back out of patch text; an unreadable diff holds the path.
  for (const c of live) {
    if (LINK_MODES.has(c.newMode)) continue;
    if (c.oldId === c.newId) continue; // a mode change only: no new content
    if (rel({ path: c.path, rule: "employer-term", blob: c.newId })) continue;
    const a = addedLinesOf(i.base, i.tip, c.path, i.o);
    if (!a.ok) { held(c.path, "unparsed"); continue; }
    let names = false;
    if (a.binary) {
      const bytes = blob(i.tip, c.path, i.o);
      names = bytes !== null && bytes.length <= MAX_BLOB && namesEmployer(bytes.toString("latin1"));
    } else names = a.lines.some(namesEmployer);
    if (names) held(c.path, "employer-term");
  }
  for (const c of live) {
    const size = blobSize(i.tip, c.path, i.o);
    if (size !== null && size > MAX_BLOB) held(c.path, "large-file");
  }
  const deleted = ch.filter((c) => c.status === "D").map((c) => c.path);
  if (deleted.length > MASS_DELETE_MAX) {
    const id = deletionHoldId(deleted);
    if (!rel({ path: `deletions:${id}`, rule: "mass-delete", blob: null })) for (const p of deleted) held(p, "mass-delete", id);
  }
  for (const p of deleted) {
    if ((PROTECTED as readonly string[]).includes(p) && !rel({ path: `deletions:${deletionHoldId([p])}`, rule: "protected-delete", blob: null }) && !holds.some((h) => h.path === p)) held(p, "protected-delete", deletionHoldId([p]));
  }
  // One hold per path: the first rule found names it.
  const seen = new Set<string>();
  return { holds: holds.filter((h) => (seen.has(h.path) ? false : (seen.add(h.path), true))), changes: ch };
}

/** More commits than this in a batch's own history are not walked; the batch is then not made a parent. */
export const HISTORY_MAX = 200;

/**
 * The content holds (CONTENT_RULES) that any single commit of `base..tip` carries, over the whole tree, each
 * commit against its first parent (a root commit against the empty tree). A blob a commit of the range holds is
 * either new against its first parent, and so in that commit's diff, or came from that parent, which is either
 * in the range (checked) or already reachable from `base`. So an empty result means nothing in the range's
 * history would be held. Each commit object itself (message and headers) is reachable too, so one that names the
 * employer is an `employer-term` hold on COMMIT_MESSAGE. `error` is set when the range is too long to walk or a
 * commit cannot be read (a path that is not UTF-8, for one); the caller treats that as a hold.
 */
export function historyHolds(i: HoldInput): { holds: Array<Hold & { commit: string }>; error?: string } {
  const commits = must(["rev-list", "--topo-order", `${i.base}..${i.tip}`], i.o, "rev-list history").split("\n").filter(Boolean);
  if (commits.length > HISTORY_MAX) return { holds: [], error: `more than ${HISTORY_MAX} commits` };
  const empty = commits.length ? emptyTree(i.o) : "";
  const out: Array<Hold & { commit: string }> = [];
  for (const c of commits) {
    try {
      if (commitNamesEmployer(rawCommit(c, i.o))) out.push({ path: COMMIT_MESSAGE, rule: "employer-term", commit: c });
      const parent = revParse(`${c}^1`, i.o) ?? empty;
      for (const h of holdsFor({ ...i, base: parent, tip: c, pathspec: ["."] }).holds) if (CONTENT_RULES.has(h.rule)) out.push({ ...h, commit: c });
    } catch (e) {
      // Only the error's kind leaves here: its message may come from git and name a path.
      return { holds: [], error: `a commit could not be checked (${(e as Error).name})` };
    }
  }
  return { holds: out };
}
