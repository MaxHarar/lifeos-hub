/**
 * git.ts: the git calls the memory keeper and window make, with no shell in between.
 *
 * Every call carries `-c core.fsmonitor=false`; the keeper adds `-c core.hooksPath=/dev/null` so nothing in
 * the record can run code on the hub. Output is returned to the caller and never printed here, because some
 * callers (the scanners) read output that may carry a value.
 * Design: HUB/memory/DESIGN.md sections 3.1, 3.2, 3.5.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

export interface Run { ok: boolean; code: number; out: string; err: string }

export interface GitOptions {
  /** The working tree (or a bare repo's git dir when `bare` is set). */
  cwd: string;
  env?: Record<string, string | undefined>;
  input?: string | Buffer;
  /** Turn hooks off for this call. The keeper always does. */
  noHooks?: boolean;
  timeoutMs?: number;
  /** Keep stdout as raw bytes (for blobs). */
  binary?: boolean;
}

/** One git call. `ok` is exit 0; the caller decides what a failure means. */
export function git(args: string[], o: GitOptions): Run {
  const pre = ["-c", "core.fsmonitor=false", "-c", "core.quotePath=false"];
  if (o.noHooks) pre.push("-c", "core.hooksPath=/dev/null");
  const r = spawnSync("git", [...pre, ...args], {
    cwd: o.cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...o.env } as NodeJS.ProcessEnv,
    input: o.input,
    encoding: o.binary ? "buffer" : "utf8",
    maxBuffer: 1 << 30,
    timeout: o.timeoutMs ?? 600_000,
  });
  const out = o.binary ? (r.stdout as unknown as Buffer)?.toString("latin1") ?? "" : ((r.stdout as unknown as string) ?? "");
  return { ok: r.status === 0, code: r.status ?? -1, out, err: String(r.stderr ?? "") };
}

/**
 * The object checks every fetch of the record makes: git checks each object it receives (fetch.fsckObjects), and
 * a tree entry named .git (any case, HFS ignorables, 8.3 form), `.`, `..`, an empty name or a non-canonical path
 * fails the fetch, so a hostile record never lands in a store. The window, the keeper, install-hub, the rehearsal
 * and every rollback fetch use the same list (security review L4, 2026-12-08). Objects already held are not
 * re-checked.
 */
export const FETCH_CHECKS = ["fetch.fsckObjects=true", "fetch.fsck.hasDotgit=error", "fetch.fsck.hasDot=error", "fetch.fsck.hasDotdot=error", "fetch.fsck.fullPathname=error", "fetch.fsck.emptyName=error"] as const;
/** FETCH_CHECKS as git arguments, to put before `fetch` or `pull`. */
export const fetchChecks = (): string[] => FETCH_CHECKS.flatMap((kv) => ["-c", kv]);
/** FETCH_CHECKS as shell text, for scripts run on the hub and for systemd units. */
export const FETCH_CHECKS_SH = FETCH_CHECKS.map((kv) => `-c ${kv}`).join(" ");

/**
 * The GitHub `owner/repo` a remote URL names, or null when it does not name one: `git@github.com:o/r(.git)`,
 * an SSH alias `alias:o/r(.git)`, `ssh://git@github.com/o/r(.git)` and `https://github.com/o/r(.git)`. A local path
 * names no GitHub repo. Owner and repo are held to GitHub's character set, so the result is safe in a URL.
 */
