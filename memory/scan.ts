/**
 * scan.ts: both secret scanners over exactly the commits about to be pushed, keeping only file and rule.
 *
 * Measured on 2026-12-07 (build-A.md, Stage 0): neither gitleaks 8.30.1 nor trufflehog 3.99.2 reads the
 * content a merge commit introduces, and trufflehog given a branch that does not exist exits 0 having scanned
 * nothing. The keeper's commits and the Mac's folded batches are merges. So a range is scanned through a
 * straight copy of it, built in a throwaway repo that borrows the real objects: one commit per commit of the
 * range, in topological order, each with that commit's tree and the previous copy as its only parent. Every
 * file state the push carries that the base did not have is then a plain diff both scanners read. Each copy also
 * holds its original commit object (headers and message) as a file, since neither scanner reads the message of
 * a copy and every original message the push carries becomes reachable; a finding there names COMMIT_MESSAGE.
 * On top sits
 * a canary commit holding a value made for this scan; a scanner that does not report the canary did not scan,
 * and the scan fails closed.
 *
 * Nothing a scanner prints that can carry a value (trufflehog `Raw`, `RawV2`, gitleaks `Secret`, `Match`)
 * leaves this file: gitleaks writes a redacted report into the throwaway folder, trufflehog's JSON is read
 * from a pipe, and only the rule or detector name, the file and the commit are kept (ISC-247).
 * EXIT (CLI): 0 clean · 1 findings · 2 the scan could not finish
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { addedLinesOf, blob, COMMIT_MESSAGE, commitTree, decodePath, type GitOptions, must, objectsDir, throwaway } from "./git";

export interface Finding { scanner: "gitleaks" | "trufflehog"; rule: string; file: string; commit: string }
export interface ScanResult { ok: boolean; findings: Finding[]; error?: string; commits: number }
export interface Scanners { gitleaks: string; trufflehog: string; timeoutMs?: number }

export const DEFAULT_SCANNERS: Scanners = {
  gitleaks: process.env.HUB_GITLEAKS ?? "gitleaks",
  trufflehog: process.env.HUB_TRUFFLEHOG ?? "trufflehog",
};

/**
 * The trufflehog argument list. `--no-verification` keeps candidate values from going to vendor APIs; `--no-update`
 * keeps the pinned binary. `--no-ignore-tag` reports a line even when it carries trufflehog's inline ignore comment,
 * and `--no-trust-local-git-config` keeps the scanned repo's own config out (both checked in `trufflehog git --help`,
 * 3.99.2). No config, include or exclude file is ever passed.
 */
export const trufflehogArgs = (repoUrl: string, since: string, branch: string): string[] =>
  ["git", repoUrl, "--bare", "--since-commit", since, "--branch", branch, "--no-update", "--no-verification", "--no-ignore-tag", "--no-trust-local-git-config", "--json", "--fail", "--no-color"];

/**
 * The gitleaks argument list: report redacted, exit 99 when anything is found. `--ignore-gitleaks-allow` scans a
 * line even when it carries gitleaks' inline allow comment, and `--gitleaks-ignore-path` points at an empty folder
 * made for the scan, so no ignore file from the working directory applies (`gitleaks git --help`, 8.30.1). No
 * config or baseline is passed, and the config environment variables are removed before it runs (scannerEnv).
 */
export const gitleaksArgs = (repo: string, range: string, report: string, ignoreDir: string): string[] =>
  ["git", "--log-opts", range, "--redact=100", "--no-banner", "--no-color", "--ignore-gitleaks-allow", "--gitleaks-ignore-path", ignoreDir, "--exit-code", "99", "--report-format", "json", "--report-path", report, repo];

/** Environment variables either scanner reads its config from; removed so nothing outside the scan steers it. */
const SCANNER_CONFIG_ENV = ["GITLEAKS_CONFIG", "GITLEAKS_CONFIG_TOML"];
const scannerEnv = (): NodeJS.ProcessEnv => Object.fromEntries(Object.entries(process.env).filter(([k]) => !SCANNER_CONFIG_ENV.includes(k)));

/**
 * Inline suppression markers either scanner honours (found in each binary's strings and help: gitleaks 8.30.1,
 * trufflehog 3.99.2), built from parts so this file never carries one itself: the record holds this file, and a
 * literal marker here would be a finding on every push of it. Matched case-insensitively.
 */
export const SUPPRESSION_MARKERS: ReadonlyArray<{ scanner: Finding["scanner"]; marker: string }> = [
  { scanner: "gitleaks", marker: ["gitleaks", "allow"].join(":") },
  { scanner: "trufflehog", marker: ["trufflehog", "ignore"].join(":") },
];
/** File names either scanner reads as config or an ignore list when they sit in the folder it scans (case-insensitive, any depth). */
export const SUPPRESSION_FILES: ReadonlyArray<{ scanner: Finding["scanner"]; name: RegExp }> = [
  { scanner: "gitleaks", name: /^\.gitleaks(ignore|\.toml)$/i },
  { scanner: "trufflehog", name: /^\.trufflehog/i },
];
/** The rule a suppression finding carries. */
export const SUPPRESSION_RULE = "scanner-suppression";

