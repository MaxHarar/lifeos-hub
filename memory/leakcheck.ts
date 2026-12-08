#!/usr/bin/env bun
/**
 * leakcheck.ts: did a key value land anywhere it must not? File names and counts only, never a value or a line.
 *
 *   bun memory/leakcheck.ts values <key-file> <repo>...   search each git repo for the values of the key file's names:
 *                                                          tracked files in the working tree, the index, and every
 *                                                          commit reachable from any ref. Values go to git on stdin.
 *   bun memory/leakcheck.ts names [<key-file>]            on the hub (ISC-7): files outside the key file with a
 *                                                          non-empty NAME= line for a key name, files named .env,
 *                                                          .env.* (not .example/.sample/.template) or *.env.age, age
 *                                                          identities, and NAME= lines in shell histories and journals
 *   bun memory/leakcheck.ts worktree <repo>...            gitleaks and trufflehog over what each repo has not committed
 *
 * The key names come from the key file itself (only names before "="); in `values` mode the values are read into
 * this process and handed to `git grep -F -f -` (stdin), so no value is ever an argument, a file or output.
 * Values shorter than 8 characters are not searched (an id such as a Telegram user number is not a secret and
 * would match unrelated text); they are counted and named in the output.
 *
 * The check fails closed. Every scanner run is checked for a spawn error, a signal, a timeout and an exit code
 * outside the tool's documented match and no-match codes; any of those is a scan that did not happen, and the
 * result is 2, never 0. A path given inside a repository is resolved to the repository's top level first, so the
 * scan covers the whole repository and every path is joined against that one base.
 * EXIT: 0 nothing found · 1 something found · 2 the check could not run (this wins over 1: a partial scan is not a result)
 */
import { spawn, spawnSync } from "node:child_process";
import { lstatSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

const MIN = 8;
/** One scanner run may take this long before it counts as failed (the hub-wide walks and full history are slow). */
const SCAN_TIMEOUT_MS = 900_000;
/** Short git and sudo calls. */
const QUICK_TIMEOUT_MS = 60_000;
/** An age identity: the prefix and 58 bech32 characters. The bare prefix also sits in redaction code and logs. */
export const AGE_IDENTITY = "AGE-SECRET-KEY-1[QPZRY9X8GF2TVDW0S3JN54KHCE6MUA7L]{58}";

/** NAME=value pairs of an env-style file. */
export function readPairs(path: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of readFileSync(path, "utf8").split("\n")) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/);
    if (!m) continue;
    let v = m[2]!.trim();
    if (v.length >= 2 && ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")))) v = v.slice(1, -1);
    else v = v.replace(/\s+#.*$/, "");
    if (v) out.set(m[1]!, v);
  }
  return out;
}

/** The strings to search for: each value, and its URL-decoded form when that differs. */
export function needles(pairs: Map<string, string>, only?: string[]): { needles: string[]; short: string[]; byName: Map<string, string[]> } {
  const set = new Set<string>(), short: string[] = [], byName = new Map<string, string[]>();
  for (const [n, v] of pairs) {
    if (only && !only.includes(n)) continue;
    if (v.length < MIN) { short.push(n); continue; }
    const mine = [v];
    try { const d = decodeURIComponent(v); if (d !== v && d.length >= MIN) mine.push(d); } catch { /* not encoded */ }
    for (const x of mine) set.add(x);
    byName.set(n, mine);
  }
  return { needles: [...set], short, byName };
}

/** The outcome of one command: ok only when it ran, exited on its own and returned one of the accepted codes. */
type Ran = { ok: true; status: number; stdout: string } | { ok: false; stdout: string; why: string };

/**
 * Runs a command without a shell. A spawn error (missing binary, buffer overflow), a timeout, a signal or an exit
 * code outside `accept` is a failure with a reason. The reason carries the first stderr line, which for the tools
 * used here is a path or an error message, never a matched line (the scanners print only names and counts).
 */