export function slugFromUrl(url: string): string | null {
  const u = url.trim();
  const m = /^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|[A-Za-z0-9._-]+@github\.com:|[A-Za-z0-9._-]+:(?!\/))([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/.exec(u);
  if (!m || u.startsWith("/") || u.startsWith(".")) return null;
  return `${m[1]}/${m[2]}`;
}

const GITHUB_SSH_HOSTS: ReadonlySet<string> = new Set(["github.com", "ssh.github.com"]);

/**
 * The ssh command git would run for a push from `cwd`, in git's own order: GIT_SSH_COMMAND, then
 * `core.sshCommand`, then GIT_SSH (a program, no arguments), then `ssh`. Null when a command is set that this
 * cannot split exactly as a shell would (quotes, variables, substitutions, redirections, globs), because then the
 * check and the push could run different programs.
 */
export function sshCommandFor(cwd: string, env?: Record<string, string>): string[] | null {
  const e = { ...process.env, ...env };
  const plain = (s: string): string[] | null => {
    const t = s.trim();
    if (t === "" || !/^[A-Za-z0-9 _./:=@%+,-]+$/.test(t)) return null;
    return t.split(/ +/);
  };
  if (e.GIT_SSH_COMMAND !== undefined) return plain(e.GIT_SSH_COMMAND);
  const cfg = git(["config", "--get", "core.sshCommand"], { cwd, env, noHooks: true });
  if (cfg.code === 0) return plain(cfg.out.replace(/\n$/, ""));
  if (cfg.code !== 1) return null;
  if (e.GIT_SSH !== undefined) return e.GIT_SSH.trim() === "" || /\s/.test(e.GIT_SSH.trim()) ? null : [e.GIT_SSH.trim()];
  return ["ssh"];
}

/**
 * The host `ssh` would connect to for `host` (an alias or a literal name), read from `ssh -G` (no connection
 * is made) with the same ssh command git would use from `cwd`. Null when it cannot be told.
 */
export function sshHostOf(alias: string, env?: Record<string, string>, cwd: string = process.cwd()): string | null {
  if (!/^[A-Za-z0-9._-]{1,253}$/.test(alias) || alias.startsWith("-")) return null;
  const words = sshCommandFor(cwd, env);
  if (!words) return null;
  const r = spawnSync(words[0]!, [...words.slice(1), "-G", alias], { encoding: "utf8", timeout: 10_000, env: { ...process.env, ...env } });
  if (r.status !== 0) return null;
  const line = (r.stdout ?? "").split("\n").find((l) => l.startsWith("hostname "));
  return line ? line.slice("hostname ".length).trim().toLowerCase() : null;
}

/**
 * Whether a push to `url` from the repo at `cwd` goes to GitHub. slugFromUrl alone does not say so: it reads
 * `alias:owner/repo` for any alias, and an alias is whatever ssh config makes it (a `Host github.com` block can
 * send even the literal name elsewhere). True only for https://github.com/, or an SSH form whose effective host
 * (`ssh -G`, literal github.com included) is github.com or ssh.github.com, and only when git has no
 * `url.<base>.insteadOf` or `pushInsteadOf` rule that would rewrite the URL (read with -z, so a value holding a
 * newline or a space cannot hide a rule; any git status but 0 or 1 is a refusal).
 */
export function pushesToGithub(url: string, o: { cwd: string; env?: Record<string, string>; sshHost?: (alias: string) => string | null }): boolean {
  const u = url.trim();
  const cfg = git(["config", "-z", "--get-regexp", "^url\\..*\\.(push)?insteadof$"], { cwd: o.cwd, env: o.env, noHooks: true });
  if (cfg.code !== 0 && cfg.code !== 1) return false;
  for (const rec of cfg.out.split("\0")) {
    if (!rec) continue;
    const nl = rec.indexOf("\n");
    const base = nl < 0 ? "" : rec.slice(nl + 1);
    if (base === "" || u.startsWith(base)) return false;
  }
  if (/^https:\/\/github\.com\//.test(u)) return true;
  const scp = /^(?:[A-Za-z0-9._-]+@)?([A-Za-z0-9._-]+):(?!\/)/.exec(u);
  const sshUrl = /^ssh:\/\/(?:[A-Za-z0-9._-]+@)?([A-Za-z0-9._-]+)(?::\d+)?\//.exec(u);
  const alias = scp?.[1] ?? sshUrl?.[1];
  if (!alias) return false;
  const host = (o.sshHost ?? ((a: string) => sshHostOf(a, o.env, o.cwd)))(alias);
  return host !== null && GITHUB_SSH_HOSTS.has(host);
}

/** Like git(), but throws with the step name when the call fails. */
export function must(args: string[], o: GitOptions, step = args[0]): string {
  const r = git(args, o);
  if (!r.ok) throw new Error(`git ${step} failed (exit ${r.code}): ${r.err.trim().split("\n").slice(-2).join(" ")}`);
  return r.out;
}

export const revParse = (ref: string, o: GitOptions): string | null => {
  const r = git(["rev-parse", "-q", "--verify", `${ref}^{commit}`], o);
  return r.ok ? r.out.trim() : null;
};

/** True when `a` is an ancestor of `b` (or equal). */
export const isAncestor = (a: string, b: string, o: GitOptions): boolean => git(["merge-base", "--is-ancestor", a, b], o).ok;

export const treeOf = (ref: string, o: GitOptions): string => must(["rev-parse", `${ref}^{tree}`], o, "rev-parse tree").trim();

/** Commit time (seconds) of a commit's committer date. */
export const committerTime = (ref: string, o: GitOptions): number => Number(must(["log", "-1", "--format=%ct", ref], o, "log").trim());

/** A commit's full message. */
export const message = (ref: string, o: GitOptions): string => must(["log", "-1", "--format=%B", ref], o, "log");

export interface Identity { name: string; email: string }

/** commit-tree with an explicit identity and dates, so nothing depends on the machine's git config. */
export function commitTree(tree: string, parents: string[], msg: string, o: GitOptions & { who: Identity; authorDate?: Date; committerDate?: Date }): string {
  const args = ["commit-tree", tree];
  for (const p of parents) args.push("-p", p);
  const iso = (d?: Date) => (d ? `${Math.floor(d.getTime() / 1000)} +0000` : undefined);
  const env = {
    ...o.env,
    GIT_AUTHOR_NAME: o.who.name, GIT_AUTHOR_EMAIL: o.who.email,
    GIT_COMMITTER_NAME: o.who.name, GIT_COMMITTER_EMAIL: o.who.email,
    ...(o.authorDate ? { GIT_AUTHOR_DATE: iso(o.authorDate) } : {}),
    ...(o.committerDate ? { GIT_COMMITTER_DATE: iso(o.committerDate) } : {}),
  };
  return must(args, { ...o, env, input: msg }, "commit-tree").trim();
}

/** Compare-and-swap a ref: fails (returns false) when the ref is not at `expected`. */
export function updateRef(ref: string, to: string, expected: string | null, reason: string, o: GitOptions): boolean {
  const args = ["update-ref", "-m", reason, ref, to];
  if (expected !== null) args.push(expected);
  return git(args, o).ok;
}

// ── Trailers ────────────────────────────────────────────────────────────────

/** Trailers as `Key: value` lines at the end of a message; repeated keys keep every value in order. */
export function parseTrailers(msg: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const blocks = msg.trimEnd().split(/\n\s*\n/);
  const last = blocks.at(-1) ?? "";
  for (const line of last.split("\n")) {
    const m = /^([A-Za-z][A-Za-z0-9-]*): ?(.*)$/.exec(line);
    if (!m) continue;
    const list = out.get(m[1]) ?? [];
    list.push(m[2]);
    out.set(m[1], list);
  }
  return out;
}

/** One trailer value, the first of its key. */
export const trailer = (t: Map<string, string[]>, key: string): string | undefined => t.get(key)?.[0];

/** A subject plus trailers. A value never holds a newline: it is cut at the first one. */
export function formatMessage(subject: string, trailers: Array<[string, string]>): string {
  const lines = trailers.map(([k, v]) => `${k}: ${String(v).split("\n")[0]}`);
  return `${subject}\n\n${lines.join("\n")}\n`;
}

// ── Changes between two commits ─────────────────────────────────────────────

export interface Change {
  status: "A" | "M" | "D" | "T";
  path: string;
  /** Tree-entry modes and object ids on each side ("000000" and all zeros where the side lacks the path). */
  oldMode: string; newMode: string; oldId: string; newId: string;
}

/** Tree-entry modes that are not a plain file: a symlink and a gitlink (submodule). */
export const LINK_MODES: ReadonlySet<string> = new Set(["120000", "160000"]);

/** The name a finding or hold carries when it is about a commit object (its message or headers), not a file. */
export const COMMIT_MESSAGE = "(commit message)";

/** A path whose bytes are not valid UTF-8: it cannot be named back to git exactly, so nothing may act on it by name. */
export class NonUtf8PathError extends Error {
  constructor() { super("a path is not valid UTF-8; nothing is applied"); this.name = "NonUtf8PathError"; }
}

const STRICT_UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/**
 * A path from git's raw bytes, decoded strictly. Throws NonUtf8PathError unless the bytes are valid UTF-8 and
 * encode back to exactly the same bytes, so the string handed back to git as a pathspec names the same entry.
 */
export function decodePath(bytes: Buffer): string {
  let s: string;
  try { s = STRICT_UTF8.decode(bytes); } catch { throw new NonUtf8PathError(); }
  if (!Buffer.from(s, "utf8").equals(bytes)) throw new NonUtf8PathError();
  return s;
}

/** A git call's stdout as bytes, NUL-split. Throws with the step name when the call fails. */
function mustFields(args: string[], o: GitOptions, step: string): Buffer[] {
  const out = Buffer.from(must(args, { ...o, binary: true }, step), "latin1");
  const fields: Buffer[] = [];
  let start = 0;
  for (let i = 0; i < out.length; i++) if (out[i] === 0) { fields.push(out.subarray(start, i)); start = i + 1; }
  if (start < out.length) fields.push(out.subarray(start));
  return fields;
}

/** `git diff --raw` records between two tree-ishes, with each path's raw bytes. */
function rawRecords(a: string, b: string, pathspec: string[], o: GitOptions): Array<{ meta: string; path: Buffer }> {
  const fields = mustFields(["diff", "--raw", "-z", "--no-renames", "--no-abbrev", a, b, "--", ...pathspec], o, "diff raw");
  if (fields.length % 2 !== 0) throw new Error("git diff --raw ended mid-record; nothing is applied");
  const out: Array<{ meta: string; path: Buffer }> = [];
  for (let i = 0; i < fields.length; i += 2) out.push({ meta: fields[i].toString("latin1"), path: fields[i + 1] });
  return out;
}

/**
 * `git diff --raw` between two tree-ishes over a pathspec, NUL-separated, renames off, full ids. Paths are read
 * as bytes and decoded strictly: a path that is not valid UTF-8 throws NonUtf8PathError (fail closed), since
 * its lossy decoding would name a different entry, or none, when handed back to git.
 */
export function changes(a: string, b: string, pathspec: string[], o: GitOptions): Change[] {
  const list: Change[] = [];
  for (const r of rawRecords(a, b, pathspec, o)) {
    const m = /^:(\d{6}) (\d{6}) ([0-9a-f]+) ([0-9a-f]+) ([AMDT])$/.exec(r.meta);
    if (!m) throw new Error("git diff --raw printed a record this parser does not know; nothing is applied");
    list.push({ status: m[5] as Change["status"], path: decodePath(r.path), oldMode: m[1], newMode: m[2], oldId: m[3], newId: m[4] });
  }
  return list;
}

/** How many changed paths between two tree-ishes are not valid UTF-8 (they would not round-trip). */
export function nonUtf8Paths(a: string, b: string, pathspec: string[], o: GitOptions): number {
  let n = 0;
  for (const r of rawRecords(a, b, pathspec, o)) {
    try { decodePath(r.path); } catch (e) { if (e instanceof NonUtf8PathError) n++; else throw e; }
  }
  return n;
}

/** A commit object's raw bytes (headers and message), as a latin1 string so every byte is kept one to one. */
export const rawCommit = (ref: string, o: GitOptions): string => must(["cat-file", "commit", ref], { ...o, binary: true }, "cat-file commit");

/** The empty tree's id in this repo's hash (written to the store, so every git command can read it). */
export const emptyTree = (o: GitOptions): string => must(["hash-object", "-t", "tree", "-w", "--stdin"], { ...o, input: "" }, "empty tree").trim();

/** `<mode> <id>` of the entry at `ref:path`, or null when `ref` has no such entry. The path is matched literally. */
export function entryAt(ref: string, path: string, o: GitOptions): string | null {
  const out = must(["ls-tree", "-z", "--full-tree", ref, "--", `:(literal)${path}`], o, "ls-tree entry");
  for (const rec of out.split("\0")) {
    const tab = rec.indexOf("\t");
    if (tab < 0 || rec.slice(tab + 1) !== path) continue;
    const [mode, , id] = rec.slice(0, tab).split(" ");
    return `${mode} ${id}`;
  }
  return null;
}

/** Paths a pathspec selects among the A/C/M/R/T changes between two commits (git's own matching). */
export function changedMatching(a: string, b: string, pathspec: string[], o: GitOptions): string[] {
  return mustFields(["diff", "--name-only", "-z", "--no-renames", "--diff-filter=ACMRT", a, b, "--", ...pathspec], o, "diff name-only")
    .filter((p) => p.length > 0).map(decodePath);
}

/** The exact paths among `paths` that the index holds (matched literally; names compared byte for byte). */
export function inIndex(paths: string[], o: GitOptions): Set<string> {
  const out = new Set<string>();
  for (let i = 0; i < paths.length; i += 200) {
    const ch = paths.slice(i, i + 200);
    for (const f of mustFields(["ls-files", "-z", "--cached", "--", ...ch.map((p) => `:(literal)${p}`)], o, "ls-files")) if (f.length) out.add(decodePath(f));
  }
  return new Set(paths.filter((p) => out.has(p)));
}

export interface Added {
  /** False when the diff could not be read with certainty; the caller must hold the path (fail closed). */
  ok: boolean;
  binary: boolean;
  lines: string[];
}

/**
 * The lines one path gains between two tree-ishes: `git diff -U0` of that path alone, named by a literal
 * pathspec, so no path is ever read back out of the patch text. Added lines are taken only inside a hunk, and
 * each hunk is read by the line counts its own `@@` header gives, so a content line that looks like a header
 * (`+++ b/x`, `diff --git`, `@@`) is still content. Anything the reader does not expect gives `ok: false`.
 */
export function addedLinesOf(a: string, b: string, path: string, o: GitOptions): Added {
  const fail: Added = { ok: false, binary: false, lines: [] };
  const r = git(["diff", "-U0", "--no-renames", "--no-color", "--no-ext-diff", "--no-textconv", a, b, "--", `:(literal)${path}`], o);
  if (!r.ok) return fail;
  const rows = r.out.split("\n");
  if (rows.at(-1) === "") rows.pop();
  const lines: string[] = [];
  let headers = 0, binary = false, oldLeft = 0, newLeft = 0, inHeader = false;
  for (const row of rows) {
    if (oldLeft > 0 || newLeft > 0) {
      if (row.startsWith("+") && newLeft > 0) { lines.push(row.slice(1)); newLeft--; }
      else if (row.startsWith("-") && oldLeft > 0) oldLeft--;
      else if (!row.startsWith("\\")) return fail;
      continue;
    }
    if (row.startsWith("\\")) continue; // "\ No newline at end of file" after a hunk's last line
    if (row.startsWith("@@")) {
      const h = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(row);
      if (!h || headers === 0) return fail;
      oldLeft = h[1] === undefined ? 1 : Number(h[1]);
      newLeft = h[2] === undefined ? 1 : Number(h[2]);
      inHeader = false;
      continue;
    }
    if (row.startsWith("diff --git ")) { headers++; inHeader = true; continue; }
    // Between "diff --git" and the first hunk sit header rows (index, modes, ---, +++, Binary files), which
    // carry no content. Anywhere else a row is unexpected.
    if (!inHeader) return fail;
    if (row.startsWith("Binary files ")) binary = true;
  }
  if (oldLeft > 0 || newLeft > 0 || headers === 0) return fail;
  return { ok: true, binary, lines };
}

/** The size in bytes of the blob at `ref:path`, or null when absent. */
export function blobSize(ref: string, path: string, o: GitOptions): number | null {
  const r = git(["cat-file", "-s", `${ref}:${path}`], o);
  return r.ok ? Number(r.out.trim()) : null;
}

/** The bytes of the blob at `ref:path`, or null when absent. */
export function blob(ref: string, path: string, o: GitOptions): Buffer | null {
  const r = spawnSync("git", ["-c", "core.fsmonitor=false", "cat-file", "blob", `${ref}:${path}`], { cwd: o.cwd, env: { ...process.env, ...o.env } as NodeJS.ProcessEnv, maxBuffer: 1 << 30 });
  return r.status === 0 ? (r.stdout as Buffer) : null;
}

// ── Throwaway repos ─────────────────────────────────────────────────────────

/**
 * A bare repo in a temp folder that borrows the objects of `objectsDir` through `objects/info/alternates`,
 * so everything written into it (blobs, trees, commits) lands in the temp folder and the real store does not
 * grow. `dispose()` deletes it.
 */
export function throwaway(objectsDir: string, prefix = "hub-mem-"): { dir: string; gitDir: string; o: GitOptions; dispose: () => void } {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  const gitDir = join(dir, "w.git");
  const r = git(["init", "-q", "--bare", gitDir], { cwd: dir });
  if (!r.ok) throw new Error(`git init failed: ${r.err}`);
  mkdirSync(join(gitDir, "objects", "info"), { recursive: true });
  writeFileSync(join(gitDir, "objects", "info", "alternates"), `${objectsDir}\n`);
  return { dir, gitDir, o: { cwd: gitDir, env: { GIT_DIR: gitDir } }, dispose: () => rmSync(dir, { recursive: true, force: true }) };
}

/** The object directory of a repo (its `.git/objects`, or a bare repo's `objects`). */
export function objectsDir(repo: string): string {
  const r = must(["rev-parse", "--git-path", "objects"], { cwd: repo }, "rev-parse objects").trim();
  return resolve(repo, r);
}

// ── Moving the Mac's main forward without touching its working tree ─────────

/**
 * Move `refs/heads/main` of a working repo forward to `target`, using git's own index lock (design 3.1 step 6,
 * rollback R5). The working tree is never written. Entries a session has staged (they differ from the old HEAD)
 * stay as staged; every other index entry takes `target`'s version. The ref moves by compare-and-swap, so a
 * session commit made meanwhile makes this fail and leaves everything as it was.
 * `target` must descend from HEAD; callers that need a merge make it first (commit-tree) and pass it here.
 */
export function forwardMain(repo: string, target: string, reason: string, opts: { sideways?: boolean } = {}): { ok: boolean; detail: string } {
  const { closeSync, openSync, renameSync: mv, rmSync: rm, writeSync, readFileSync: read } = require("node:fs") as typeof import("node:fs");
  const o: GitOptions = { cwd: repo };
  const head = revParse("HEAD", o);
  if (!head) return { ok: false, detail: "no HEAD" };
  if (git(["symbolic-ref", "-q", "HEAD"], o).out.trim() !== "refs/heads/main") return { ok: false, detail: "HEAD is not main" };
  if (head === target) return { ok: true, detail: "already there" };
  // `sideways` is only for window.ts resolve-pin, which first makes sure a refs/mac-folded/ ref keeps HEAD reachable.
  if (!opts.sideways && !isAncestor(head, target, o)) return { ok: false, detail: "the target does not descend from HEAD; nothing moved" };
  const gitDir = must(["rev-parse", "--absolute-git-dir"], o).trim();
  const lockPath = join(gitDir, "index.lock");
  let fd: number;
  try { fd = openSync(lockPath, "wx", 0o644); } catch { return { ok: false, detail: "index.lock exists: a session is writing the index; try again later" }; }
  const tmp = mkdtempSync(join(tmpdir(), "hub-fwd-"));
  try {
    const tmpIndex = join(tmp, "index");
    const to: GitOptions = { cwd: repo, env: { GIT_INDEX_FILE: tmpIndex } };
    must(["read-tree", target], to, "read-tree target");
    // Paths a session staged: the real index differs from the old HEAD there.
    const staged = must(["diff-index", "--cached", "--no-renames", "-z", "--name-status", head], o, "diff-index").split("\0").filter(Boolean);
    const info: string[] = [], removed: string[] = [];
    for (let i = 0; i + 1 < staged.length; i += 2) {
      const status = staged[i], path = staged[i + 1];
      if (status === "D") { removed.push(path); continue; }
      const entry = must(["ls-files", "-s", "-z", "--", `:(literal)${path}`], o, "ls-files").split("\0").filter(Boolean);
      info.push(...entry);
    }
    if (info.length) must(["update-index", "-z", "--index-info"], { ...to, input: info.join("\0") + "\0" }, "update-index");
    for (const p of removed) must(["update-index", "--force-remove", "--", p], to, "force-remove");
    writeSync(fd, read(tmpIndex));
    closeSync(fd);
    if (!updateRef("refs/heads/main", target, head, reason, o)) { rm(lockPath, { force: true }); return { ok: false, detail: "main moved meanwhile (a session committed); nothing changed" }; }
    mv(lockPath, join(gitDir, "index"));
    return { ok: true, detail: `main moved forward ${head.slice(0, 12)} -> ${target.slice(0, 12)}` };
  } catch (e) {
    try { closeSync(fd); } catch { /* closed */ }
    rm(lockPath, { force: true });
    return { ok: false, detail: (e as Error).message.split("\n")[0] };
  } finally {
    rm(tmp, { recursive: true, force: true });
  }
}
