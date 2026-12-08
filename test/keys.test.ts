/**
 * Keys on the hub (memory milestone 2, Stage B): each job gets only the names it declares, the probe never
 * prints a value, and the settings every run starts with refuse reads of the key file, the door state, the SSH
 * folder and the Claude login of either account. Nothing here contacts a host; the live halves are
 * `bun test/live.ts ISC-239` and `bun memory/keyprobe.ts` on the hub.
 */
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { check, isJob, JOB_KEYS, jobEnv, keysFor, listedNames, PARKED, runJob } from "../memory/jobkeys";
import { runFacts, safeLine } from "../memory/keyprobe";
import { hubLayout, hubSettings, joinSettings, runLayout } from "../door/settings";

const newDir = () => mkdtempSync(join(tmpdir(), "hub-keys-"));
/** A stand-in key file holding every listed name with a fake value, plus one name no job declares. */
function keyFile(extra: string[] = []): string {
  const f = join(newDir(), "keys.env");
  const names = listedNames()!;
  writeFileSync(f, [...names.map((n) => `${n}=fake-${n.toLowerCase()}`), "UNDECLARED_KEY=fake-undeclared", ...extra, ""].join("\n"));
  chmodSync(f, 0o600);
  return f;
}

describe("job keys (ISC-239)", () => {
  test("every name a job declares is in hub-keys.txt; parked names are listed but no job declares them", () => {
    const listed = listedNames()!;
    for (const names of Object.values(JOB_KEYS)) for (const n of names) expect(listed).toContain(n);
    const declared = new Set(Object.values(JOB_KEYS).flat());
    for (const n of Object.keys(PARKED)) { expect(listed).toContain(n); expect(declared.has(n as never)).toBe(false); }
  });

  test("a job reads only its own names from the key file, and missing names are named", () => {
    const f = keyFile();
    const g = keysFor("probe-garmin", f);
    expect(Object.keys(g.keys)).toEqual(["GARMIN_PERSONAL_API_KEY"]);
    expect(g.missing).toEqual([]);
    expect(Object.keys(keysFor("door", f).keys).sort()).toEqual(["ELEVENLABS_API_KEY", "ELEVENLABS_VOICE_ID"]);
    const empty = keysFor("probe-telegram", join(newDir(), "absent.env"));
    expect(empty).toEqual({ keys: {}, missing: ["TELEGRAM_BOT_TOKEN", "TELEGRAM_ALLOWED_USERS"] });
  });

  test("a job's environment drops every key a parent carried and adds only its own names", () => {
    const f = keyFile();
    const parent = { PATH: "/usr/bin:/bin", HOME: "/home/hub", TWITTER_CLIENT_SECRET: "inherited", ELEVENLABS_API_KEY: "inherited", UNDECLARED_KEY: "inherited", LANG: "C" };
    const env = jobEnv("probe-garmin", parent, f);
    expect(env.GARMIN_PERSONAL_API_KEY).toBe("fake-garmin_personal_api_key");
    for (const n of ["TWITTER_CLIENT_SECRET", "ELEVENLABS_API_KEY", "UNDECLARED_KEY"]) expect(env[n]).toBeUndefined();
    expect(env.PATH).toBe("/usr/bin:/bin");
    expect(env.LANG).toBe("C");
  });

  test("a started job sees its names in its environment and nowhere in its command line", () => {
    const f = keyFile();
    const r = runJob("probe-telegram", "/bin/sh", ["-c", "env | cut -d= -f1 | sort; echo ARGS:$0:$*"], { encoding: "utf8", env: { PATH: "/usr/bin:/bin", X_BEARER_TOKEN: "inherited" } }, f);
    const names = (r.stdout as string).split("\n");
    expect(names).toContain("TELEGRAM_BOT_TOKEN");
    expect(names).toContain("TELEGRAM_ALLOWED_USERS");
    expect(names).not.toContain("X_BEARER_TOKEN");
    expect(names).not.toContain("GARMIN_PERSONAL_API_KEY");
    expect((r.stdout as string)).not.toContain("fake-");
  });

  test("check reports names, mode and owner only, and fails on a loose mode", () => {
    const f = keyFile();
    const ok = check(f);
    expect(ok.ok).toBe(true);
    expect(ok.lines.join("\n")).not.toContain("fake-");
    chmodSync(f, 0o644);
    const loose = check(f);
    expect(loose.ok).toBe(false);
    expect(loose.lines.join("\n")).toContain("FAIL mode is not 600");
    expect(check(join(newDir(), "absent.env")).ok).toBe(false);
  });

  test("the command line knows the jobs and prints names only", () => {
    expect(isJob("door")).toBe(true);
    expect(isJob("toString")).toBe(false);
    const r = spawnSync("bun", [join(import.meta.dir, "..", "memory", "jobkeys.ts"), "names", "probe-x-app"], { encoding: "utf8" });
    expect(r.status).toBe(0);
    expect(r.stdout.trim().split("\n")).toEqual(["TWITTER_API_KEY", "TWITTER_API_KEY_SECRET", "X_BEARER_TOKEN"]);
    expect(spawnSync("bun", [join(import.meta.dir, "..", "memory", "jobkeys.ts"), "names", "nope"], { encoding: "utf8" }).status).toBe(1);
  });
});

