/**
 * The leak checker fails closed: when a scanner cannot run, the answer is 2 ("could not run"), never 0 ("clean").
 * The external commands (sudo, journalctl, git, gitleaks, trufflehog) are replaced by shims on PATH, so no test
 * needs real sudo, a hub or a real secret; every value here is made up. Nothing contacts a host.
 * LEAKCHECK_SCRIPT points the suite at another copy of leakcheck.ts (used to show each test fails on the old code).
 */
import { beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCRIPT = process.env.LEAKCHECK_SCRIPT ?? join(import.meta.dir, "..", "memory", "leakcheck.ts");
const newDir = () => mkdtempSync(join(tmpdir(), "hub-leak-"));
const REAL_GIT = spawnSync("bash", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
const git = (cwd: string, ...a: string[]) => spawnSync(REAL_GIT, ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.hooksPath=/dev/null", ...a], { cwd, encoding: "utf8" });

/** Fake commands. Each reads its behaviour from FAKE_* variables; anything unexpected exits 99 so a test notices. */
const SHIMS: Record<string, string> = {
  // sudo -n <cmd>: answers for the commands `names` runs, with the real cat so value shapes can be judged.
  sudo: `#!/bin/bash
[ "$1" = "-n" ] && shift
cmd="$1"; shift
case "$cmd" in
  true) exit "\${FAKE_SUDO_STATUS:-0}";;
  grep)
    if [ "$1" = "-cE" ]; then
      [ -n "$FAKE_HIST_STATUS" ] && exit "$FAKE_HIST_STATUS"
      echo "\${FAKE_HIST_COUNT:-0}"; [ "\${FAKE_HIST_COUNT:-0}" = 0 ] && exit 1; exit 0
    fi
    for a in "$@"; do case "$a" in AGE-SECRET*) printf '%s' "\${FAKE_AGE_OUT:-}"; exit "\${FAKE_AGE_STATUS:-1}";; esac; done
    [ -n "$FAKE_RGREP_SIGNAL" ] && kill -KILL $$
    printf '%s' "\${FAKE_RGREP_OUT:-}"; exit "\${FAKE_RGREP_STATUS:-1}";;
  find)
    if [ "$2" = "-xdev" ]; then printf '%s' "\${FAKE_ENVFILES:-}"; exit "\${FAKE_FIND_STATUS:-0}"; fi
    printf "\${FAKE_HISTFILES:-}"; exit 0;;
  cat) [ -n "$FAKE_CAT_STATUS" ] && exit "$FAKE_CAT_STATUS"; exec /bin/cat "$@";;
  journalctl) printf '%s' "\${FAKE_SYSJOURNAL:-}"; exit "\${FAKE_SYSJOURNAL_STATUS:-0}";;
  sh) exit 0;;
  *) echo "fake sudo: unexpected $cmd" >&2; exit 99;;
esac
`,
  journalctl: `#!/bin/bash
printf '%s' "\${FAKE_USERJOURNAL:-}"; exit "\${FAKE_USERJOURNAL_STATUS:-0}"
`,
  // git: the real git unless a FAKE_* switch breaks rev-list, a history batch (an argument that is a commit id) or adds a ghost to ls-files.
  git: `#!/bin/bash
isgrep=0; hasrev=0; islist=0
for a in "$@"; do
  [ "$a" = rev-list ] && [ -n "$FAKE_REVLIST_FAIL" ] && { echo "fatal: fake rev-list failure" >&2; exit 128; }
  [ "$a" = grep ] && isgrep=1
  [ "$a" = ls-files ] && islist=1
  [[ "$a" =~ ^[0-9a-f]{40}$ ]] && hasrev=1
done
if [ -n "$FAKE_HISTGREP_FAIL" ] && [ $isgrep = 1 ] && [ $hasrev = 1 ]; then cat >/dev/null; exit 128; fi
if [ -n "$FAKE_LSFILES_EXTRA" ] && [ $islist = 1 ]; then "$REAL_GIT" "$@"; s=$?; printf "$FAKE_LSFILES_EXTRA"; exit $s; fi
exec "$REAL_GIT" "$@"
`,
  // gitleaks: an empty report where asked, and the repository argument logged.
  gitleaks: `#!/bin/bash
prev=""; for a in "$@"; do [ "$prev" = "--report-path" ] && printf '[]' > "$a"; prev="$a"; last="$a"; done
echo "gitleaks $last" >> "$FAKE_LOG"; exit "\${FAKE_GITLEAKS_STATUS:-0}"
`,
  // trufflehog: every file it is handed, logged one per line.
  trufflehog: `#!/bin/bash
shift; for a in "$@"; do case "$a" in --*) ;; *) echo "trufflehog $a" >> "$FAKE_LOG";; esac; done; exit 0
`,
};

let shimDir = "";
beforeAll(() => {
  shimDir = join(newDir(), "bin");
  mkdirSync(shimDir);
  for (const [name, body] of Object.entries(SHIMS)) { writeFileSync(join(shimDir, name), body); chmodSync(join(shimDir, name), 0o755); }
});

/** Runs leakcheck.ts with the shims first on PATH and the given FAKE_* behaviour. */
function leak(fake: Record<string, string>, ...args: string[]) {
  const env = { ...process.env, PATH: `${shimDir}:${process.env.PATH}`, REAL_GIT, ...fake };
  return spawnSync("bun", [SCRIPT, ...args], { encoding: "utf8", env, timeout: 120_000 });
}

describe("names fails closed (finding 1)", () => {
  const fakeValue = "fake-" + Math.random().toString(36).slice(2, 14) + "X9";
  let keys = "";
  beforeAll(() => {
    keys = join(newDir(), "keys.env");
    writeFileSync(keys, `ONE_KEY=${fakeValue}\nTWO_KEY=another-fake-Value-7\n`);
  });

  test("a clean hub reads clean (0), and the key file itself is not a hit", () => {
    const r = leak({ FAKE_RGREP_OUT: `${keys}\n`, FAKE_RGREP_STATUS: "0" }, "names", keys);
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout.trim()).files_with_a_name_value_line_outside_the_key_file).toEqual([]);
  });

  test("a real NAME=value line elsewhere is found (1) and the value is never printed", () => {
    const other = join(newDir(), "app.conf");
    writeFileSync(other, `ONE_KEY=${fakeValue}\n`);
    const r = leak({ FAKE_RGREP_OUT: `${keys}\n${other}\n`, FAKE_RGREP_STATUS: "0" }, "names", keys);
    expect(r.status).toBe(1);
    expect(JSON.parse(r.stdout.trim()).files_with_a_name_value_line_outside_the_key_file).toEqual([other]);
    expect(r.stdout + r.stderr).not.toContain(fakeValue);
  });

  test("sudo refused: 2, not clean", () => {
    expect(leak({ FAKE_SUDO_STATUS: "1" }, "names", keys).status).toBe(2);
  });

  test("the filesystem grep errors (exit 2) with no output: 2, not clean", () => {
    expect(leak({ FAKE_RGREP_STATUS: "2" }, "names", keys).status).toBe(2);
  });

  test("the filesystem grep is killed by a signal: 2, not clean", () => {
    expect(leak({ FAKE_RGREP_SIGNAL: "1" }, "names", keys).status).toBe(2);
  });

  test("the age-identity grep errors: 2, not clean", () => {
    expect(leak({ FAKE_AGE_STATUS: "2" }, "names", keys).status).toBe(2);
  });

  test("the .env file walk fails: 2, not clean", () => {
    expect(leak({ FAKE_FIND_STATUS: "1" }, "names", keys).status).toBe(2);
  });

  test("a candidate file cannot be read back: 2, not a placeholder or clean", () => {
    const other = join(newDir(), "app.conf");
    writeFileSync(other, "ONE_KEY=placeholder\n");
    expect(leak({ FAKE_RGREP_OUT: `${other}\n`, FAKE_RGREP_STATUS: "0", FAKE_CAT_STATUS: "1" }, "names", keys).status).toBe(2);
  });

  test("a history file cannot be searched: 2, not clean", () => {
    expect(leak({ FAKE_HISTFILES: "/home/hub/.bash_history\\0", FAKE_HIST_STATUS: "2" }, "names", keys).status).toBe(2);
  });

  test("the system journal cannot be read: 2, not clean", () => {
    expect(leak({ FAKE_SYSJOURNAL_STATUS: "1" }, "names", keys).status).toBe(2);
  });

  test("the user journal cannot be read: 2, not clean", () => {
    expect(leak({ FAKE_USERJOURNAL_STATUS: "1" }, "names", keys).status).toBe(2);
  });

  test("journal lines that carry a name are counted (1)", () => {
    const r = leak({ FAKE_SYSJOURNAL: "started\nONE_KEY=abc123\n" }, "names", keys);
    expect(r.status).toBe(1);
    expect(JSON.parse(r.stdout.trim()).journal_system_lines).toBe(1);
  });

  test("a missing key file: 2, not 1", () => {
    expect(leak({}, "names", join(newDir(), "absent.env")).status).toBe(2);
  });
});

/** A repo whose only value-bearing file is top.txt at the root, and a clean subdirectory. */
function repoWithValue(value: string): { repo: string; keys: string } {
  const dir = newDir(), repo = join(dir, "repo"), keys = join(dir, "keys.env");
  writeFileSync(keys, `ONE_KEY=${value}\n`);
  git(dir, "init", "-q", "-b", "main", repo);
  mkdirSync(join(repo, "sub"));
  writeFileSync(join(repo, "sub", "x.txt"), "nothing here\n");
  writeFileSync(join(repo, "top.txt"), "nothing yet\n");
  git(repo, "add", "."); git(repo, "commit", "-qm", "a");
  writeFileSync(join(repo, "top.txt"), `v=${value}\n`);
  git(repo, "add", "."); git(repo, "commit", "-qm", "b");
  return { repo, keys };
}

/** A key file whose one value appears in no repository, so a scan that runs reads clean. */
function absentKeys(): string {
  const f = join(newDir(), "keys.env");
  writeFileSync(f, `ONE_KEY=fake-absent-${Math.random().toString(36).slice(2, 12)}\n`);
  return f;
}

describe("values fails closed (finding 2)", () => {
  test("a clean repo reads clean (0) through the git shim", () => {
    const { repo } = repoWithValue("fake-clean-" + Math.random().toString(36).slice(2, 12));
    expect(leak({}, "values", absentKeys(), repo).status).toBe(0);
  });

  test("rev-list fails: 2, not clean", () => {
    const { repo } = repoWithValue("fake-rl-" + Math.random().toString(36).slice(2, 12));
    expect(leak({ FAKE_REVLIST_FAIL: "1" }, "values", absentKeys(), repo).status).toBe(2);
  });

  test("a history batch fails: 2, not clean", () => {
    const { repo } = repoWithValue("fake-hb-" + Math.random().toString(36).slice(2, 12));
    const r = leak({ FAKE_HISTGREP_FAIL: "1" }, "values", absentKeys(), repo);
    expect(r.status).toBe(2);
    expect(JSON.parse(r.stdout.trim()).grep_error).toBe(true);
  });
});

describe("scan scope is the repository top level (finding 3)", () => {
  test("values on a subdirectory searches the whole repository and reports root-relative paths", () => {
    const value = "fake-sub-" + Math.random().toString(36).slice(2, 12);
    const { repo, keys } = repoWithValue(value);
    const r = leak({}, "values", keys, join(repo, "sub"));
    expect(r.status).toBe(1);
    const row = JSON.parse(r.stdout.trim());
    expect(realpathSync(row.root)).toBe(realpathSync(repo));
    expect(row.working_tree_files).toEqual(["top.txt"]);
    expect(row.index_files).toEqual(["top.txt"]);
    expect(row.history_hit_count).toBe(1);
    expect(r.stdout).not.toContain(value);
  });

  test("worktree on a subdirectory scans every uncommitted file of the repository, joined against the top level", () => {
    const dir = newDir(), repo = join(dir, "repo"), log = join(dir, "scan.log");
    git(dir, "init", "-q", "-b", "main", repo);
    mkdirSync(join(repo, "sub"));
    writeFileSync(join(repo, "sub", "y.txt"), "one\n");
    git(repo, "add", "."); git(repo, "commit", "-qm", "a");
    writeFileSync(join(repo, "sub", "y.txt"), "two\n");      // modified, tracked, in the subdirectory
    writeFileSync(join(repo, "top.txt"), "untracked\n");     // untracked, at the top level
    const r = leak({ FAKE_LOG: log }, "worktree", join(repo, "sub"));
    expect(r.status).toBe(0);
    const root = realpathSync(repo);
    const logged = readFileSync(log, "utf8").split("\n").filter(Boolean);
    expect(logged.filter((l) => l.startsWith("gitleaks ")).map((l) => realpathSync(l.slice(9)))).toEqual([root, root]);
    expect(logged.filter((l) => l.startsWith("trufflehog ")).map((l) => realpathSync(l.slice(11))).sort()).toEqual([join(root, "sub", "y.txt"), join(root, "top.txt")]);
  });

  test("worktree: a file git lists that is not on disk is a scan failure (2)", () => {
    const dir = newDir(), repo = join(dir, "repo"), log = join(dir, "scan.log");
    git(dir, "init", "-q", "-b", "main", repo);
    writeFileSync(join(repo, "a.txt"), "one\n");
    git(repo, "add", "."); git(repo, "commit", "-qm", "a");
    writeFileSync(join(repo, "b.txt"), "untracked\n");
    const r = leak({ FAKE_LOG: log, FAKE_LSFILES_EXTRA: "ghost.txt\\0" }, "worktree", repo);
    expect(r.status).toBe(2);
    expect(JSON.parse(r.stdout.trim()).scan_failures.join(" ")).toContain("ghost.txt");
  });

  test("worktree on a path outside any repository: 2", () => {
    expect(leak({ FAKE_LOG: join(newDir(), "scan.log") }, "worktree", newDir()).status).toBe(2);
  });
});