const markersIn = (text: string): Finding["scanner"][] => { const t = text.toLowerCase(); return SUPPRESSION_MARKERS.filter((m) => t.includes(m.marker)).map((m) => m.scanner); };

/**
 * Suppression findings in one copy against the previous one: an added line that carries an inline marker, and an
 * added or changed file named like a scanner's config or ignore file. Paths come from `-z` output as bytes and
 * each candidate's added lines from its own diff (addedLinesOf), never from patch text. Throws when a path is
 * not UTF-8 or a candidate's diff cannot be read, which fails the scan closed.
 */
function suppressionsIn(prev: string, copy: string, o: GitOptions): Array<{ scanner: Finding["scanner"]; file: string }> {
  const out: Array<{ scanner: Finding["scanner"]; file: string }> = [];
  const names = (args: string[]) => {
    const raw = Buffer.from(must(["diff-tree", "-r", "-z", "--no-renames", "--name-only", ...args, prev, copy], { ...o, binary: true }, "diff-tree suppression"), "latin1");
    const fields: string[] = [];
    let start = 0;
    for (let k = 0; k < raw.length; k++) if (raw[k] === 0) { if (k > start) fields.push(decodePath(raw.subarray(start, k))); start = k + 1; }
    if (start < raw.length) fields.push(decodePath(raw.subarray(start)));
    return fields;
  };
  for (const file of names(["--diff-filter=ACMRT"])) {
    const base = file.split("/").at(-1) ?? "";
    for (const f of SUPPRESSION_FILES) if (f.name.test(base)) out.push({ scanner: f.scanner, file });
  }
  // -G finds every path whose diff has a line matching any marker (added or removed); only added lines count.
  // The extended regex spells each letter in both cases, so no ignore-case option is needed.
  const pattern = SUPPRESSION_MARKERS.map((m) => [...m.marker].map((ch) => (/[a-z]/i.test(ch) ? `[${ch.toLowerCase()}${ch.toUpperCase()}]` : ch)).join("")).join("|");
  for (const file of names(["--text", `-G${pattern}`])) {
    const a = addedLinesOf(prev, copy, file, o);
    if (!a.ok) throw new Error("a diff could not be read for the suppression check");
    const hits = new Set<Finding["scanner"]>();
    if (a.binary) {
      const bytes = blob(copy, file, o);
      for (const s of markersIn(bytes ? bytes.toString("latin1") : "")) hits.add(s);
    } else for (const l of a.lines) for (const s of markersIn(l)) hits.add(s);
    for (const scanner of hits) out.push({ scanner, file });
  }
  return out;
}

const WHO = { name: "scan", email: "scan@hub.invalid" };
/** A fixed date for scan copies, so the copies of one range are the same objects every time. */
const EPOCH = new Date(1_000_000_000_000);

/**
 * Scan every file state `tip` carries beyond `base` (null: the whole history of `tip`) in the repo at `repo`
 * (a working tree or a bare git dir). Fails closed: any error, a missing scanner or a missed canary gives
 * `ok: false`.
 */