function run(cmd: string, args: string[], accept: number[], opts: { env?: NodeJS.ProcessEnv; timeout?: number; maxBuffer?: number } = {}): Ran {
  const r = spawnSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: opts.env, timeout: opts.timeout ?? SCAN_TIMEOUT_MS, maxBuffer: opts.maxBuffer ?? 1 << 26 });
  const stdout = r.stdout ?? "";
  const label = `${cmd} ${args.filter((a) => !a.startsWith("-")).slice(0, 2).join(" ")}`.trim();
  const err = (r.stderr ?? "").split("\n").find(Boolean)?.slice(0, 200);
  if (r.error) return { ok: false, stdout, why: `${label}: ${(r.error as NodeJS.ErrnoException).code ?? r.error.message}` };
  if (r.signal) return { ok: false, stdout, why: `${label}: killed by ${r.signal}` };
  if (r.status === null || !accept.includes(r.status)) return { ok: false, stdout, why: `${label}: exit ${r.status}${err ? ` (${err})` : ""}` };
  return { ok: true, status: r.status, stdout };
}

/** The repository's top level for a path inside it, or why there is none. */
function topLevel(path: string): { root: string } | { why: string } {
  const r = run("git", ["-C", path, "rev-parse", "--show-toplevel"], [0], { timeout: QUICK_TIMEOUT_MS });
  if (!r.ok) return { why: r.why };
  const root = r.stdout.trim();
  return root ? { root } : { why: "git rev-parse printed no top level" };
}

/** git grep's codes: 0 a match, 1 none. Anything else (128 an error, null a signal, spawn failure or timeout) is a failed scan. */
const GREP_OK = new Set([0, 1]);

/** git grep with the patterns on stdin; returns the matching paths (or rev:path) and the exit status, null when it did not exit on its own. */
function grep(root: string, args: string[], patterns: string): Promise<{ paths: string[]; status: number | null }> {
  return new Promise((res) => {
    let out = "", settled = false;
    const p = spawn("git", ["-C", root, "-c", "core.fsmonitor=false", "grep", "-l", "-I", "-F", "-f", "-", ...args], { stdio: ["pipe", "pipe", "ignore"] });
    const settle = (status: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      res({ paths: out.split("\n").filter(Boolean), status });
    };
    const timer = setTimeout(() => { p.kill("SIGKILL"); settle(null); }, SCAN_TIMEOUT_MS);
    p.on("error", () => settle(null));
    // git can exit before reading every pattern (a bad revision); its exit status, not the broken pipe, decides.
    p.stdin.on("error", () => { /* reported through the exit status */ });
    p.stdout.on("data", (d) => { out += d; });
    p.on("close", (status, signal) => settle(signal ? null : status));
    p.stdin.end(patterns + "\n");
  });
}

async function values(keyFile: string, repos: string[]): Promise<number> {
  const only = process.env.LEAKCHECK_NAMES?.split(",").filter(Boolean);
  const { needles: list, short, byName } = needles(readPairs(keyFile), only);
  if (!list.length) { console.log(JSON.stringify({ error: "no value to search for" })); return 2; }
  const patterns = list.join("\n");
  let found = 0;
  for (const repo of repos) {
    const top = topLevel(repo);
    if ("why" in top) { console.log(JSON.stringify({ repo, error: "not a git repo", detail: top.why })); found = 2; continue; }
    const { root } = top;
    const revList = run("git", ["-C", root, "rev-list", "--all"], [0], { maxBuffer: 1 << 28 });
    if (!revList.ok) { console.log(JSON.stringify({ repo, root, error: "could not list the commits", detail: revList.why })); found = 2; continue; }
    const revs = revList.stdout.split("\n").filter(Boolean);
    // Every git grep's status is kept; one failed run means part of the repository went unsearched.
    const statuses: Array<number | null> = [];
    const search = async (args: string[], p: string) => { const r = await grep(root, args, p); statuses.push(r.status); return r.paths; };
    /** Every commit, in batches so the argument list stays short; a hit is reported as commit:path. */
    const history = async (p: string) => { const hits: string[] = []; for (let i = 0; i < revs.length; i += 200) hits.push(...(await search(revs.slice(i, i + 200), p))); return hits; };
    const work = await search([], patterns);
    const index = await search(["--cached"], patterns);
    const hist = await history(patterns);
    const n = work.length + index.length + hist.length;
    // Which key name each hit belongs to, by name only, so an id that legitimately sits in config can be told apart
    // from a secret.
    const namesHit: Record<string, { working_tree: string[]; index: number; history: number }> = {};
    if (n) for (const [name, mine] of byName) {
      const p = mine.join("\n");
      const w = await search([], p), x = await search(["--cached"], p), h = (await history(p)).length;
      if (w.length || x.length || h) namesHit[name] = { working_tree: w.slice(0, 10), index: x.length, history: h };
    }
    const failedRuns = statuses.filter((s) => s === null || !GREP_OK.has(s)).length;
    if (n) found = Math.max(found, 1);
    if (failedRuns) found = 2;
    console.log(JSON.stringify({ repo, root, values_searched: list.length, short_names_skipped: short, commits_searched: revs.length, working_tree_files: work, index_files: index, history_hits: hist.slice(0, 20), history_hit_count: hist.length, grep_error: failedRuns > 0, grep_runs_failed: failedRuns, names_hit: namesHit }));
  }
  return found;
}