describe("leak check (Stage B verification)", () => {
  const git = (cwd: string, ...a: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "core.hooksPath=/dev/null", ...a], { cwd, encoding: "utf8" });
  const leak = (...a: string[]) => spawnSync("bun", [join(import.meta.dir, "..", "memory", "leakcheck.ts"), ...a], { encoding: "utf8" });

  test("values: a planted value is found in the working tree, the index and history; a clean repo has none; no value is printed", () => {
    const dir = newDir(), keys = join(dir, "keys.env");
    const fake = "fakevalue-" + Math.random().toString(36).slice(2, 14), encoded = "fake%3Dvalue%3D" + Math.random().toString(36).slice(2, 10);
    writeFileSync(keys, `ONE_KEY=${fake}\nTWO_KEY="${encoded}"\nSHORT_ID=12345\n`);
    const clean = join(dir, "clean"), dirty = join(dir, "dirty");
    for (const r of [clean, dirty]) { git(dir, "init", "-q", "-b", "main", r); writeFileSync(join(r, "a.txt"), "nothing here\n12345\n"); git(r, "add", "."); git(r, "commit", "-qm", "a"); }
    writeFileSync(join(dirty, "old.txt"), `x=${fake}\n`); git(dirty, "add", "."); git(dirty, "commit", "-qm", "b");
    git(dirty, "rm", "-q", "old.txt"); git(dirty, "commit", "-qm", "c"); // gone from the tree, still in history
    writeFileSync(join(dirty, "now.txt"), `y=${decodeURIComponent(encoded)}\n`); git(dirty, "add", "now.txt");
    const c = leak("values", keys, clean);
    expect(c.status).toBe(0);
    expect(JSON.parse(c.stdout.trim()).short_names_skipped).toEqual(["SHORT_ID"]);
    const d = leak("values", keys, dirty);
    expect(d.status).toBe(1);
    const row = JSON.parse(d.stdout.trim());
    expect(row.working_tree_files).toEqual(["now.txt"]);
    expect(row.index_files).toEqual(["now.txt"]);
    expect(row.history_hit_count).toBe(1);
    for (const s of [fake, encoded, decodeURIComponent(encoded)]) { expect(d.stdout).not.toContain(s); expect(c.stdout).not.toContain(s); }
  });
});

describe("key probe output (ISC-247 spirit: no value reaches a log)", () => {
  test("a line that would carry a loaded value is withheld", () => {
    const out = safeLine({ integration: "x", ok: true, note: "token abcd1234efgh" }, ["abcd1234efgh"]);
    expect(out).not.toContain("abcd1234efgh");
    expect(out).toContain("withheld");
    expect(safeLine({ integration: "x", ok: true, http: 200 }, ["abcd1234efgh"])).toBe('{"integration":"x","ok":true,"http":200}');
  });

  test("a connector run is read for tool names, error flags and the final line, never tool content", () => {
    const stream = [
      JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "mcp__claude_ai_Gmail__list_labels", input: {} }] } }),
      JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", is_error: false, content: "Label: SECRET-LABEL-NAME" }] } }),
      "not json",
      JSON.stringify({ type: "result", result: "GMAIL_OK 12", is_error: false }),
    ].join("\n");
    const f = runFacts(stream);
    expect(f).toEqual({ tools: ["mcp__claude_ai_Gmail__list_labels"], toolErrors: 0, result: "GMAIL_OK 12", isError: false });
    expect(JSON.stringify(f)).not.toContain("SECRET-LABEL-NAME");
  });
});

describe("a run cannot read the keys, the door state, the SSH folder or a Claude login (ISC-239, ISC-111)", () => {
  const joined = joinSettings(hubSettings({}, hubLayout("/home/hub")), hubSettings({}, runLayout("/home/sentinel")));
  const deny = joined.permissions.deny;
  /** The intent of a Read rule as a plain glob (`**` any path, `*` one segment); not Claude Code's matcher, which the live check exercises. */
  const readDenied = (path: string) => deny.some((r) => {
    const m = r.match(/^Read\(\/\/(.*)\)$/);
    if (!m) return false;
    const re = new RegExp(`^/${m[1]!.split("**").map((p) => p.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join("[^/]*")).join(".*")}$`);
    return re.test(path);
  });

  test("the key file, both doors' state, the run account's state copy, both SSH folders and both Claude logins are unreadable", () => {
    for (const p of [
      "/home/hub/hub-state/keys.env", "/home/hub/hub-state/thread.jsonl", "/home/hub/hub-state/passkeys.json",
      "/home/hub/hub-state-test/keys.env", "/srv/hub-run/settings.json", "/srv/hub-run-test/prompt.md",
      "/home/hub/.ssh/id_lifeos_memory_rw", "/home/sentinel/.ssh/config",
      "/home/hub/.claude/.credentials.json", "/home/sentinel/.claude/.credentials.json",
    ]) expect([p, readDenied(p)]).toEqual([p, true]);
    // Both spellings of the home folder rule are present for the door owner's key file.
    expect(deny).toContain("Read(//home/hub/hub-state/**)");
    expect(deny).toContain("Read(~/hub-state/**)");
  });

  test("the memory copy stays readable: the rules refuse what is secret, not what a run is for", () => {
    for (const p of ["/srv/hub-memory/lifeos-memory/TELOS/TELOS.md", "/home/sentinel/work/notes.md"]) expect([p, readDenied(p)]).toEqual([p, false]);
  });
});