export function scanRange(repo: string, base: string | null, tip: string, s: Scanners = DEFAULT_SCANNERS): ScanResult {
  let t: ReturnType<typeof throwaway> | null = null;
  try {
    const objs = objectsDir(repo);
    const ro: GitOptions = { cwd: repo };
    const range = base ? [`${base}..${tip}`] : [tip];
    const commits = must(["rev-list", "--topo-order", "--reverse", ...range], ro, "rev-list").split("\n").filter(Boolean);
    t = throwaway(objs, "hub-scan-");
    const o = t.o;
    // The empty tree is the root of a scan without a base.
    const emptyTree = must(["hash-object", "-t", "tree", "-w", "--stdin"], { ...o, input: "" }, "empty tree").trim();
    const root = base ? must(["rev-parse", `${base}^{tree}`], ro, "base tree").trim() : emptyTree;
    let prev = commitTree(root, [], "scan base", { ...o, who: WHO, authorDate: EPOCH, committerDate: EPOCH });
    const start = prev;
    const back = new Map<string, string>();
    /** Copies in order, each after the one before it, for the suppression check. */
    const chain: string[] = [start];
    const nonce = randomBytes(6).toString("hex");
    // Each copy also carries its original commit object (headers and message, byte for byte) as one file,
    // `<msgDir>/<commit>.txt`, in place of the previous copy's, so both scanners read every message the push
    // carries as added lines. A finding there is reported as COMMIT_MESSAGE on the original commit.
    const msgDir = `.scan-message-${nonce}`;
    for (const c of commits) {
      const tree = must(["rev-parse", `${c}^{tree}`], ro, "tree").trim();
      const raw = Buffer.from(must(["cat-file", "commit", c], { ...ro, binary: true }, "cat-file commit"), "latin1");
      const msgBlob = must(["hash-object", "-w", "--stdin"], { ...o, input: raw }, "message blob").trim();
      const sub = must(["mktree", "-z"], { ...o, input: `100644 blob ${msgBlob}\t${c}.txt\0` }, "message tree").trim();
      const entries = Buffer.from(must(["ls-tree", "-z", tree], { ...o, binary: true }, "ls-tree root"), "latin1");
      const withMsg = must(["mktree", "-z"], { ...o, input: Buffer.concat([entries, Buffer.from(`040000 tree ${sub}\t${msgDir}\0`)]) }, "copy tree").trim();
      prev = commitTree(withMsg, [prev], "scan copy", { ...o, who: WHO, authorDate: EPOCH, committerDate: EPOCH });
      back.set(prev, c);
      chain.push(prev);
    }
    // The canary: a value made for this scan, in a file no repo holds. Both scanners must report it.
    const canaryPath = `.scan-canary-${nonce}/token.txt`;
    const value = "ghp_" + randomBytes(27).toString("base64").replace(/[^A-Za-z0-9]/g, "").padEnd(36, "q").slice(0, 36);
    const blobId = must(["hash-object", "-w", "--stdin"], { ...o, input: `token = "${value}"\n` }, "canary blob").trim();
    const idx = join(t.dir, "canary.index");
    const io: GitOptions = { ...o, env: { ...o.env, GIT_INDEX_FILE: idx } };
    must(["read-tree", prev], io, "read-tree");
    must(["update-index", "--add", "--cacheinfo", `100644,${blobId},${canaryPath}`], io, "update-index");
    const canaryTree = must(["write-tree"], io, "write-tree").trim();
    const canary = commitTree(canaryTree, [prev], "scan canary", { ...o, who: WHO, authorDate: EPOCH, committerDate: EPOCH });
    must(["update-ref", "refs/heads/scan", canary], o, "update-ref");

    const findings: Finding[] = [];
    const isCanary = (f: string) => f === canaryPath;
    /** A finding in a message file names COMMIT_MESSAGE and the original commit the file was made from. */
    const msgRe = new RegExp(`^${msgDir.replace(/[.]/g, "\\.")}/([0-9a-f]{40,64})\\.txt$`);
    const place = (file: string, commit: string): { file: string; commit: string } => {
      const m = msgRe.exec(file);
      return m ? { file: COMMIT_MESSAGE, commit: m[1] } : { file, commit: back.get(commit) ?? commit };
    };

    // Suppression markers first: a line or file that tells a scanner to look away is a finding of its own, on
    // top of whatever the scanners (run with inline suppression off) report for it.
    for (let k = 1; k < chain.length; k++) {
      for (const x of suppressionsIn(chain[k - 1], chain[k], o)) findings.push({ scanner: x.scanner, rule: SUPPRESSION_RULE, ...place(x.file, chain[k]) });
    }

    // gitleaks: run from an empty folder made for this scan, which is also its ignore-file path.
    const quiet = join(t.dir, "empty");
    mkdirSync(quiet);
    const report = join(t.dir, "gitleaks.json");
    const gl = spawnSync(s.gitleaks, gitleaksArgs(t.gitDir, `${start}..${canary}`, report, quiet), { cwd: quiet, env: scannerEnv(), stdio: ["ignore", "ignore", "ignore"], timeout: s.timeoutMs ?? 600_000 });
    if (gl.error) return { ok: false, findings: [], commits: commits.length, error: `gitleaks could not run (${(gl.error as NodeJS.ErrnoException).code ?? "error"})` };
    if (gl.status !== 99 && gl.status !== 0) return { ok: false, findings: [], commits: commits.length, error: `gitleaks could not finish (exit ${gl.status ?? gl.signal})` };
    let glSawCanary = false;
    try {
      const rows = JSON.parse(readFileSync(report, "utf8")) as Array<{ RuleID?: string; File?: string; Commit?: string }>;
      for (const r of rows) {
        if (isCanary(r.File ?? "")) { glSawCanary = true; continue; }
        findings.push({ scanner: "gitleaks", rule: String(r.RuleID ?? "unknown"), ...place(String(r.File ?? ""), String(r.Commit ?? "")) });
      }
    } catch { return { ok: false, findings: [], commits: commits.length, error: "scanner output unreadable (gitleaks)" }; }
    finally { rmSync(report, { force: true }); }
    if (!glSawCanary) return { ok: false, findings: [], commits: commits.length, error: "gitleaks did not report the canary, so it did not scan" };

    // trufflehog: stdout is read from a pipe and only names are kept.
    const th = spawnSync(s.trufflehog, trufflehogArgs(`file://${t.gitDir}`, start, "scan"), { cwd: quiet, env: scannerEnv(), stdio: ["ignore", "pipe", "ignore"], maxBuffer: 1 << 28, timeout: s.timeoutMs ?? 600_000, encoding: "utf8" });
    if (th.error) return { ok: false, findings: [], commits: commits.length, error: `trufflehog could not run (${(th.error as NodeJS.ErrnoException).code ?? "error"})` };
    if (th.status !== 183 && th.status !== 0) return { ok: false, findings: [], commits: commits.length, error: `trufflehog could not finish (exit ${th.status ?? th.signal})` };
    let thSawCanary = false;
    for (const line of (th.stdout ?? "").split("\n")) {
      if (!line.trim()) continue;
      let x: { DetectorName?: string; SourceMetadata?: { Data?: { Git?: { file?: string; commit?: string } } } };
      try { x = JSON.parse(line); } catch { return { ok: false, findings: [], commits: commits.length, error: "scanner output unreadable (trufflehog)" }; }
      const g = x.SourceMetadata?.Data?.Git ?? {};
      if (isCanary(g.file ?? "")) { thSawCanary = true; continue; }
      findings.push({ scanner: "trufflehog", rule: String(x.DetectorName ?? "unknown"), ...place(String(g.file ?? ""), String(g.commit ?? "")) });
    }
    if (!thSawCanary) return { ok: false, findings: [], commits: commits.length, error: "trufflehog did not report the canary, so it did not scan" };
    return { ok: true, findings: dedupe(findings), commits: commits.length };
  } catch (e) {
    return { ok: false, findings: [], commits: 0, error: (e as Error).message.split("\n")[0] };
  } finally {
    t?.dispose();
  }
}