/** The hub-wide places `names` searches; a missing one is a failed scan, not an empty one. */
const ROOTS = ["/home", "/root", "/srv", "/opt", "/etc", "/var", "/tmp", "/usr/local"];

function names(keyFile: string, also: string[] = []): number {
  const keyNames = [...new Set([...readPairs(keyFile).keys(), ...also.filter((n) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(n))])];
  if (!keyNames.length) { console.log(JSON.stringify({ error: "no names in the key file" })); return 2; }
  // Without root the walk sees only what one user can read, which is not the hub; refuse rather than report clean.
  const sudo = run("sudo", ["-n", "true"], [0], { timeout: QUICK_TIMEOUT_MS });
  if (!sudo.ok) { console.log(JSON.stringify({ error: "sudo -n refused; the hub-wide scan cannot run", detail: sudo.why })); return 2; }

  const keyPath = resolve(keyFile);
  const alt = keyNames.join("|");
  const lineRe = `^[[:space:]]*(export[[:space:]]+)?(${alt})[[:space:]]*=[[:space:]]*['"]?[^'"[:space:]#]`;
  const anyRe = `(${alt})=[^[:space:]'"]`;
  const failures: string[] = [];
  /** The command's output when it ran cleanly; otherwise the reason is recorded and the output is not trusted. */
  const need = (r: Ran): string => { if (!r.ok) { failures.push(r.why); return ""; } return r.stdout; };
  const lines = (s: string) => s.split("\n").filter(Boolean);
  // grep -r: 0 a match, 1 none, 2 an error (an unreadable or vanished file, a missing root). No pipe hides that code.
  const treeGrep = (pattern: string) => lines(need(run("sudo", ["-n", "grep", "-rlIE", "--exclude-dir=.git", "-e", pattern, "--", ...ROOTS], [0, 1])));

  const fsCandidates = treeGrep(lineRe).filter((f) => f !== keyPath);
  // A documentation line such as NAME=your_key_here is not a value. Each hit is read in this process and its value
  // judged by shape only (never printed): a placeholder has no digit and no capital letter and is under 40 characters.
  const fsHits: string[] = [], placeholders: string[] = [];
  const lineMatch = new RegExp(`^\\s*(?:export\\s+)?(${alt})\\s*=\\s*['"]?([^'"\\s#]+)`);
  for (const f of fsCandidates) {
    const read = run("sudo", ["-n", "cat", "--", f], [0]);
    if (!read.ok) { failures.push(read.why); fsHits.push(f); continue; }
    const vals = read.stdout.split("\n").map((l) => l.match(lineMatch)).filter((m): m is RegExpMatchArray => !!m);
    const real = vals.filter((m) => !(/^[^0-9A-Z]{1,39}$/.test(m[2]!)));
    if (real.length || !vals.length) fsHits.push(f); else placeholders.push(`${f} (${[...new Set(vals.map((m) => m[1]))].join(",")})`);
  }

  // find exits 0 only when it walked everything; any unreadable or vanished entry is a non-zero exit.
  const envFiles = lines(need(run("sudo", ["-n", "find", "/", "-xdev",
    "-path", "/proc", "-prune", "-o", "-path", "/sys", "-prune", "-o", "-path", "/dev", "-prune", "-o", "-path", "/run", "-prune", "-o",
    "(", "-name", ".env", "-o", "-name", ".env.*", "-o", "-name", "*.env.age", "-o", "-name", ".env.age.meta.json", ")", "-print"], [0])))
    .filter((f) => !/\.env\.(example|sample|template)$/.test(f));
  const ageIds = treeGrep(AGE_IDENTITY);

  // Shell and Claude histories of every account. A history that is a symlink (often to /dev/null) holds nothing.
  const historyFiles = need(run("sudo", ["-n", "find", "/home", "/root", "-maxdepth", "3", "-type", "f",
    "(", "-path", "/home/*/.bash_history", "-o", "-path", "/home/*/.zsh_history", "-o", "-path", "/root/.bash_history", "-o", "-path", "/home/*/.claude/history.jsonl", ")", "-print0"], [0]))
    .split("\0").filter(Boolean);
  const histories: string[] = [];
  for (const f of historyFiles) {
    const c = run("sudo", ["-n", "grep", "-cE", "-e", anyRe, "--", f], [0, 1]);
    const count = c.ok ? c.stdout.trim() : "";
    if (!c.ok || !/^\d+$/.test(count)) { failures.push(c.ok ? `grep -c ${f}: no count` : c.why); continue; }
    histories.push(`${f} ${count}`);
  }

  /**
   * A journal's matching line count. The journal is too large to hold in this process, so it is piped to grep -c,
   * and both sides of the pipe are checked: journalctl must exit 0, grep -c 0 (lines) or 1 (none).
   */
  const journal = (reader: string): number => {
    const r = run("bash", ["-c", `${reader} --no-pager -o cat | grep -cE -e "$ANY_RE"; echo "pipestatus \${PIPESTATUS[0]} \${PIPESTATUS[1]}"`], [0], { env: { ...process.env, ANY_RE: anyRe } });
    if (!r.ok) { failures.push(r.why); return 0; }
    const [count, tail] = lines(r.stdout);
    const m = tail?.match(/^pipestatus (\d+) (\d+)$/);
    if (!m || m[1] !== "0" || !["0", "1"].includes(m[2]!) || !/^\d+$/.test(count ?? "")) { failures.push(`${reader}: ${tail ?? "no status"}`); return 0; }
    return Number(count);
  };
  const journalUser = journal("journalctl --user");
  const journalSystem = journal("sudo -n journalctl");

  const histHits = histories.filter((h) => !h.endsWith(" 0"));
  const found = fsHits.length + envFiles.length + ageIds.length + histHits.length + journalUser + journalSystem;
  console.log(JSON.stringify({ names_checked: keyNames.length, files_with_a_name_value_line_outside_the_key_file: fsHits, placeholder_lines_only: placeholders, env_files: envFiles, age_identities: ageIds, shell_histories: histories, journal_user_lines: journalUser, journal_system_lines: journalSystem, scan_failures: failures }));
  return failures.length ? 2 : found ? 1 : 0;
}

/** True when something sits at the path (a symlink counts, whatever it points at). */
function present(path: string): boolean {
  try { lstatSync(path); return true; } catch { return false; }
}

/**
 * Both scanners over what a repo has not committed: gitleaks over the staged and the unstaged diff, trufflehog over
 * every changed or untracked (not ignored) file. Only scanner, rule and file are kept; gitleaks writes a redacted
 * report into a temp folder that is read and deleted, trufflehog's JSON is read from a pipe.
 */
function worktree(repo: string): number {
  const top = topLevel(repo);
  if ("why" in top) { console.log(JSON.stringify({ repo, error: "not a git repo", detail: top.why, scanner_failed: true })); return 2; }
  const { root } = top;
  const failures: string[] = [];
  const findings: string[] = [];
  const tmp = mkdtempSync(join(tmpdir(), "leakcheck-"));
  let scanned = 0;
  try {
    for (const mode of [["--staged"], []]) {
      const report = join(tmp, `gl${mode.length}.json`);
      const r = run("gitleaks", ["git", "--pre-commit", ...mode, "--redact=100", "--no-banner", "--exit-code", "0", "--report-format", "json", "--report-path", report, root], [0]);
      if (!r.ok) { failures.push(r.why); continue; }
      try { for (const f of JSON.parse(readFileSync(report, "utf8")) as Array<{ RuleID: string; File: string }>) findings.push(`gitleaks ${f.RuleID} ${f.File}${mode.length ? " (staged)" : ""}`); } catch { failures.push(`gitleaks${mode.length ? " --staged" : ""}: report unreadable`); }
    }
    // Paths from all three listings are relative to the top level, the only base they are joined against.
    const listings = [
      ["diff", "--name-only", "-z", "--diff-filter=ACMRT"],
      ["diff", "--cached", "--name-only", "-z", "--diff-filter=ACMRT"],
      ["ls-files", "-o", "--exclude-standard", "-z"],
    ].map((a) => run("git", ["-C", root, "-c", "core.fsmonitor=false", ...a], [0]));
    const rel = [...new Set(listings.flatMap((l) => (l.ok ? l.stdout.split("\0") : [])).filter(Boolean))];
    for (const l of listings) if (!l.ok) failures.push(l.why);
    const missing = rel.filter((f) => !present(join(root, f)));
    if (missing.length) failures.push(`listed by git but not on disk: ${missing.slice(0, 10).join(", ")}${missing.length > 10 ? ` and ${missing.length - 10} more` : ""}`);
    const files = rel.filter((f) => !missing.includes(f)).map((f) => join(root, f));
    scanned = files.length;
    for (let i = 0; i < files.length; i += 500) {
      const t = run("trufflehog", ["filesystem", ...files.slice(i, i + 500), "--json", "--no-verification", "--no-update"], [0], { maxBuffer: 1 << 28 });
      if (!t.ok) failures.push(t.why);
      for (const l of t.stdout.split("\n")) {
        try { const j = JSON.parse(l) as { DetectorName?: string; SourceMetadata?: { Data?: { Filesystem?: { file?: string } } } }; if (j.DetectorName) findings.push(`trufflehog ${j.DetectorName} ${(j.SourceMetadata?.Data?.Filesystem?.file ?? "?").replace(root + "/", "")}`); } catch { /* not a finding line */ }
      }
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  console.log(JSON.stringify({ repo, root, uncommitted_files_scanned: scanned, findings: [...new Set(findings)], scanner_failed: failures.length > 0, scan_failures: failures }));
  return failures.length ? 2 : findings.length ? 1 : 0;
}

async function main(argv: string[]): Promise<number> {
  const [mode, ...rest] = argv;
  if (mode === "worktree" && rest.length) { let worst = 0; for (const r of rest) worst = Math.max(worst, worktree(r)); return worst; }
  if (mode === "values" && rest.length >= 2) return values(rest[0]!, rest.slice(1));
  if (mode === "names") {
    // names [<key-file>] [--also NAME,NAME]: --also adds names (the Mac's .env names that are not on the hub).
    const i = rest.indexOf("--also");
    const also = i >= 0 ? (rest[i + 1] ?? "").split(",").filter(Boolean) : [];
    const file = rest.find((a, j) => !a.startsWith("--") && (i < 0 || j !== i + 1));
    return names(file ?? join(homedir(), "hub-state", "keys.env"), also);
  }
  console.error("usage: leakcheck.ts values <key-file> <repo>... | names [<key-file>] [--also NAME,...] | worktree <repo>...");
  return 2;
}

if (import.meta.main) {
  // An unreadable key file or any other throw is a check that did not run (2), never "found" (an uncaught throw exits 1).
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e: unknown) => { console.log(JSON.stringify({ error: "the check could not run", detail: e instanceof Error ? e.message.split("\n")[0] : String(e) })); process.exit(2); },
  );
}