/**
 * Scan what the index of `repo` would add on top of `head`: the index is written as a tree into a throwaway
 * store and scanned as one commit. The real store gains nothing.
 */
export function scanIndex(repo: string, head: string, s: Scanners = DEFAULT_SCANNERS, indexFile?: string): ScanResult {
  let t: ReturnType<typeof throwaway> | null = null;
  try {
    t = throwaway(objectsDir(repo), "hub-scanidx-");
    const tree = must(["write-tree"], { cwd: repo, env: { ...(indexFile ? { GIT_INDEX_FILE: indexFile } : {}), GIT_OBJECT_DIRECTORY: join(t.gitDir, "objects"), GIT_ALTERNATE_OBJECT_DIRECTORIES: objectsDir(repo) } }, "write-tree").trim();
    const c = commitTree(tree, [head], "staged", { ...t.o, who: WHO, authorDate: EPOCH, committerDate: EPOCH });
    must(["update-ref", "refs/heads/staged", c], t.o, "update-ref");
    const r = scanRange(t.gitDir, head, c, s);
    return { ...r, findings: r.findings.map((f) => ({ ...f, commit: f.commit === c ? "index" : f.commit })) };
  } catch (e) {
    return { ok: false, findings: [], commits: 0, error: (e as Error).message.split("\n")[0] };
  } finally { t?.dispose(); }
}

const dedupe = (f: Finding[]) => { const seen = new Set<string>(); return f.filter((x) => { const k = `${x.scanner}\0${x.rule}\0${x.file}\0${x.commit}`; return seen.has(k) ? false : (seen.add(k), true); }); };

/** Versions of the installed scanners, for the pinned-version check (ISC-237). */
export function scannerVersions(s: Scanners = DEFAULT_SCANNERS): { gitleaks: string | null; trufflehog: string | null } {
  const v = (bin: string, args: string[]) => {
    const r = spawnSync(bin, args, { encoding: "utf8", timeout: 30_000 });
    if (r.status !== 0) return null;
    const m = /(\d+\.\d+\.\d+)/.exec(`${r.stdout}${r.stderr}`);
    return m ? m[1] : null;
  };
  return { gitleaks: v(s.gitleaks, ["version"]), trufflehog: v(s.trufflehog, ["--version"]) };
}

if (import.meta.main) {
  // bun memory/scan.ts <repo> <base|-> <tip>   prints {ok, findings:[{scanner,rule,file,commit}], error} only
  const [repo, base, tip] = process.argv.slice(2);
  if (!repo || !base || !tip || !existsSync(repo)) { console.error("usage: bun memory/scan.ts <repo> <base|-> <tip>"); process.exit(2); }
  const r = scanRange(repo, base === "-" ? null : base, tip);
  console.log(JSON.stringify(r, null, 2));
  process.exit(!r.ok ? 2 : r.findings.length ? 1 : 0);
}
