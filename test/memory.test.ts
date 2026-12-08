/**
 * memory.test.ts: the hub keeper and the shared memory code (HUB/memory/), in a three-repo rehearsal built in
 * temp folders: a bare "github", a "hub" record clone the keeper writes, and a "mac" clone that ships batches the
 * way the window will (a snapshot commit on top of the record, with trailers, force-pushed to mac-outbox).
 * The real gitleaks and trufflehog run. Secret-shaped fixtures are made at run time and never written to a
 * file outside the temp folders. Design: HUB/memory/DESIGN.md; criteria ISC-220 to ISC-253 in HUB/ISA.md.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { sshCommandFor, sshHostOf, formatMessage } from "../memory/git";
import { type KeeperConfig, githubPrivate, hubMirror, loadState, nightly, probe, recordPrivacy, STATUS_FILE, tick } from "../memory/keeper";
import { deletionHoldId, guardPathspecs, MASS_DELETE_MAX, namesEmployer, ownerOf } from "../memory/owners";
import { scanRange, trufflehogArgs } from "../memory/scan";
/** Round three's new exports, read through the namespace so this file still loads against older code. */
import * as keeperModule from "../memory/keeper";
import { HEADING, sessionsSection, withSection } from "../memory/prompt-extra";
import * as pushguard from "../memory/pushguard";
import { lagCheck, loadState as windowLoadState, OUTBOX, tick as windowTick, type VigilEvent, type WindowConfig, writeMode } from "../memory/window";

const T = 120_000;
const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

const sh = (cwd: string, args: string[], input?: string) => {
  const r = spawnSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8", input });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};
/** A secret-shaped value made now; it exists only in temp folders. */
const token = () => "ghp_" + randomBytes(30).toString("base64").replace(/[^A-Za-z0-9]/g, "").padEnd(36, "z").slice(0, 36);
/** Employer terms, spelled so this file does not itself add an employer-term line. */
const TERM = ["A", "C", "M", "E"].join("");
const SUIT = ["work", "app"].join("");

/** The guard's listing lines, as the real guard writes them (the parser reads this shape). */
const GUARD = `#!/bin/sh
git diff --cached --name-only -z --diff-filter=ACMRT -- \\
  ':(top,glob)**/.env' ':(top,glob)**/.env.*' \\
  ':(top,glob,exclude)**/.env.age' ':(top,glob,exclude)**/.env.age.meta.json' \\
  ':(top,glob,exclude)**/.env.example' ':(top,glob,exclude)**/.env.sample' ':(top,glob,exclude)**/.env.template' \\
  >"$list" ||
  fail "x"
`;

interface Rig {
  root: string; gh: string; hub: string; mac: string; state: string; guard: string;
  cfg: KeeperConfig; clock: { now: Date }; answer: { v: "private" | "public" | "unknown" }; online: { v: boolean | null };
  mirrors: string[];
  write: (path: string, text: string | null) => void;
  /** `fold`: the Mac's HEAD rides as the second parent (its local commits). `entries`: raw tree entries added to the batch (mode, id, path). */
  batch: (o: { seq: number; time: Date; trailers?: Array<[string, string]>; includeHub?: boolean; push?: boolean; fold?: boolean; entries?: Array<[string, string, string]> }) => string;
  main: () => string;
  show: (ref: string, path: string) => string | null;
}

function rig(files: Record<string, string> = {}): Rig {
  const root = mkdtempSync(join(tmpdir(), "hub-memtest-"));
  roots.push(root);
  const gh = join(root, "github.git"), hub = join(root, "hub"), mac = join(root, "mac"), state = join(root, "state"), guard = join(root, "pre-commit");
  writeFileSync(guard, GUARD);
  sh(root, ["init", "-q", "--bare", "-b", "main", gh]);
  sh(root, ["clone", "-q", gh, mac]);
  const seed: Record<string, string> = {
    "PRINCIPAL/PRINCIPAL_MEMORY.md": "# memory\n", "DIGITAL_ASSISTANT/DA_MEMORY.md": "# da\n", "PROJECTS.md": "# projects\n",
    "MEMORY/STATE/work.json": JSON.stringify({ sessions: {} }), "notes/a.md": "a\n", "MEMORY/HUB/probe.json": '{"nonce":"hub"}\n', ...files,
  };
  for (const [p, t] of Object.entries(seed)) { mkdirSync(dirname(join(mac, p)), { recursive: true }); writeFileSync(join(mac, p), t); }
  sh(mac, ["add", "-A"]);
  sh(mac, ["commit", "-qm", "seed"]);
  sh(mac, ["push", "-q", "origin", "HEAD:refs/heads/main"]);
  sh(root, ["clone", "-q", gh, hub]);
  sh(hub, ["config", "core.symlinks", "false"]);
  const clock = { now: new Date("2026-12-08T12:00:00Z") }, answer = { v: "private" as const as "private" | "public" | "unknown" }, online = { v: null as boolean | null };
  const mirrors: string[] = [];
  const cfg: KeeperConfig = {
    record: hub, stateDir: state, stateName: "keeper", shadow: false, guardFile: guard,
    scanners: { gitleaks: "gitleaks", trufflehog: "trufflehog" },
    privateCheck: async () => answer.v, macOnline: () => online.v,
    mirror: (head) => { mirrors.push(head); return { ok: true, detail: "" }; },
    now: () => clock.now,
  };
  const write = (path: string, text: string | null) => {
    const f = join(mac, path);
    if (text === null) { rmSync(f, { force: true }); return; }
    mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, text);
  };
  /** What the window does, reduced: snapshot the Mac tree over the record it last fetched, push to mac-outbox. */
  const batch: Rig["batch"] = ({ seq, time, trailers = [], includeHub = false, push = true, fold = false, entries = [] }) => {
    sh(mac, ["fetch", "-q", "origin"]);
    const rec = sh(mac, ["rev-parse", "origin/main"]);
    const idx = join(root, `idx-${seq}-${randomBytes(3).toString("hex")}`);
    const env = { ...process.env, GIT_INDEX_FILE: idx };
    const g = (args: string[], input?: string) => { const r = spawnSync("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd: mac, env, encoding: "utf8", input }); if (r.status !== 0) throw new Error(r.stderr); return r.stdout.trim(); };
    g(["read-tree", rec]);
    g(["add", "-A", "--", ".", ...(includeHub ? [] : [":(exclude)MEMORY/HUB"])]);
    for (const [mode, id, path] of entries) g(["update-index", "--add", "--cacheinfo", `${mode},${id},${path}`]);
    const tree = g(["write-tree"]);
    rmSync(idx, { force: true });
    const msg = formatMessage(`mac batch ${seq}`, [["Mac-Seq", String(seq)], ["Mac-Time", time.toISOString()], ["Mac-Host", "test-mac"], ...trailers]);
    const c = spawnSync("git", ["commit-tree", tree, "-p", rec, ...(fold ? ["-p", sh(mac, ["rev-parse", "HEAD"])] : [])], { cwd: mac, encoding: "utf8", input: msg, env: { ...process.env, GIT_AUTHOR_NAME: "w", GIT_AUTHOR_EMAIL: "w@w", GIT_COMMITTER_NAME: "w", GIT_COMMITTER_EMAIL: "w@w", GIT_COMMITTER_DATE: `${Math.floor(time.getTime() / 1000)} +0000` } }).stdout.trim();
    if (push) sh(mac, ["push", "-q", "-f", "origin", `${c}:refs/heads/mac-outbox`]);
    return c;
  };
  const main = () => sh(gh, ["rev-parse", "refs/heads/main"]);
  const show = (ref: string, path: string) => { const r = spawnSync("git", ["show", `${ref}:${path}`], { cwd: gh, encoding: "utf8" }); return r.status === 0 ? r.stdout : null; };
  return { root, gh, hub, mac, state, guard, cfg, clock, answer, online, mirrors, write, batch, main, show };
}
const status = (r: Rig) => JSON.parse(readFileSync(join(r.hub, STATUS_FILE), "utf8"));

describe("ownership (ISC-223)", () => {
  test("every tracked path of the real USER repo has exactly one owner, and a batch cannot change a hub-owned path", async () => {
    const user = join(import.meta.dir, "..", "..");
    const ls = spawnSync("git", ["ls-files", "-z"], { cwd: user, encoding: "utf8" });
    const paths = ls.status === 0 ? ls.stdout.split("\0").filter(Boolean) : ["PROJECTS.md", "MEMORY/HUB/probe.json"];
    let hub = 0, mac = 0;
    for (const p of paths) { const o = ownerOf(p); if (o === "hub") hub++; else if (o === "mac") mac++; }
    expect(hub + mac).toBe(paths.length);
    expect(ownerOf("MEMORY/HUB/keeper/status.json")).toBe("hub");
    expect(ownerOf("MEMORY/HUBS/x")).toBe("mac");

    const r = rig();
    r.write("MEMORY/HUB/probe.json", '{"nonce":"mac wrote this"}\n');
    r.write("notes/a.md", "a\nfrom the mac\n");
    r.batch({ seq: 1, time: new Date("2026-12-08T11:59:00Z"), includeHub: true });
    const res = await tick(r.cfg);
    expect(res.result).toBe("applied batch 1");
    expect(r.show("main", "MEMORY/HUB/probe.json")).toBe('{"nonce":"hub"}\n');
    expect(r.show("main", "notes/a.md")).toBe("a\nfrom the mac\n");
  }, T);
});

describe("offline drain and stale batches (ISC-226)", () => {
  test("three writes made while the keeper was away all arrive; an old batch is refused; a lower seq with a newer Mac time is taken", async () => {
    const r = rig();
    r.write("notes/one.md", "1\n"); const b1 = r.batch({ seq: 1, time: new Date("2026-12-08T10:00:00Z") });
    r.write("notes/two.md", "2\n"); r.batch({ seq: 2, time: new Date("2026-12-08T10:05:00Z") });
    r.write("notes/three.md", "3\n"); r.batch({ seq: 3, time: new Date("2026-12-08T10:10:00Z") });
    expect((await tick(r.cfg)).result).toBe("applied batch 3");
    for (const p of ["notes/one.md", "notes/two.md", "notes/three.md"]) expect(r.show("main", p)).not.toBeNull();
    // The first batch comes back (a replay): older by both, so refused.
    sh(r.mac, ["push", "-q", "-f", "origin", `${b1}:refs/heads/mac-outbox`]);
    await tick(r.cfg);
    for (const p of ["notes/one.md", "notes/two.md", "notes/three.md"]) expect(r.show("main", p)).not.toBeNull();
    expect(loadState(r.cfg).applied?.seq).toBe(3);
    expect(loadState(r.cfg).refused.at(-1)?.reason).toContain("older than batch 3");
    // A lost Mac state file: seq 2 again, but a newer Mac time. Taken.
    r.write("notes/four.md", "4\n"); r.batch({ seq: 2, time: new Date("2026-12-08T10:20:00Z") });
    expect((await tick(r.cfg)).result).toBe("applied batch 2");
    expect(r.show("main", "notes/four.md")).toBe("4\n");
  }, T);
});

describe("quarantine (ISC-227, keeper side)", () => {
  test("a file a scanner flags stays out of main, named by file and rule; the rest of the batch ships", async () => {
    const r = rig();
    r.write("notes/creds.txt", `api = "${token()}"\n`);
    r.write("notes/a.md", "a\nnormal change\n");
    r.batch({ seq: 1, time: new Date("2026-12-08T11:00:00Z") });
    const res = await tick(r.cfg);
    expect(res.result).toBe("applied batch 1");
    expect(r.show("main", "notes/creds.txt")).toBeNull();
    expect(r.show("main", "notes/a.md")).toBe("a\nnormal change\n");
    const q = status(r).quarantined as Array<{ path: string; rule: string }>;
    expect(q.some((x) => x.path === "notes/creds.txt" && /github/i.test(x.rule))).toBe(true);
    // The batch's history carried the value, so the record took its content but not the batch as a parent.
    expect(sh(r.gh, ["log", "-1", "--format=%P", "main"]).split(" ")).toHaveLength(1);
  }, T);
});

describe("scans before push (ISC-228)", () => {
  test("trufflehog never verifies or updates", () => {
    const a = trufflehogArgs("file:///x", "a", "b");
    expect(a).toContain("--no-verification");
    expect(a).toContain("--no-update");
  });
  test("a clean range pushes; a missing scanner pushes nothing; an unpushed commit with a value blocks the push", async () => {
    const r = rig();
    r.write("notes/a.md", "a\nclean\n"); r.batch({ seq: 1, time: new Date("2026-12-08T11:00:00Z") });
    const res = await tick(r.cfg);
    expect(res.pushed).toBe(true);
    expect(r.main()).toBe(sh(r.hub, ["rev-parse", "HEAD"]));

    const before = r.main();
    r.write("notes/a.md", "a\nclean\nagain\n"); r.batch({ seq: 2, time: new Date("2026-12-08T11:05:00Z") });
    const broken = { ...r.cfg, scanners: { gitleaks: "/nonexistent/gitleaks", trufflehog: "trufflehog" } };
    expect((await tick(broken)).result).toMatch(/^failed: scan before commit could not finish: gitleaks could not run/);
    expect(r.main()).toBe(before);
    expect(sh(r.hub, ["rev-parse", "HEAD"])).toBe(before);

    // An unpushed hub commit that carries a value (made here by hand) stops the push at the push scan.
    const r2 = rig();
    await tick(r2.cfg); // first tick: status.json appears
    await tick(r2.cfg);
    const pushedBefore = r2.main();
    writeFileSync(join(r2.hub, "notes", "leak.txt"), `k = "${token()}"\n`);
    sh(r2.hub, ["add", "notes/leak.txt"]); sh(r2.hub, ["commit", "-qm", "by hand"]);
    probe(r2.cfg);
    await tick(r2.cfg);
    expect(r2.main()).toBe(pushedBefore);
    expect(loadState(r2.cfg).push.state).toBe("blocked");
    expect(loadState(r2.cfg).push.detail).toContain("notes/leak.txt");
  }, T);
});

describe("mass delete (ISC-229, keeper side)", () => {
  test("more than 50 deletions are held while the batch's other change ships; a logged release applies them; a protected file's deletion is held", async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < MASS_DELETE_MAX + 5; i++) files[`notes/n${i}.md`] = `${i}\n`;
    const r = rig(files);
    const gone = Array.from({ length: MASS_DELETE_MAX + 1 }, (_, i) => `notes/n${i}.md`);
    for (const p of gone) r.write(p, null);
    r.write("notes/a.md", "a\nedit beside the deletions\n");
    r.batch({ seq: 1, time: new Date("2026-12-08T11:00:00Z") });
    await tick(r.cfg);
    expect(r.show("main", "notes/a.md")).toBe("a\nedit beside the deletions\n");
    for (const p of gone) expect(r.show("main", p)).not.toBeNull();
    const holds = loadState(r.cfg).holds.filter((h) => h.rule === "mass-delete");
    expect(holds).toHaveLength(gone.length);
    await tick(r.cfg); // the status file the first tick wrote is committed
    expect(status(r).holds.length).toBe(gone.length);
    const id = deletionHoldId(gone);
    r.batch({ seq: 2, time: new Date("2026-12-08T11:05:00Z"), trailers: [["Mac-Released", `deletions:${id}`]] });
    await tick(r.cfg);
    for (const p of gone) expect(r.show("main", p)).toBeNull();

    r.write("DIGITAL_ASSISTANT/DA_MEMORY.md", null);
    r.batch({ seq: 3, time: new Date("2026-12-08T11:10:00Z") });
    await tick(r.cfg);
    expect(r.show("main", "DIGITAL_ASSISTANT/DA_MEMORY.md")).toBe("# da\n");
    expect(loadState(r.cfg).holds.some((h) => h.path === "DIGITAL_ASSISTANT/DA_MEMORY.md" && h.rule === "protected-delete")).toBe(true);
  }, T);
});

describe("private check (ISC-232)", () => {
  test("404 is private; 200, 500 and a timeout are not, and only private pushes", async () => {
    const stub = (status: number | "throw") => (async () => { if (status === "throw") throw new Error("timeout"); return new Response("", { status }); }) as unknown as typeof fetch;
    expect(await githubPrivate("x/y", stub(404))).toBe("private");
    expect(await githubPrivate("x/y", stub(200))).toBe("public");
    expect(await githubPrivate("x/y", stub(500))).toBe("unknown");
    expect(await githubPrivate("x/y", stub("throw"))).toBe("unknown");
    for (const v of ["public", "unknown"] as const) {
      const r = rig();
      r.answer.v = v;
      const before = r.main();
      r.write("notes/a.md", "a\nx\n"); r.batch({ seq: 1, time: new Date("2026-12-08T11:00:00Z") });
      await tick(r.cfg);
      expect(r.main()).toBe(before);
      expect(loadState(r.cfg).push).toMatchObject({ state: "blocked" });
    }
  }, T);
});

describe("terminal sessions in the prompt (ISC-233)", () => {
  test("at most 10 sessions from the last 7 days, newest first, with the registry's update time; replaced, not repeated", () => {
    const now = new Date("2026-12-08T12:00:00Z");
    const sessions: Record<string, unknown> = {};
    for (let i = 0; i < 14; i++) sessions[`s${i}`] = { sessionName: `session ${i}`, task: `task ${i}`, phase: "build", progress: `${i}/10`, updatedAt: new Date(now.getTime() - i * 3600_000).toISOString() };
    sessions.old = { sessionName: "old one", task: "old", updatedAt: "2026-11-01T00:00:00Z" };
    const sec = sessionsSection(JSON.stringify({ sessions }), now);
    expect(sec.startsWith(HEADING)).toBe(true);
    const rows = sec.split("\n").filter((l) => l.startsWith("- "));
    expect(rows).toHaveLength(10);
    expect(rows[0]).toContain("session 0");
    expect(sec).not.toContain("old one");
    expect(sec).toMatch(/last updated Dec 8, 2026/);
    const once = withSection("# prompt\n", sec);
    expect(withSection(once, sec)).toBe(once);
    expect(sessionsSection("{bad", now)).toContain("could not be read");
  });
});

describe("hub conflict (ISC-249)", () => {
  test("a hub write to a Mac-owned path is copied to conflicts/ and named before the batch replaces it", async () => {
    const r = rig();
    writeFileSync(join(r.hub, "notes", "a.md"), "written on the hub\n");
    r.write("notes/a.md", "a\nfrom the mac\n");
    r.batch({ seq: 1, time: new Date("2026-12-08T11:00:00Z") });
    await tick(r.cfg);
    const s = loadState(r.cfg);
    expect(s.conflicts).toHaveLength(1);
    expect(s.conflicts[0].paths).toEqual(["notes/a.md"]);
    expect(readFileSync(join(r.state, "conflicts", s.conflicts[0].stamp, "notes/a.md"), "utf8")).toBe("written on the hub\n");
    expect(r.show("main", "notes/a.md")).toBe("a\nfrom the mac\n");
    expect(status(r).conflicts[0].paths).toEqual(["notes/a.md"]);
  }, T);
});

describe("memory age (ISC-250)", () => {
  test("the record's newest commit time is the Mac time of the newest batch, also after a hub-only commit", async () => {
    const r = rig();
    const mac = new Date("2026-12-08T09:30:00Z");
    r.write("notes/a.md", "a\nb\n"); r.batch({ seq: 1, time: mac });
    await tick(r.cfg);
    expect(Number(sh(r.gh, ["log", "-1", "--format=%ct", "main"]))).toBe(mac.getTime() / 1000);
    r.clock.now = new Date("2026-12-08T13:00:00Z");
    probe(r.cfg);
    const res = await tick(r.cfg);
    expect(res.result).toBe("committed hub changes");
    expect(Number(sh(r.gh, ["log", "-1", "--format=%ct", "main"]))).toBe(mac.getTime() / 1000);
    expect(sh(r.gh, ["log", "-1", "--format=%B", "main"])).toContain("Applied-At: 2026-12-08T13:00:00.000Z");
  }, T);
});

describe("silent mac (ISC-251)", () => {
  test("online on the tailnet with the newest batch over 2 hours old: named; offline: not named", async () => {
    const r = rig();
    r.write("notes/a.md", "a\nb\n"); r.batch({ seq: 1, time: new Date("2026-12-08T09:55:00Z") });
    r.online.v = false;
    await tick(r.cfg);
    expect(loadState(r.cfg).macSilentSince).toBeNull();
    r.online.v = true;
    await tick(r.cfg);
    expect(loadState(r.cfg).macSilentSince).toBe("2026-12-08T09:55:00.000Z");
    await tick(r.cfg);
    expect(status(r).mac_silent_since).toBe("2026-12-08T09:55:00.000Z");
  }, T);
});

describe("foreign push (ISC-252)", () => {
  test("a commit pushed to main by anything else stays in history, the keeper descends from it without forcing, and names it", async () => {
    const r = rig();
    await tick(r.cfg); // status.json appears and is committed on the next tick
    await tick(r.cfg);
    const keeperMain = r.main();
    const other = join(r.root, "session");
    sh(r.root, ["clone", "-q", r.gh, other]);
    writeFileSync(join(other, "notes", "a.md"), "a\npushed by a session\n");
    sh(other, ["commit", "-qam", "a session pushed main"]);
    sh(other, ["push", "-q", "origin", "HEAD:refs/heads/main"]);
    const foreign = r.main();
    writeFileSync(join(r.hub, "MEMORY/HUB/probe.json"), '{"nonce":"after"}\n');
    await tick(r.cfg);
    const now = r.main();
    expect(now).not.toBe(foreign);
    expect(spawnSync("git", ["merge-base", "--is-ancestor", foreign, now], { cwd: r.gh }).status).toBe(0);
    expect(spawnSync("git", ["merge-base", "--is-ancestor", keeperMain, now], { cwd: r.gh }).status).toBe(0);
    expect(loadState(r.cfg).foreign.at(-1)?.commits).toContain(foreign);
    await tick(r.cfg);
    expect(JSON.stringify(status(r).foreign)).toContain(foreign);
  }, T);
});

describe("env path held (ISC-246, keeper side)", () => {
  test("a guard-refused env file in a batch never reaches main; with the guard missing nothing is applied", async () => {
    const r = rig();
    r.write("HUB/.env.local", "NAME=not-a-real-value\n");
    r.write("notes/a.md", "a\nnext to the env file\n");
    r.batch({ seq: 1, time: new Date("2026-12-08T11:00:00Z") });
    await tick(r.cfg);
    expect(r.show("main", "HUB/.env.local")).toBeNull();
    expect(r.show("main", "notes/a.md")).toBe("a\nnext to the env file\n");
    expect(loadState(r.cfg).holds).toContainEqual({ path: "HUB/.env.local", rule: "env-path" });

    const r2 = rig();
    r2.write("notes/a.md", "a\nb\n"); r2.batch({ seq: 1, time: new Date("2026-12-08T11:00:00Z") });
    const before = r2.main();
    const res = await tick({ ...r2.cfg, guardFile: join(r2.root, "no-such-guard") });
    expect(res.result).toMatch(/^failed: the secrets guard is missing/);
    expect(r2.main()).toBe(before);
    expect(readFileSync(join(r2.hub, "notes/a.md"), "utf8")).toBe("a\n");
  }, T);
});

describe("guard pathspecs (G15)", () => {
  test("the installed guard parses to its seven pathspecs; a missing or changed guard throws", () => {
    const real = join(homedir(), ".claude", "LIFEOS", "TOOLS", "githooks", "pre-commit");
    if (existsSync(real)) expect(guardPathspecs(real)).toHaveLength(7);
    const dir = mkdtempSync(join(tmpdir(), "guard-")); roots.push(dir);
    writeFileSync(join(dir, "g"), GUARD);
    expect(guardPathspecs(join(dir, "g"))).toEqual([":(top,glob)**/.env", ":(top,glob)**/.env.*", ":(top,glob,exclude)**/.env.age", ":(top,glob,exclude)**/.env.age.meta.json", ":(top,glob,exclude)**/.env.example", ":(top,glob,exclude)**/.env.sample", ":(top,glob,exclude)**/.env.template"]);
    expect(() => guardPathspecs(join(dir, "missing"))).toThrow(/missing/);
    writeFileSync(join(dir, "h"), "#!/bin/sh\nexit 0\n");
    expect(() => guardPathspecs(join(dir, "h"))).toThrow(/no staged-path listing/);
  });
});

describe("no value logged (ISC-247)", () => {
  test("a finding keeps detector and file only; the value is in no log, state, status or result", async () => {
    const r = rig();
    const value = token();
    r.write("notes/creds.txt", `api = "${value}"\n`);
    r.batch({ seq: 1, time: new Date("2026-12-08T11:00:00Z") });
    const res = await tick(r.cfg);
    await tick(r.cfg);
    const scan = scanRange(r.mac, null, sh(r.mac, ["rev-parse", "origin/mac-outbox"]));
    expect(scan.ok).toBe(true);
    expect(scan.findings.some((f) => f.file === "notes/creds.txt" && f.scanner === "trufflehog")).toBe(true);
    expect(scan.findings.some((f) => f.file === "notes/creds.txt" && f.scanner === "gitleaks")).toBe(true);
    const texts = [JSON.stringify(res), JSON.stringify(scan), readFileSync(join(r.hub, STATUS_FILE), "utf8")];
    const walk = (d: string) => { for (const n of readdirSync(d)) { const p = join(d, n); if (statSync(p).isDirectory()) walk(p); else texts.push(readFileSync(p, "latin1")); } };
    walk(r.state);
    for (const t of texts) expect(t.includes(value)).toBe(false);
    expect(texts.join("\n")).toContain("notes/creds.txt");
  }, T);
});

describe("nightly (ISC-242)", () => {
  test("the full-history scan runs without the memory lock, and its finding reaches status.json on the next tick", async () => {
    const r = rig();
    writeFileSync(join(r.hub, "notes", "old.txt"), `k = "${token()}"\n`);
    sh(r.hub, ["add", "notes/old.txt"]); sh(r.hub, ["commit", "-qm", "history"]);
    mkdirSync(r.state, { recursive: true });
    const n = nightly(r.cfg);
    expect(n.ok).toBe(true);
    expect(n.findings.some((f) => f.file === "notes/old.txt")).toBe(true);
    await tick({ ...r.cfg, privateCheck: async () => "unknown" });
    expect(status(r).nightly.findings.some((f: { file: string }) => f.file === "notes/old.txt")).toBe(true);
  }, T);
});

describe("held paths (ISC-234, keeper side)", () => {
  test("PROJECTS.md, an employer-named path and an added employer-term line are held; a released path ships", async () => {
    const r = rig();
    expect(namesEmployer(`met the ${TERM} team`)).toBe(true);
    expect(namesEmployer(`${TERM}d it`)).toBe(false);
    r.write("PROJECTS.md", "# projects\nan edit\n");
    r.write(`work/${SUIT}-notes.md`, "x\n");
    r.write("notes/a.md", `a\nmet the ${TERM} team\n`);
    r.write("notes/b.md", "plain\n");
    r.batch({ seq: 1, time: new Date("2026-12-08T11:00:00Z") });
    await tick(r.cfg);
    expect(r.show("main", "PROJECTS.md")).toBe("# projects\n");
    expect(r.show("main", `work/${SUIT}-notes.md`)).toBeNull();
    expect(r.show("main", "notes/a.md")).toBe("a\n");
    expect(r.show("main", "notes/b.md")).toBe("plain\n");
    const rules = Object.fromEntries(loadState(r.cfg).holds.map((h) => [h.path, h.rule]));
    expect(rules).toEqual({ "PROJECTS.md": "held", [`work/${SUIT}-notes.md`]: "employer-path", "notes/a.md": "employer-term" });
    // A release names the path by id and the content it releases (round three).
    const next = r.batch({ seq: 2, time: new Date("2026-12-08T11:05:00Z"), push: false });
    r.batch({ seq: 2, time: new Date("2026-12-08T11:05:00Z"), trailers: [["Mac-Released", releaseValue("PROJECTS.md", blobAt(r, next, "PROJECTS.md"))]] });
    await tick(r.cfg);
    expect(r.show("main", "PROJECTS.md")).toBe("# projects\nan edit\n");
    expect(r.show("main", "notes/a.md")).toBe("a\n");
  }, T);
});

describe("inert until cutover", () => {
  test("the keeper's CLI does nothing while the memory mode is m1 or absent", () => {
    const dir = mkdtempSync(join(tmpdir(), "inert-")); roots.push(dir);
    // bun caches the transpiled source of a file over 50 KB under $HOME/Library/Caches; that is bun's write, not
    // the keeper's, so its cache is turned off here and the folder must still be empty.
    const r = spawnSync(process.execPath, [join(import.meta.dir, "..", "memory", "keeper.ts"), "tick"], { encoding: "utf8", env: { ...process.env, HUB_STATE_DIR_MEMORY: dir, HOME: dir, BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" } });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("memory mode is m1: nothing to do");
    expect(readdirSync(dir)).toEqual([]);
  });
});

describe("install-hub scripts (memory milestone 2, stage A)", async () => {
  const { cutoverScript, keeperUnits, keygenScript, readLock, scannersScript, shadowScript } = await import("../memory/install-hub");
  const { pullUnit } = await import("../deploy/deploy");
  test("the scanner install checks each download against the lock before installing it root-owned", () => {
    const lock = readLock();
    expect(lock.map((s) => `${s.name} ${s.version}`)).toEqual(["gitleaks 8.30.1", "trufflehog 3.99.2"]);
    const s = scannersScript(lock);
    for (const l of lock) {
      const check = s.indexOf(`[ "$got" = "${l.sha256}" ]`), install = s.indexOf(`/usr/local/bin/${l.binary}\n`, check);
      expect(check).toBeGreaterThan(0);
      expect(install).toBeGreaterThan(check);
    }
    expect(s).toContain("sudo -n install -o root -g root -m 755");
    expect(() => scannersScript([{ ...lock[0], sha256: "abc; rm -rf ~" }])).toThrow(/refusing/);
    expect(() => scannersScript([{ ...lock[0], url: "http://example.com/x.tar.gz" }])).toThrow(/refusing/);
  });
  test("keygen prints only the public half and adds the write alias once", () => {
    const k = keygenScript();
    expect(k).toContain('cat "$k.pub"');
    expect(k).not.toMatch(/cat "\$k"\s*$/m);
    expect(k).toContain("-C hub-write-lifeos-memory");
    // The alias is added by --keygen as a marked block, read back (sshconfig.ts, review L5), never appended by the script.
    expect(k).not.toContain("~/.ssh/config");
  });
  test("keeper units: ticks run under the memory lock with resource limits; the nightly scan takes no lock; shadow never names the real keeper", () => {
    const u = keeperUnits({ shadow: false, macNode: "mac-example" });
    expect(u["hub-keeper.service"]).toContain("ExecStart=/usr/bin/flock -w 600 %h/hub-state/memory.lock %h/.bun/bin/bun %h/hub/memory/keeper.ts tick\n");
    for (const l of ["Nice=10", "CPUQuota=50%", "MemoryMax=1G"]) expect(u["hub-keeper.service"]).toContain(l);
    expect(u["hub-keeper-nightly.service"]).not.toContain("flock");
    expect(u["hub-keeper-nightly.timer"]).toContain("OnCalendar=*-*-* 09:30:00 UTC");
    const sh = keeperUnits({ shadow: true, macNode: "mac-example" });
    expect(Object.keys(sh)).toEqual(["hub-keeper-shadow.service", "hub-keeper-shadow.timer"]);
    expect(sh["hub-keeper-shadow.service"]).toContain("keeper.ts tick --shadow");
    expect(() => keeperUnits({ shadow: false, macNode: "mac; reboot" })).toThrow(/refusing/);
    expect(shadowScript("mac-example")).not.toContain("~/lifeos-memory ");
  });
  test("cutover: the M1 pull is stopped and waited out before anything changes, the record must equal GitHub's main, and the door is never touched", () => {
    const c = cutoverScript("mac-example", pullUnit("m2"));
    const order = ["systemctl --user stop hub-pull.timer", "is-active -q hub-pull.service || break", "merge -q --ff-only origin/main", "git remote set-url origin gh-lifeos-memory-rw:", "echo m2 > ~/hub-state/memory-mode", "enable --now hub-keeper.timer", "systemctl --user start hub-pull.timer"];
    let at = -1;
    for (const step of order) { const i = c.indexOf(step); expect(i).toBeGreaterThan(at); at = i; }
    expect(c).not.toMatch(/hub-door|deploy\.ts|push --force|push -f/);
    expect(c).toContain(pullUnit("m2"));
  });
});

describe("backup (ISC-220)", () => {
  test("snapshot ref first, then a bundle of every ref, verified, with the note; the real index and HEAD untouched; a low floor makes nothing", async () => {
    const { create, verify, SNAPSHOT_REF, UNTRACKED } = await import("../memory/backup");
    const root = mkdtempSync(join(tmpdir(), "hub-backup-test-")); roots.push(root);
    const repo = join(root, "user"), dest = join(root, "LifeOS-Backups");
    sh(root, ["init", "-q", "-b", "main", repo]);
    writeFileSync(join(repo, ".gitignore"), "MEMORY/WORK/\n");
    mkdirSync(join(repo, "MEMORY", "WORK", "s1"), { recursive: true });
    writeFileSync(join(repo, "MEMORY", "WORK", "s1", "big.txt"), "untracked work\n");
    writeFileSync(join(repo, "a.md"), "a\n");
    sh(repo, ["add", "-A"]); sh(repo, ["commit", "-qm", "one"]);
    writeFileSync(join(repo, "staged.md"), "staged\n"); sh(repo, ["add", "staged.md"]);
    writeFileSync(join(repo, "loose.md"), "not staged, not ignored\n");
    const head = sh(repo, ["rev-parse", "HEAD"]), cached = sh(repo, ["diff", "--cached", "--name-only"]);
    const low = await create({ repo, dest, floorGib: 1, freeBytes: () => 512 * 1024 ** 2 });
    expect(low.ok).toBe(false);
    expect(existsSync(dest)).toBe(false);
    const r = await create({ repo, dest, floorGib: 0, freeBytes: () => 100 * 1024 ** 3, now: new Date() });
    expect(r.ok).toBe(true);
    expect(sh(repo, ["rev-parse", "HEAD"])).toBe(head);
    expect(sh(repo, ["diff", "--cached", "--name-only"])).toBe(cached);
    const snap = sh(repo, ["rev-parse", SNAPSHOT_REF]);
    expect(sh(repo, ["show", `${snap}:loose.md`])).toBe("not staged, not ignored");
    expect(sh(repo, ["rev-parse", `${snap}^`])).toBe(head);
    expect(statSync(r.dir!).mode & 0o777).toBe(0o700);
    const v = verify({ repo, dest, maxAgeH: 2 });
    expect(v.ok).toBe(true);
    const note = JSON.parse(readFileSync(join(r.dir!, "note.json"), "utf8"));
    expect(Object.keys(note.untracked)).toEqual(UNTRACKED);
    expect(note.untracked["MEMORY/WORK"]).toMatchObject({ exists: true, files: 1 });
    // A later backup keeps the earlier snapshot reachable.
    writeFileSync(join(repo, "loose.md"), "changed\n");
    await Bun.sleep(1100);
    const r2 = await create({ repo, dest, floorGib: 0, freeBytes: () => 100 * 1024 ** 3 });
    expect(r2.ok).toBe(true);
    expect(sh(repo, ["for-each-ref", "--format=%(objectname)", "refs/backup/"]).split("\n")).toContain(snap);
    expect(verify({ repo, dest, maxAgeH: 0 }).ok).toBe(false);
  }, T);
});

describe("forward main without touching the working tree (ISC-245, R5)", () => {
  test("staged entries kept, others take the target, the working tree byte-identical; a held index lock or a non-descendant target moves nothing", async () => {
    const { forwardMain } = await import("../memory/git");
    const root = mkdtempSync(join(tmpdir(), "hub-fwd-test-")); roots.push(root);
    const repo = join(root, "mac"), other = join(root, "other"), bare = join(root, "gh.git");
    sh(root, ["init", "-q", "--bare", "-b", "main", bare]);
    sh(root, ["clone", "-q", bare, repo]);
    for (const [p, t] of [["x.md", "x0\n"], ["y.md", "y0\n"], ["z.md", "z0\n"]]) writeFileSync(join(repo, p), t);
    sh(repo, ["add", "-A"]); sh(repo, ["commit", "-qm", "base"]); sh(repo, ["push", "-q", "origin", "HEAD:main"]);
    sh(root, ["clone", "-q", bare, other]);
    writeFileSync(join(other, "x.md"), "x1 from the record\n"); writeFileSync(join(other, "z.md"), "z1 from the record\n");
    sh(other, ["commit", "-qam", "record"]); sh(other, ["push", "-q", "origin", "HEAD:main"]);
    sh(repo, ["fetch", "-q"]);
    writeFileSync(join(repo, "x.md"), "x staged by a session\n"); sh(repo, ["add", "x.md"]);
    writeFileSync(join(repo, "y.md"), "y edited, not staged\n");
    const files = () => Object.fromEntries(["x.md", "y.md", "z.md"].map((p) => [p, readFileSync(join(repo, p), "utf8")]));
    const before = files();
    const target = sh(repo, ["rev-parse", "origin/main"]);
    writeFileSync(join(repo, ".git", "index.lock"), "");
    expect(forwardMain(repo, target, "t").ok).toBe(false);
    rmSync(join(repo, ".git", "index.lock"));
    expect(sh(repo, ["rev-parse", "HEAD"])).not.toBe(target);
    const r = forwardMain(repo, target, "t");
    expect(r.ok).toBe(true);
    expect(sh(repo, ["rev-parse", "HEAD"])).toBe(target);
    expect(files()).toEqual(before);
    expect(sh(repo, ["show", ":x.md"])).toBe("x staged by a session");
    expect(sh(repo, ["show", ":z.md"])).toBe("z1 from the record");
    expect(sh(repo, ["show", ":y.md"])).toBe("y0");
    expect(existsSync(join(repo, ".git", "index.lock"))).toBe(false);
    // Backwards is refused.
    const old = sh(repo, ["rev-parse", "HEAD~1"]);
    expect(forwardMain(repo, old, "t").ok).toBe(false);
    expect(sh(repo, ["rev-parse", "HEAD"])).toBe(target);
  }, T);
});

describe("scan from a relative repo path", () => {
  test("scanRange given \".\" as the repo still scans (the alternates path is absolute)", async () => {
    const { scanRange } = await import("../memory/scan");
    const root = mkdtempSync(join(tmpdir(), "hub-relscan-")); roots.push(root);
    const repo = join(root, "r");
    sh(root, ["init", "-q", "-b", "main", repo]);
    writeFileSync(join(repo, "a.md"), "a\n"); sh(repo, ["add", "-A"]); sh(repo, ["commit", "-qm", "a"]);
    const base = sh(repo, ["rev-parse", "HEAD"]);
    writeFileSync(join(repo, "b.md"), "b\n"); sh(repo, ["add", "-A"]); sh(repo, ["commit", "-qm", "b"]);
    const cwd = process.cwd();
    try { process.chdir(repo); const r = scanRange(".", base, "HEAD"); expect(r.error).toBeUndefined(); expect(r.ok).toBe(true); expect(r.commits).toBe(1); }
    finally { process.chdir(cwd); }
  }, T);
});

// ── Security fixes (2026-12-07 review of 051d593): each test fails on that commit's keeper ──────────────────

/** Every object id reachable from GitHub's main. */
const reachable = (r: Rig) => new Set(sh(r.gh, ["rev-list", "--objects", "refs/heads/main"]).split("\n").map((l) => l.split(" ")[0]));
const parentsOfMain = (r: Rig) => sh(r.gh, ["log", "-1", "--format=%P", "main"]).split(" ").filter(Boolean);

describe("held content is never reachable from main (security finding 1)", () => {
  test("a batch with an env file, a PROJECTS.md edit and an employer line ships its clean change, but none of the held blobs reach main", async () => {
    const r = rig();
    r.write("HUB/.env.local", `NAME=held-env-${randomBytes(6).toString("hex")}\n`);
    r.write("PROJECTS.md", `# projects\nheld edit ${randomBytes(6).toString("hex")}\n`);
    r.write("notes/b.md", `b\nmet the ${TERM} team ${randomBytes(6).toString("hex")}\n`);
    r.write("notes/a.md", "a\nclean change\n");
    const b = r.batch({ seq: 1, time: new Date("2026-12-08T11:00:00Z") });
    expect((await tick(r.cfg)).result).toBe("applied batch 1");
    expect(r.show("main", "notes/a.md")).toBe("a\nclean change\n");
    const held = ["HUB/.env.local", "PROJECTS.md", "notes/b.md"];
    expect(loadState(r.cfg).holds.map((h) => h.path).sort()).toEqual([...held].sort());
    const objs = reachable(r);
    for (const p of held) expect(objs.has(sh(r.mac, ["rev-parse", `${b}:${p}`]))).toBe(false);
    expect(objs.has(b)).toBe(false);
    expect(parentsOfMain(r)).toHaveLength(1);
    expect(sh(r.gh, ["log", "-1", "--format=%B", "main"])).toContain("Batch-History: refused: held in the batch");
  }, T);

  test("a folded Mac commit that added then removed held content keeps the batch off main; a clean fold is taken as a parent", async () => {
    const r = rig();
    // A clean local commit folds: the batch is the record's second parent.
    r.write("notes/clean.md", "clean local commit\n");
    sh(r.mac, ["add", "-A"]); sh(r.mac, ["commit", "-qm", "clean local work"]);
    const clean = sh(r.mac, ["rev-parse", "HEAD"]);
    const b1 = r.batch({ seq: 1, time: new Date("2026-12-08T11:00:00Z"), fold: true });
    expect((await tick(r.cfg)).result).toBe("applied batch 1");
    expect(parentsOfMain(r)).toEqual([expect.any(String), b1]);
    expect(reachable(r).has(clean)).toBe(true);

    // Local history adds an env file and an employer line, then deletes both: the batch's own tree is clean.
    sh(r.mac, ["pull", "-q", "--no-rebase", "origin", "main"]);
    // Neither value is secret-shaped, so no scanner catches them: only the hold rules over the history can.
    const envText = `MODE=quiet\nWHO=${["alpha", "bravo", "charlie"][randomBytes(1)[0] % 3]}\n`, termText = `history names the ${TERM} team ${randomBytes(6).toString("hex")}\n`;
    r.write("tools/.env", envText);
    r.write("notes/history.md", termText);
    sh(r.mac, ["add", "-A"]); sh(r.mac, ["commit", "-qm", "added"]);
    const added = sh(r.mac, ["rev-parse", "HEAD"]);
    const envBlob = sh(r.mac, ["rev-parse", `${added}:tools/.env`]), termBlob = sh(r.mac, ["rev-parse", `${added}:notes/history.md`]);
    r.write("tools/.env", null); r.write("notes/history.md", null);
    r.write("notes/a.md", "a\nafter the removal\n");
    sh(r.mac, ["add", "-A"]); sh(r.mac, ["commit", "-qm", "removed"]);
    const b2 = r.batch({ seq: 2, time: new Date("2026-12-08T11:05:00Z"), fold: true });
    expect((await tick(r.cfg)).result).toBe("applied batch 2");
    expect(r.show("main", "notes/a.md")).toBe("a\nafter the removal\n");
    const objs = reachable(r);
    expect(objs.has(envBlob)).toBe(false);
    expect(objs.has(termBlob)).toBe(false);
    expect(objs.has(added)).toBe(false);
    expect(objs.has(b2)).toBe(false);
    expect(sh(r.gh, ["log", "-1", "--format=%B", "main"])).toContain("Batch-History: refused: held in its history (employer-term, env-path)");
  }, T);
});

describe("links never reach the run copy or the prompt (security finding 2)", () => {
  test("a batch with a symlink to a file outside the tree and a gitlink is held by the link rule, and neither reaches main", async () => {
    const r = rig();
    const outside = join(r.root, "outside-secret.txt");
    writeFileSync(outside, `outside ${randomBytes(8).toString("hex")}\n`);
    mkdirSync(join(r.mac, "notes"), { recursive: true });
    symlinkSync(outside, join(r.mac, "notes", "link.md"));
    r.write("notes/a.md", "a\nbeside the link\n");
    const someCommit = sh(r.mac, ["rev-parse", "HEAD"]);
    r.batch({ seq: 1, time: new Date("2026-12-08T11:00:00Z"), entries: [["160000", someCommit, "vendor/sub"]] });
    expect((await tick(r.cfg)).result).toBe("applied batch 1");
    expect(r.show("main", "notes/a.md")).toBe("a\nbeside the link\n");
    expect(sh(r.gh, ["ls-tree", "-r", "main", "--", "notes/link.md", "vendor/sub"])).toBe("");
    expect(loadState(r.cfg).holds).toEqual(expect.arrayContaining([{ path: "notes/link.md", rule: "link" }, { path: "vendor/sub", rule: "link" }]));
    expect(parentsOfMain(r)).toHaveLength(1);
  }, T);

  test("the mirror strips a symlink already in the record: the outside file's content never reaches the stage the prompt reads, nor the run copy", () => {
    const root = mkdtempSync(join(tmpdir(), "hub-mirror-")); roots.push(root);
    const repo = join(root, "record"), state = join(root, "state"), target = join(root, "run-copy");
    const secret = `outside ${randomBytes(8).toString("hex")}`;
    writeFileSync(join(root, "outside.txt"), `${secret}\n`);
    sh(root, ["init", "-q", "-b", "main", repo]);
    mkdirSync(join(repo, "PRINCIPAL"), { recursive: true });
    writeFileSync(join(repo, "PRINCIPAL", "PRINCIPAL_IDENTITY.md"), "# identity\n");
    symlinkSync(join(root, "outside.txt"), join(repo, "PRINCIPAL", "PRINCIPAL_MEMORY.md"));
    symlinkSync(root, join(repo, "up"));
    sh(repo, ["add", "-A"]); sh(repo, ["commit", "-qm", "a record with links"]);
    mkdirSync(target, { recursive: true });
    // The hub runs GNU rsync. macOS ships openrsync, which refuses --chmod; on a Mac a shim drops that one flag.
    let rsync = "rsync";
    if (/openrsync/.test(spawnSync("rsync", ["--version"], { encoding: "utf8" }).stdout ?? "")) {
      rsync = join(root, "rsync");
      writeFileSync(rsync, '#!/bin/sh\nfor a in "$@"; do shift; case "$a" in --chmod=*) ;; *) set -- "$@" "$a" ;; esac; done\nexec /usr/bin/rsync "$@"\n', { mode: 0o755 });
    }
    // The prompt build reads every file of the stage the way a plain reader does: following links.
    const read: string[] = [];
    const promptCmd = () => {
      const walk = (d: string) => { for (const n of readdirSync(d)) { const p = join(d, n); let st; try { st = statSync(p); } catch { continue; } if (st.isDirectory()) { if (read.length < 1000) walk(p); } else read.push(readFileSync(p, "utf8")); } };
      walk(join(state, "mirror-stage"));
      return { ok: true, detail: "" };
    };
    const m = hubMirror({ record: repo, stateDir: state, target, promptCmd, rsync })(sh(repo, ["rev-parse", "HEAD"]));
    expect(m.detail).toBe("");
    expect(m.ok).toBe(true);
    expect(read.join("\n")).toContain("# identity");
    expect(read.some((t) => t.includes(secret))).toBe(false);
    const links: string[] = [];
    const walkL = (d: string) => { for (const n of readdirSync(d)) { const p = join(d, n); const st = lstatSync(p); if (st.isSymbolicLink()) links.push(p); else if (st.isDirectory()) walkL(p); } };
    walkL(join(state, "mirror-stage")); walkL(target);
    expect(links).toEqual([]);
    expect(readFileSync(join(target, "PRINCIPAL", "PRINCIPAL_IDENTITY.md"), "utf8")).toBe("# identity\n");
  });
});

describe("the content filter reads each path's own diff (security finding 3)", () => {
  test("a content line that looks like a patch header, and paths with a tab, a quote or a newline, are all still held for an employer line", async () => {
    const r = rig();
    const line = `met the ${TERM} team\n`;
    r.write("notes/a.md", `a\n++ b/notes/other.md\n${line}`);
    r.write("notes/other.md", "plain\n");
    const odd = ["notes/tab\there.md", 'notes/quo"te.md', "notes/new\nline.md"];
    for (const p of odd) r.write(p, line);
    r.write("notes/clean.md", "clean\n");
    r.batch({ seq: 1, time: new Date("2026-12-08T11:00:00Z") });
    expect((await tick(r.cfg)).result).toBe("applied batch 1");
    const rules = Object.fromEntries(loadState(r.cfg).holds.map((h) => [h.path, h.rule]));
    expect(rules).toEqual(Object.fromEntries(["notes/a.md", ...odd].map((p) => [p, "employer-term"])));
    expect(r.show("main", "notes/a.md")).toBe("a\n");
    for (const p of odd) expect(r.show("main", p)).toBeNull();
    expect(r.show("main", "notes/other.md")).toBe("plain\n");
    expect(r.show("main", "notes/clean.md")).toBe("clean\n");
  }, T);
});

// ── Security fixes, round two (review of 7b3201f): each test fails on that commit's keeper ─────────────────

/** The name a finding carries when it is in a commit object (spelled here so the test loads against older code). */
const MESSAGE = "(commit message)";
const pathId = (p: string) => `path-id:${createHash("sha256").update(p).digest("hex").slice(0, 12)}`;
/** Every file under the keeper's state folder plus the status file, as text. */
const stateTexts = (r: Rig) => {
  const texts = [readFileSync(join(r.hub, STATUS_FILE), "utf8")];
  const walk = (d: string) => { for (const n of readdirSync(d)) { const p = join(d, n); if (statSync(p).isDirectory()) walk(p); else texts.push(readFileSync(p, "latin1")); } };
  walk(r.state);
  return texts;
};

describe("commit messages are content (round two, finding 1)", () => {
  test("a folded Mac commit whose message names the employer keeps the batch off main, and that commit never reaches main", async () => {
    const r = rig();
    r.write("notes/clean.md", "clean content\n");
    sh(r.mac, ["add", "-A"]); sh(r.mac, ["commit", "-qm", `notes from the ${TERM} meeting`]);
    const named = sh(r.mac, ["rev-parse", "HEAD"]);
    const b = r.batch({ seq: 1, time: new Date("2026-12-08T11:00:00Z"), fold: true });
    expect((await tick(r.cfg)).result).toBe("applied batch 1");
    expect(r.show("main", "notes/clean.md")).toBe("clean content\n");
    const objs = reachable(r);
    expect(objs.has(named)).toBe(false);
    expect(objs.has(b)).toBe(false);
    expect(parentsOfMain(r)).toHaveLength(1);
    const log = sh(r.gh, ["log", "--format=%B", "main"]);
    expect(log).toContain("Batch-History: refused: held in its history (employer-term)");
    expect(log.split("\n").some(namesEmployer)).toBe(false);
  }, T);

  test("a folded Mac commit whose message carries a secret is read by both scanners, keeps the batch off main, and the value is logged nowhere", async () => {
    const r = rig();
    const value = token();
    r.write("notes/clean.md", "clean\n");
    sh(r.mac, ["add", "-A"]); sh(r.mac, ["commit", "-qm", "wip", "-m", `token = "${value}"`]);
    const carrier = sh(r.mac, ["rev-parse", "HEAD"]);
    const b = r.batch({ seq: 1, time: new Date("2026-12-08T11:00:00Z"), fold: true });
    const scan = scanRange(r.mac, sh(r.mac, ["rev-parse", "origin/main"]), b);
    expect(scan.ok).toBe(true);
    for (const s of ["gitleaks", "trufflehog"]) expect(scan.findings.some((f) => f.scanner === s && f.file === MESSAGE && f.commit === carrier)).toBe(true);
    const res = await tick(r.cfg);
    expect(res.result).toBe("applied batch 1");
    expect(r.show("main", "notes/clean.md")).toBe("clean\n");
    expect(reachable(r).has(carrier)).toBe(false);
    expect(reachable(r).has(b)).toBe(false);
    expect(parentsOfMain(r)).toHaveLength(1);
    expect(sh(r.gh, ["log", "-1", "--format=%B", "main"])).toContain("Batch-History: refused: a scanner flagged a commit in it");
    await tick(r.cfg);
    expect(sh(r.gh, ["log", "--format=%B", "main"]).includes(value)).toBe(false);
    for (const t of [JSON.stringify(res), JSON.stringify(scan), ...stateTexts(r)]) expect(t.includes(value)).toBe(false);
  }, T);

  test("the keeper's trailers and status.json name an employer-named path by its id, never by its text", async () => {
    const r = rig();
    const held = `work/${SUIT}-notes.md`;
    r.write(held, "x\n");
    r.write("notes/a.md", "a\nbeside it\n");
    r.batch({ seq: 1, time: new Date("2026-12-08T11:00:00Z") });
    expect((await tick(r.cfg)).result).toBe("applied batch 1");
    await tick(r.cfg); // commits the status file the first tick wrote
    expect(r.show("main", held)).toBeNull();
    expect(r.show("main", "notes/a.md")).toBe("a\nbeside it\n");
    const log = sh(r.gh, ["log", "--format=%B", "main"]);
    expect(log.toLowerCase().includes(SUIT)).toBe(false);
    expect(log).toContain(`Held: ${pathId(held)} employer-path`);
    const onMain = r.show("main", STATUS_FILE) ?? "";
    expect(onMain).toContain(pathId(held));
    expect(onMain.toLowerCase().includes(SUIT)).toBe(false);
    expect(spawnSync("git", ["grep", "-i", "-I", "-l", SUIT, "main"], { cwd: r.gh, encoding: "utf8" }).stdout.trim()).toBe("");
    // Off the record, the keeper's own state keeps the real path.
    expect(loadState(r.cfg).holds).toContainEqual({ path: held, rule: "employer-path" });
  }, T);
});

/**
 * Push a batch whose tree also holds `rawPath` (raw bytes, possibly not UTF-8) with `text`, built through the
 * index from bytes so no file system has to accept the name. Returns the batch and the extra blob.
 */
function rawPathBatch(r: Rig, seq: number, time: Date, rawPath: Buffer, text: string): { commit: string; blob: string } {
  const base = r.batch({ seq, time, push: false });
  const blob = sh(r.mac, ["hash-object", "-w", "--stdin"], text);
  const env = { ...process.env, GIT_INDEX_FILE: join(r.root, `raw-idx-${seq}`) };
  const g = (args: string[], input?: string | Buffer) => {
    const x = spawnSync("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd: r.mac, env, input });
    if (x.status !== 0) throw new Error(String(x.stderr));
    return String(x.stdout).trim();
  };
  g(["read-tree", base]);
  g(["update-index", "-z", "--index-info"], Buffer.concat([Buffer.from(`100644 ${blob}\t`), rawPath, Buffer.from([0])]));
  const tree = g(["write-tree"]);
  const commit = g(["-c", "user.name=w", "-c", "user.email=w@w", "commit-tree", tree, "-p", sh(r.mac, ["rev-parse", `${base}^1`])], sh(r.mac, ["log", "-1", "--format=%B", base]));
  sh(r.mac, ["push", "-q", "-f", "origin", `${commit}:refs/heads/mac-outbox`]);
  return { commit, blob };
}

describe("holds act on exact paths (round two, finding 2)", () => {
  test("a batch with a path that is not UTF-8 carrying an employer line is refused before it is restored; its blob never reaches main", async () => {
    const r = rig();
    r.write("notes/a.md", "a\nbeside the odd path\n");
    const odd = Buffer.concat([Buffer.from("notes/odd-"), Buffer.from([0xff, 0xfe]), Buffer.from(".md")]);
    const { commit, blob } = rawPathBatch(r, 1, new Date("2026-12-08T11:00:00Z"), odd, `met the ${TERM} team ${randomBytes(6).toString("hex")}\n`);
    const res = await tick(r.cfg);
    expect(res.result).not.toMatch(/^failed/);
    expect(loadState(r.cfg).refused).toContainEqual(expect.objectContaining({ commit, reason: "a path in it is not valid UTF-8" }));
    expect(reachable(r).has(blob)).toBe(false);
    expect(r.show("main", "notes/a.md")).toBe("a\n");
    expect(sh(r.hub, ["ls-files"]).includes("odd")).toBe(false);
    expect(sh(r.hub, ["status", "--porcelain", "--", "notes"])).toBe("");
    // The Mac's next batch, built from its own tree, applies.
    r.batch({ seq: 2, time: new Date("2026-12-08T11:05:00Z") });
    expect((await tick(r.cfg)).result).toBe("applied batch 2");
    expect(r.show("main", "notes/a.md")).toBe("a\nbeside the odd path\n");
    expect(reachable(r).has(blob)).toBe(false);
  }, T);

  test("a hold that silently fails to apply aborts the tick: nothing is committed and the held blob never reaches main", async () => {
    const r = rig();
    r.write("notes/new.md", `met the ${TERM} team ${randomBytes(6).toString("hex")}\n`);
    r.write("notes/a.md", "a\nclean\n");
    const b = r.batch({ seq: 1, time: new Date("2026-12-08T11:00:00Z") });
    const heldBlob = sh(r.mac, ["rev-parse", `${b}:notes/new.md`]);
    const before = r.main(), hubHead = sh(r.hub, ["rev-parse", "HEAD"]);
    // The fault: every `git rm` reports success and does nothing, as a removal by a name that matches no entry does.
    const realGit = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim();
    const shim = join(r.root, "shim");
    mkdirSync(shim, { recursive: true });
    writeFileSync(join(shim, "git"), `#!/bin/sh\nfor a in "$@"; do [ "$a" = rm ] && exit 0; done\nexec "${realGit}" "$@"\n`, { mode: 0o755 });
    const path = process.env.PATH;
    process.env.PATH = `${shim}:${path}`;
    let res;
    try { res = await tick(r.cfg); } finally { process.env.PATH = path; }
    expect(res.result).toMatch(/^failed: a hold did not apply/);
    expect(r.main()).toBe(before);
    expect(sh(r.hub, ["rev-parse", "HEAD"])).toBe(hubHead);
    expect(reachable(r).has(heldBlob)).toBe(false);
    expect(sh(r.hub, ["ls-files", "--", "notes/new.md"])).toBe("");
    // Without the fault the same batch applies with its hold.
    expect((await tick(r.cfg)).result).toBe("applied batch 1");
    expect(r.show("main", "notes/new.md")).toBeNull();
    expect(r.show("main", "notes/a.md")).toBe("a\nclean\n");
    expect(reachable(r).has(heldBlob)).toBe(false);
  }, T);
});

// ── The Mac side of single writer and alerting (window.ts, pushguard.ts) ────

/** A window over the rig's Mac clone. `hooks` runs the repo's own pre-push the way the real window does. */
function windowOf(r: Rig, events: VigilEvent[], hooks: string | null): WindowConfig {
  return {
    repo: r.mac, remote: r.gh, stateDir: join(r.root, "wstate"), logFile: join(r.root, "window.jsonl"), guardFile: r.guard,
    scanners: { gitleaks: "gitleaks", trufflehog: "trufflehog" }, hooksPath: hooks, privateCheck: async () => "private", host: "test-mac",
    vigil: (e) => events.push(e), freeBytes: () => 100 * 1024 ** 3, floorBytes: 5 * 1024 ** 3, now: () => r.clock.now,
  };
}
/** git push with the repo's hooks (the rig's `sh` turns hooks off). */
const pushFrom = (repo: string, args: string[]) => spawnSync("git", ["push", "-q", ...args], { cwd: repo, encoding: "utf8" });

describe("outbox refspec (ISC-235)", () => {
  test("in m2 only a non-deleting update of mac-outbox may leave the Mac; outside m2 the guard refuses nothing", () => {
    const z = "0".repeat(40), a = "a".repeat(40), b = "b".repeat(40);
    const line = (dst: string, src = a) => `refs/heads/main ${src} ${dst} ${b}`;
    for (const m of ["m1", "shadow"]) expect(pushguard.refusals(line("refs/heads/main"), m)).toEqual([]);
    expect(pushguard.refusals(line(OUTBOX), "m2")).toEqual([]);
    expect(pushguard.refusals("\n" + line(OUTBOX) + "\n\n", "m2")).toEqual([]);
    for (const dst of ["refs/heads/main", "refs/heads/other", "refs/tags/v1", "refs/notes/x"]) expect(pushguard.refusals(line(dst), "m2")).toHaveLength(1);
    expect(pushguard.refusals(line(OUTBOX, z), "m2")[0]).toContain("deleting");
    expect(pushguard.refusals("refs/heads/main", "m2")).toHaveLength(1);
    expect(pushguard.refusals([line(OUTBOX), line("refs/heads/main")].join("\n"), "m2")).toHaveLength(1);
  });

  test("after C3 the Mac pushes main by neither origin nor URL, the window still ships mac-outbox only, and rollback's undo puts the old hook back", async () => {
    const r = rig();
    const events: VigilEvent[] = [];
    const w = windowOf(r, events, pushguard.hooksDir(r.mac));
    const prev = "#!/bin/sh\necho previous-hook-ran >&2\nexit 0\n";
    writeFileSync(join(pushguard.hooksDir(r.mac), "pre-push"), prev, { mode: 0o755 });
    const remotes = sh(r.mac, ["remote"]);
    const mainBefore = r.main();
    // The verifier's finding, reproduced: with the push URL dead but no guard, a push by URL still writes main.
    sh(r.mac, ["config", "remote.origin.pushurl", "DISABLED-the-hub-writes-main"]);
    writeMode(w.stateDir, "m2");
    r.write("notes/a.md", "a\nfirst session commit\n");
    sh(r.mac, ["commit", "-qam", "session work"]);
    expect(pushFrom(r.mac, ["origin", "HEAD:refs/heads/main"]).status).not.toBe(0);
    expect(pushFrom(r.mac, [r.gh, "HEAD:refs/heads/main"]).status).toBe(0);
    expect(r.main()).not.toBe(mainBefore);
    const mainAfterHole = r.main();
    // C3 now also installs the guard: the same push by URL is refused, and so is any other ref.
    expect(pushguard.install(r.mac, w.stateDir).ok).toBe(true);
    r.write("notes/a.md", "a\nsecond session commit\n");
    sh(r.mac, ["commit", "-qam", "more session work"]);
    for (const dst of ["refs/heads/main", "refs/heads/side", "refs/tags/t1"]) {
      const p = pushFrom(r.mac, [r.gh, `HEAD:${dst}`]);
      expect(p.status).not.toBe(0);
      expect(p.stderr).toContain("lifeos-m2-push-guard");
    }
    expect(pushFrom(r.mac, ["origin", "HEAD:refs/heads/main"]).status).not.toBe(0);
    expect(r.main()).toBe(mainAfterHole);
    // The window runs the same hooks and ships its batch to mac-outbox, the only ref it pushes; the old hook still runs.
    r.write("notes/b.md", "from the window\n");
    const t = await windowTick(w, { shadow: false });
    expect(t.result).toBe("shipped batch 1");
    expect(sh(r.gh, ["for-each-ref", "--format=%(refname)", "refs/heads/"]).split("\n").sort()).toEqual([OUTBOX, "refs/heads/main"]);
    expect(sh(r.gh, ["rev-parse", OUTBOX])).toBe(t.commit!);
    expect(r.main()).toBe(mainAfterHole);
    expect(sh(r.mac, ["remote"])).toBe(remotes);
    const direct = pushFrom(r.mac, [r.gh, `${t.commit}:${OUTBOX}`]);
    expect(direct.stderr).toContain("previous-hook-ran");
    // Outside m2 the guard refuses nothing; uninstall puts the previous hook back byte for byte.
    writeMode(w.stateDir, "m1");
    expect(pushFrom(r.mac, [r.gh, "HEAD:refs/heads/side"]).status).toBe(0);
    expect(pushguard.uninstall(r.mac).ok).toBe(true);
    expect(readFileSync(join(pushguard.hooksDir(r.mac), "pre-push"), "utf8")).toBe(prev);
    expect(pushguard.installed(r.mac)).toBe(false);
  }, T);
});

describe("mac alerts (ISC-238)", () => {
  /** A Mac repo whose last-fetched record carries this keeper status.json. */
  function withStatus(status: object) {
    const r = rig();
    mkdirSync(dirname(join(r.hub, STATUS_FILE)), { recursive: true });
    writeFileSync(join(r.hub, STATUS_FILE), JSON.stringify(status));
    sh(r.hub, ["add", "-A"]); sh(r.hub, ["commit", "-qm", "keeper status"]); sh(r.hub, ["push", "-q", "origin", "HEAD:refs/heads/main"]);
    sh(r.mac, ["fetch", "-q", "origin"]);
    return r;
  }
  const minutesAgo = (r: Rig, m: number) => new Date(r.clock.now.getTime() - m * 60_000).toISOString();

  // Keys and summaries are checked by kind only: what an alert may name (paths, or path ids) is window.ts's to decide.
  test("an applied seq 31 minutes behind, a hold, a quarantine and a failed push each post a Vigil event; 29 minutes behind does not", () => {
    const r = withStatus({
      applied: { seq: 2, mac_time: "2026-12-08T11:00:00.000Z" },
      holds: [{ path: "PROJECTS.md", rule: "projects" }], quarantined: [{ path: "notes/x.md", rule: "scanner" }],
      push: { state: "failed", detail: "push exit 128" }, foreign: [], conflicts: [], refused: [],
    });
    const events: VigilEvent[] = [];
    const w = windowOf(r, events, null);
    const s = windowLoadState(w);
    s.lastShipped = { seq: 3, time: minutesAgo(r, 29), commit: "c", rec: "r", folded: null };
    lagCheck(w, s, r.clock.now);
    expect(events.map((e) => e.key.split(":")[0]).sort()).toEqual(["keeper-holds", "keeper-push", "keeper-quarantine"]);
    s.lastShipped.time = minutesAgo(r, 31);
    lagCheck(w, s, r.clock.now);
    const lag = events.filter((e) => e.key.split(":")[0] === "keeper-lag");
    expect(lag).toHaveLength(1);
    expect(lag[0].severity).toBe("high");
    // Each alert is posted once a day per key, not every tick.
    lagCheck(w, s, r.clock.now);
    expect(events.filter((e) => e.key.split(":")[0] === "keeper-lag")).toHaveLength(1);
  }, T);

  test("six window ticks in a row that did not ship raise the lag alert", () => {
    const r = withStatus({ applied: null, holds: [], quarantined: [], foreign: [], conflicts: [], refused: [], push: { state: "ok" } });
    const events: VigilEvent[] = [];
    const w = windowOf(r, events, null);
    const s = windowLoadState(w);
    s.failStreak = 5;
    lagCheck(w, s, r.clock.now);
    expect(events).toEqual([]);
    s.failStreak = 6;
    lagCheck(w, s, r.clock.now);
    expect(events.map((e) => e.key.split(":")[0])).toEqual(["lag"]);
  }, T);

  // Not built: window.ts takes over a stale lock and logs "lock takeover", but posts no Vigil event for it.
  test.todo("a stale window lock that is taken over posts a Vigil event");
});

describe("the keeper pushes only where the push really goes to GitHub", () => {
  const anon = async () => "private" as const;
  const reach = () => true;
  const elsewhere = () => "git.example.test";
  const github = () => "ssh.github.com";
  test("an alias that resolves to another host is unknown, never private, and GitHub is not even asked", async () => {
    const r = rig();
    sh(r.hub, ["remote", "set-url", "--push", "origin", "gh-alias-rw:owner-x/memory-x.git"]);
    let asked = 0;
    expect(await recordPrivacy(r.hub, { anon: async () => { asked++; return "private"; }, reach, sshHost: elsewhere })).toBe("unknown");
    expect(await recordPrivacy(r.hub, { anon: async () => { asked++; return "private"; }, reach, sshHost: () => null })).toBe("unknown");
    expect(asked).toBe(0);
    expect(await recordPrivacy(r.hub, { anon, reach, sshHost: github })).toBe("private");
  }, T);
  test("another host with the same owner and repo, and a user@host form, are unknown", async () => {
    const r = rig();
    for (const url of ["git@gitlab.example.test:owner-x/memory-x.git", "ssh://git@git.example.test/owner-x/memory-x.git", "https://github.com.example.test/owner-x/memory-x.git"]) {
      sh(r.hub, ["remote", "set-url", "--push", "origin", url]);
      expect([url, await recordPrivacy(r.hub, { anon, reach, sshHost: elsewhere })]).toEqual([url, "unknown"]);
    }
    // https://github.com/ needs no ssh. The ssh forms that spell github.com are still resolved: a Host block can
    // send the literal name elsewhere.
    sh(r.hub, ["remote", "set-url", "--push", "origin", "https://github.com/owner-x/memory-x.git"]);
    expect(await recordPrivacy(r.hub, { anon, reach, sshHost: elsewhere })).toBe("private");
    for (const url of ["git@github.com:owner-x/memory-x.git", "ssh://git@github.com/owner-x/memory-x.git"]) {
      sh(r.hub, ["remote", "set-url", "--push", "origin", url]);
      const seen: string[] = [];
      expect([url, await recordPrivacy(r.hub, { anon, reach, sshHost: (a) => { seen.push(a); return "git.example.test"; } })]).toEqual([url, "unknown"]);
      expect(seen).toEqual(["github.com"]);
      expect([url, await recordPrivacy(r.hub, { anon, reach, sshHost: github })]).toEqual([url, "private"]);
    }
  }, T);
  test("a second push URL on origin is unknown, since git push would send to both", async () => {
    const r = rig();
    sh(r.hub, ["remote", "set-url", "--push", "origin", "https://github.com/owner-x/memory-x.git"]);
    expect(await recordPrivacy(r.hub, { anon, reach, sshHost: github })).toBe("private");
    sh(r.hub, ["remote", "set-url", "--add", "--push", "origin", "https://git.example.test/owner-x/memory-x.git"]);
    expect(await recordPrivacy(r.hub, { anon, reach, sshHost: github })).toBe("unknown");
  }, T);
  test("the host is resolved with the ssh command git itself would run", () => {
    const r = rig();
    expect(sshCommandFor(r.hub, {})).toEqual(["ssh"]);
    expect(sshCommandFor(r.hub, { GIT_SSH: "/opt/x/ssh-wrap" })).toEqual(["/opt/x/ssh-wrap"]);
    sh(r.hub, ["config", "core.sshCommand", "ssh -F /tmp/other-config"]);
    expect(sshCommandFor(r.hub, { GIT_SSH: "/opt/x/ssh-wrap" })).toEqual(["ssh", "-F", "/tmp/other-config"]);
    expect(sshCommandFor(r.hub, { GIT_SSH_COMMAND: "ssh -o BatchMode=yes" })).toEqual(["ssh", "-o", "BatchMode=yes"]);
    // A command this cannot split exactly as a shell would is refused, so the check never runs a different program.
    expect(sshCommandFor(r.hub, { GIT_SSH_COMMAND: "ssh -o 'ProxyCommand nc %h %p'" })).toBeNull();
    expect(sshCommandFor(r.hub, { GIT_SSH_COMMAND: "$HOME/bin/ssh" })).toBeNull();
    sh(r.hub, ["config", "core.sshCommand", "ssh -F \"/tmp/a b\""]);
    expect(sshCommandFor(r.hub, {})).toBeNull();
    expect(sshHostOf("github.com", {}, r.hub)).toBeNull();
  }, T);
  test("a URL git would rewrite is unknown, even when the rule's value holds a space", async () => {
    const r = rig();
    sh(r.hub, ["remote", "set-url", "--push", "origin", "https://github.com/owner-x/memory-x.git"]);
    sh(r.hub, ["config", "url.https://git.example.test/.insteadOf", "https://github.com/"]);
    expect(await recordPrivacy(r.hub, { anon, reach, sshHost: github })).toBe("unknown");
    sh(r.hub, ["config", "--unset", "url.https://git.example.test/.insteadOf"]);
    expect(await recordPrivacy(r.hub, { anon, reach, sshHost: github })).toBe("private");
    sh(r.hub, ["config", "url.https://git.example.test/x y/.pushInsteadOf", "https://github.com/owner-x"]);
    expect(await recordPrivacy(r.hub, { anon, reach, sshHost: github })).toBe("unknown");
  }, T);
});

describe("the keeper's private check and fetch (review L3, L4)", () => {
  test("the repo is read from the record's push URL, and a 404 the push URL cannot reach is gone, not private", async () => {
    const r = rig();
    sh(r.hub, ["remote", "set-url", "--push", "origin", "gh-alias-rw:owner-x/memory-x.git"]);
    const asked: string[] = [], reached: string[] = [];
    const anon = (a: "private" | "public" | "unknown") => async (slug: string) => { asked.push(slug); return a; };
    const reach = (ok: boolean) => (url: string) => { reached.push(url); return ok; };
    const gh = (a: string) => (a === "gh-alias-rw" ? "github.com" : "git.example.test");
    expect(await recordPrivacy(r.hub, { anon: anon("private"), reach: reach(true), sshHost: gh })).toBe("private");
    expect(asked).toEqual(["owner-x/memory-x"]);
    expect(reached).toEqual(["gh-alias-rw:owner-x/memory-x.git"]);
    expect(await recordPrivacy(r.hub, { anon: anon("private"), reach: reach(false), sshHost: gh })).toBe("gone");
    expect(await recordPrivacy(r.hub, { anon: anon("public"), reach: reach(true), sshHost: gh })).toBe("public");
    // A push URL that names no GitHub repo (here the rig's local bare path) is never called private.
    sh(r.hub, ["remote", "set-url", "--push", "origin", r.gh]);
    expect(await recordPrivacy(r.hub, { anon: anon("private"), reach: reach(true) })).toBe("unknown");
  }, T);

  test("a gone repo blocks the push and says why", async () => {
    const r = rig();
    (r.answer as { v: string }).v = "gone";
    r.write("notes/a.md", "a\nchanged\n");
    r.batch({ seq: 1, time: new Date("2026-12-08T11:59:00Z") });
    await tick(r.cfg);
    expect(loadState(r.cfg).push).toMatchObject({ state: "blocked", detail: "the repository is not confirmed private (gone)" });
  }, T);

  test("the keeper's fetch refuses a record holding a .GIT entry", async () => {
    const r = rig();
    const blob = spawnSync("git", ["hash-object", "-w", "--stdin"], { cwd: r.gh, input: "x", encoding: "utf8" }).stdout.trim();
    const tree = spawnSync("git", ["mktree"], { cwd: r.gh, input: `100644 blob ${blob}\t.GIT\n`, encoding: "utf8" }).stdout.trim();
    const bad = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit-tree", tree, "-p", sh(r.gh, ["rev-parse", "main"]), "-m", "hostile"], { cwd: r.gh, encoding: "utf8" }).stdout.trim();
    sh(r.gh, ["update-ref", "refs/heads/main", bad]);
    await tick(r.cfg).catch(() => null);
    expect(spawnSync("git", ["cat-file", "-e", bad], { cwd: r.hub }).status).not.toBe(0);
    expect(sh(r.hub, ["rev-parse", "refs/remotes/origin/main"])).not.toBe(bad);
  }, T);
});

// ── Security fixes, round three (M2-SECURITY.md F1, F2, and the LOW findings F4, F5, F9, F10) ──────────────
// Each test fails on the keeper as it was before round three.

/** A `Mac-Released` value as round three's window writes it: the path's id and the blob it releases. */
const releaseValue = (p: string, blob: string) => `${pathId(p)} ${blob}`;
const blobAt = (r: Rig, commit: string, p: string) => sh(r.mac, ["rev-parse", `${commit}:${p}`]);
/** Each scanner's inline suppression marker, spelled in parts so this file carries none itself. */
const GL_MARK = ["gitleaks", "allow"].join(":"), TH_MARK = ["trufflehog", "ignore"].join(":");
const SUPPRESSION = "scanner-suppression";

describe("a batch cannot lift the hub's holds (round three, F1 and F10)", () => {
  test("a batch's Mac-Released never lifts an employer hold, as a raw path or as id and blob: the line stays off main and the batch is no parent", async () => {
    for (const form of ["raw", "id"] as const) {
      const r = rig();
      const t = new Date("2026-12-08T11:59:00Z");
      r.write("notes/a.md", `a\nmet the ${TERM} team\n`);
      r.write("notes/b.md", "b\nclean\n");
      if (form === "id") r.write(`work/${SUIT}-notes.md`, "x\n");
      // The reviewer's attack: whoever pushes mac-outbox writes the release.
      const probe = r.batch({ seq: 1, time: t, push: false });
      const paths = form === "raw" ? ["notes/a.md"] : ["notes/a.md", `work/${SUIT}-notes.md`];
      r.batch({ seq: 1, time: t, trailers: paths.map((p) => ["Mac-Released", form === "raw" ? p : releaseValue(p, blobAt(r, probe, p))] as [string, string]) });
      expect((await tick(r.cfg)).result).toBe("applied batch 1");
      expect(r.show("main", "notes/a.md")).toBe("a\n");
      expect(r.show("main", "notes/b.md")).toBe("b\nclean\n");
      expect(r.show("main", `work/${SUIT}-notes.md`)).toBeNull();
      expect(parentsOfMain(r)).toHaveLength(1);
      const rules = Object.fromEntries(loadState(r.cfg).holds.map((h) => [h.path, h.rule]));
      expect(rules["notes/a.md"]).toBe("employer-term");
      if (form === "id") expect(rules[`work/${SUIT}-notes.md`]).toBe("employer-path");
      expect(loadState(r.cfg).released).toEqual([]);
    }
  }, T);

  test("a trailer release lifts PROJECTS.md only at the content it names and only in its own batch; a raw path lifts nothing", async () => {
    const r = rig();
    r.write("PROJECTS.md", "# projects\nfirst edit\n");
    const p1 = r.batch({ seq: 1, time: new Date("2026-12-08T11:00:00Z"), push: false });
    const first = blobAt(r, p1, "PROJECTS.md");
    r.batch({ seq: 1, time: new Date("2026-12-08T11:00:00Z"), trailers: [["Mac-Released", "PROJECTS.md"], ["Mac-Released", releaseValue("PROJECTS.md", "0".repeat(40))]] });
    await tick(r.cfg);
    expect(r.show("main", "PROJECTS.md")).toBe("# projects\n");
    expect(loadState(r.cfg).holds).toContainEqual({ path: "PROJECTS.md", rule: "held" });
    // The right release: this path's id and this content. It ships, and the clean batch is taken as a parent.
    const b2 = r.batch({ seq: 2, time: new Date("2026-12-08T11:05:00Z"), trailers: [["Mac-Released", releaseValue("PROJECTS.md", first)]] });
    expect((await tick(r.cfg)).result).toBe("applied batch 2");
    expect(r.show("main", "PROJECTS.md")).toBe("# projects\nfirst edit\n");
    expect(parentsOfMain(r)).toEqual([expect.any(String), b2]);
    // The next version, with no release or with the old one, is held again: a release never carries over.
    r.write("PROJECTS.md", "# projects\nfirst edit\nsecond edit\n");
    r.batch({ seq: 3, time: new Date("2026-12-08T11:10:00Z") });
    await tick(r.cfg);
    expect(r.show("main", "PROJECTS.md")).toBe("# projects\nfirst edit\n");
    r.batch({ seq: 4, time: new Date("2026-12-08T11:15:00Z"), trailers: [["Mac-Released", releaseValue("PROJECTS.md", first)]] });
    await tick(r.cfg);
    expect(r.show("main", "PROJECTS.md")).toBe("# projects\nfirst edit\n");
    expect(loadState(r.cfg).holds).toContainEqual({ path: "PROJECTS.md", rule: "held" });
    expect(loadState(r.cfg).released).toEqual([]);
  }, T);

  test("only a release made on the hub lifts an employer hold, for the content it was made for; it lapses once applied, and old unbound releases are dropped", async () => {
    const r = rig();
    const releaseOnHub = (keeperModule as Record<string, unknown>).releaseOnHub as HubReleaseFn | undefined;
    expect(typeof releaseOnHub).toBe("function");
    // An unbound release left by an earlier keeper is not honoured.
    mkdirSync(r.state, { recursive: true });
    writeFileSync(join(r.state, "keeper.json"), JSON.stringify({ released: ["notes/a.md"] }));
    const line = `met the ${TERM} team\n`;
    r.write("notes/a.md", `a\n${line}`);
    r.batch({ seq: 1, time: new Date("2026-12-08T11:00:00Z") });
    await tick(r.cfg);
    expect(r.show("main", "notes/a.md")).toBe("a\n");
    expect(loadState(r.cfg).released).toEqual([]);
    // The person releases it on the hub, by path and the blob the hold showed (round four); a path no hold carries releases nothing.
    const shown = sh(r.hub, ["rev-parse", "refs/remotes/origin/mac-outbox:notes/a.md"]);
    expect(releaseOnHub!(r.cfg, "notes/none.md", "test", new Date(), { blob: shown }).ok).toBe(false);
    const rel = releaseOnHub!(r.cfg, "notes/a.md", "test", new Date(), { blob: shown });
    expect(rel.ok).toBe(true);
    expect(loadState(r.cfg).released).toEqual([expect.objectContaining({ path: "notes/a.md", blob: sh(r.hub, ["rev-parse", "refs/remotes/origin/mac-outbox:notes/a.md"]), by: "test" })]);
    r.batch({ seq: 2, time: new Date("2026-12-08T11:05:00Z") });
    expect((await tick(r.cfg)).result).toBe("applied batch 2");
    expect(r.show("main", "notes/a.md")).toBe(`a\n${line}`);
    expect(loadState(r.cfg).released).toEqual([]);
    // A later employer line in the same file needs a new release.
    r.write("notes/a.md", `a\n${line}and the ${TERM} plan\n`);
    r.batch({ seq: 3, time: new Date("2026-12-08T11:10:00Z") });
    await tick(r.cfg);
    expect(r.show("main", "notes/a.md")).toBe(`a\n${line}`);
    expect(loadState(r.cfg).holds).toContainEqual({ path: "notes/a.md", rule: "employer-term" });
  }, T);
});

describe("one comment cannot hide a secret from the scanners (round three, F2)", () => {
  test("inline markers and scanner ignore files are findings of their own, and the scanners still report what the markers tried to hide", () => {
    const root = mkdtempSync(join(tmpdir(), "hub-suppress-")); roots.push(root);
    sh(root, ["init", "-q", "-b", "main"]);
    writeFileSync(join(root, "a.md"), "x\n");
    sh(root, ["add", "-A"]); sh(root, ["commit", "-qm", "base"]);
    const base = sh(root, ["rev-parse", "HEAD"]);
    writeFileSync(join(root, "plain.md"), `token = "${token()}"\n`);
    writeFileSync(join(root, "hidden.md"), `token = "${token()}" # ${GL_MARK} ${TH_MARK}\n`);
    writeFileSync(join(root, "note.md"), `just a note ${TH_MARK.toUpperCase()}\n`);
    mkdirSync(join(root, "sub"), { recursive: true });
    writeFileSync(join(root, ".gitleaksignore"), "x\n");
    writeFileSync(join(root, "sub", ".gitleaks.toml"), "title = 'x'\n");
    writeFileSync(join(root, "sub", ".trufflehogignore"), "x\n");
    sh(root, ["add", "-A"]); sh(root, ["commit", "-qm", "c", "-m", `wip ${GL_MARK}`]);
    const tip = sh(root, ["rev-parse", "HEAD"]);
    const s = scanRange(root, base, tip);
    expect(s.error ?? "").toBe("");
    expect(s.ok).toBe(true);
    const has = (file: string, scanner: string, rule: (x: string) => boolean) => s.findings.some((f) => f.file === file && f.scanner === scanner && rule(f.rule));
    for (const sc of ["gitleaks", "trufflehog"]) {
      expect(has("hidden.md", sc, (x) => x === SUPPRESSION)).toBe(true);
      // With inline suppression off, each scanner reports the value itself too.
      expect(has("hidden.md", sc, (x) => x !== SUPPRESSION)).toBe(true);
    }
    expect(has("note.md", "trufflehog", (x) => x === SUPPRESSION)).toBe(true);
    expect(has(".gitleaksignore", "gitleaks", (x) => x === SUPPRESSION)).toBe(true);
    expect(has("sub/.gitleaks.toml", "gitleaks", (x) => x === SUPPRESSION)).toBe(true);
    expect(has("sub/.trufflehogignore", "trufflehog", (x) => x === SUPPRESSION)).toBe(true);
    expect(s.findings.some((f) => f.file === MESSAGE && f.commit === tip && f.rule === SUPPRESSION)).toBe(true);
    expect(s.findings.some((f) => f.file === "a.md")).toBe(false);
    // The code that ships in the record carries no marker itself, so it never trips its own gate.
    for (const f of ["memory/scan.ts", "memory/keeper.ts", "memory/owners.ts", "memory/git.ts", "test/memory.test.ts"]) {
      const text = readFileSync(join(import.meta.dir, "..", f), "utf8").toLowerCase();
      expect([f, text.includes(GL_MARK) || text.includes(TH_MARK)]).toEqual([f, false]);
    }
  }, T);

  test("the keeper quarantines a file whose line carries both markers and a value; it never reaches main", async () => {
    const r = rig();
    const value = token();
    r.write("notes/hidden.md", `token = "${value}" # ${GL_MARK} ${TH_MARK}\n`);
    r.write("notes/a.md", "a\nclean\n");
    r.batch({ seq: 1, time: new Date("2026-12-08T11:00:00Z") });
    expect((await tick(r.cfg)).result).toBe("applied batch 1");
    expect(r.show("main", "notes/hidden.md")).toBeNull();
    expect(r.show("main", "notes/a.md")).toBe("a\nclean\n");
    expect(loadState(r.cfg).quarantined).toContainEqual({ path: "notes/hidden.md", rule: SUPPRESSION });
    expect(sh(r.gh, ["log", "-p", "--format=%B", "main"]).includes(value)).toBe(false);
  }, T);
});

/** `commit` again, with one more file at `parts` (a path git itself refuses), built with mktree. */
function withHostileEntry(r: Rig, commit: string, parts: string[], text: string): string {
  const g = (args: string[], input?: string) => sh(r.mac, args, input);
  let entry = `100644 blob ${g(["hash-object", "-w", "--stdin"], text)}\t${parts.at(-1)}\n`;
  for (const name of parts.slice(0, -1).reverse()) entry = `040000 tree ${g(["mktree"], entry)}\t${name}\n`;
  const root = g(["mktree"], `${g(["ls-tree", `${commit}^{tree}`])}\n${entry}`);
  const msg = sh(r.mac, ["log", "-1", "--format=%B", commit]);
  return spawnSync("git", ["commit-tree", root, "-p", sh(r.mac, ["rev-parse", `${commit}^1`])], { cwd: r.mac, input: msg, encoding: "utf8", env: { ...process.env, GIT_AUTHOR_NAME: "w", GIT_AUTHOR_EMAIL: "w@w", GIT_COMMITTER_NAME: "w", GIT_COMMITTER_EMAIL: "w@w" } }).stdout.trim();
}

describe("what the keeper takes from a batch (round three, F4, F5, F9)", () => {
  test("F4: a path the Mac held, named by id, is not put back to an older copy", async () => {
    const r = rig();
    const odd = "notes/odd\tname.md";
    r.write(odd, "v1\n"); r.batch({ seq: 1, time: new Date("2026-12-08T11:00:00Z") });
    expect((await tick(r.cfg)).result).toBe("applied batch 1");
    r.write(odd, "v2\n"); r.batch({ seq: 2, time: new Date("2026-12-08T11:05:00Z") });
    expect((await tick(r.cfg)).result).toBe("applied batch 2");
    expect(r.show("main", odd)).toBe("v2\n");
    // A batch carrying the older copy, the path held on the Mac and so named by its id.
    r.write(odd, "v1\n"); r.write("notes/a.md", "a\nbeside it\n");
    r.batch({ seq: 3, time: new Date("2026-12-08T11:10:00Z"), trailers: [["Mac-Held", `${pathId(odd)} employer-term`]] });
    expect((await tick(r.cfg)).result).toBe("applied batch 3");
    expect(r.show("main", odd)).toBe("v2\n");
    expect(r.show("main", "notes/a.md")).toBe("a\nbeside it\n");
  }, T);

  test("F5: a batch holding a path git refuses is refused by name, fetched or already local, and the next batch applies", async () => {
    for (const local of [false, true]) {
      const r = rig();
      r.write("notes/a.md", "a\nfirst\n");
      const good = r.batch({ seq: 1, time: new Date("2026-12-08T11:00:00Z"), push: false });
      const bad = withHostileEntry(r, good, ["x", ".GIT", "config"], "[core]\n\tbare = false\n");
      sh(r.mac, ["push", "-q", "-f", "origin", `${bad}:refs/heads/mac-outbox`]);
      // Objects the record already holds are not checked again by a fetch.
      if (local) { sh(r.hub, ["fetch", "-q", "origin", "+refs/heads/mac-outbox:refs/hostile"]); sh(r.hub, ["update-ref", "-d", "refs/hostile"]); }
      const res = await tick(r.cfg);
      expect(res.result).not.toMatch(/^failed/);
      expect(loadState(r.cfg).refused).toContainEqual(expect.objectContaining({ commit: bad }));
      expect(r.show("main", "notes/a.md")).toBe("a\n");
      r.write("notes/a.md", "a\nsecond\n");
      r.batch({ seq: 2, time: new Date("2026-12-08T11:05:00Z") });
      expect((await tick(r.cfg)).result).toBe("applied batch 2");
      expect(r.show("main", "notes/a.md")).toBe("a\nsecond\n");
    }
  }, T);

  test("F5: .gitattributes and .gitmodules at any depth are held", async () => {
    const r = rig();
    r.write(".gitattributes", "PRINCIPAL/PRINCIPAL_IDENTITY.md export-ignore\n");
    r.write("notes/.gitmodules", "[submodule \"x\"]\n");
    r.write("notes/a.md", "a\nbeside them\n");
    r.batch({ seq: 1, time: new Date("2026-12-08T11:00:00Z") });
    expect((await tick(r.cfg)).result).toBe("applied batch 1");
    expect(r.show("main", ".gitattributes")).toBeNull();
    expect(r.show("main", "notes/.gitmodules")).toBeNull();
    expect(r.show("main", "notes/a.md")).toBe("a\nbeside them\n");
    const rules = Object.fromEntries(loadState(r.cfg).holds.map((h) => [h.path, h.rule]));
    expect(rules).toEqual({ ".gitattributes": "git-control", "notes/.gitmodules": "git-control" });
  }, T);

  test("F5: a .gitattributes already in the record cannot drop a file from the run copy", () => {
    const root = mkdtempSync(join(tmpdir(), "hub-mirror-attr-")); roots.push(root);
    const repo = join(root, "record"), state = join(root, "state"), target = join(root, "run-copy");
    sh(root, ["init", "-q", "-b", "main", repo]);
    mkdirSync(join(repo, "PRINCIPAL"), { recursive: true });
    writeFileSync(join(repo, "PRINCIPAL", "PRINCIPAL_IDENTITY.md"), "# identity\n");
    writeFileSync(join(repo, "notes.md"), "$Format:%H$\n");
    writeFileSync(join(repo, ".gitattributes"), "PRINCIPAL/PRINCIPAL_IDENTITY.md export-ignore\nnotes.md export-subst\n");
    sh(repo, ["add", "-A"]); sh(repo, ["commit", "-qm", "a record with attributes"]);
    mkdirSync(target, { recursive: true });
    let rsync = "rsync";
    if (/openrsync/.test(spawnSync("rsync", ["--version"], { encoding: "utf8" }).stdout ?? "")) {
      rsync = join(root, "rsync");
      writeFileSync(rsync, '#!/bin/sh\nfor a in "$@"; do shift; case "$a" in --chmod=*) ;; *) set -- "$@" "$a" ;; esac; done\nexec /usr/bin/rsync "$@"\n', { mode: 0o755 });
    }
    const m = hubMirror({ record: repo, stateDir: state, target, promptCmd: () => ({ ok: true, detail: "" }), rsync })(sh(repo, ["rev-parse", "HEAD"]));
    expect(m.detail).toBe("");
    expect(m.ok).toBe(true);
    expect(readFileSync(join(target, "PRINCIPAL", "PRINCIPAL_IDENTITY.md"), "utf8")).toBe("# identity\n");
    expect(readFileSync(join(target, "notes.md"), "utf8")).toBe("$Format:%H$\n");
  });

  test("F9: a hub rename of a Mac-owned file is saved to conflicts under both its names", async () => {
    const r = rig();
    sh(r.hub, ["mv", "notes/a.md", "notes/moved.md"]);
    r.write("notes/b.md", "b\n");
    r.batch({ seq: 1, time: new Date("2026-12-08T11:00:00Z") });
    expect((await tick(r.cfg)).result).toBe("applied batch 1");
    const c = loadState(r.cfg).conflicts.at(-1);
    expect([...(c?.paths ?? [])].sort()).toEqual(["notes/a.md", "notes/moved.md"]);
    expect(readFileSync(join(r.state, "conflicts", c!.stamp, "notes", "moved.md"), "utf8")).toBe("a\n");
    expect(r.show("main", "notes/a.md")).toBe("a\n");
  }, T);
});

// ── Review of 709576c (round four) ─────────────────────────────────────────────────────────────────────────────
// Each test fails on 709576c.

type HubReleaseFn = (c: KeeperConfig, what: string, by: string, now?: Date, opts?: { blob?: string; seenBlob?: string | null }) => { ok: boolean; detail: string };
const km = keeperModule as Record<string, unknown>;

describe("a batch's trailers name only paths it changed (review of 709576c, HIGH)", () => {
  test("trailers naming ../x, .git/config, an absolute path, a hub-owned path or an unchanged path delete, revert and release nothing", async () => {
    const refusal = km.batchPathRefusal as ((p: string) => string | null) | undefined;
    expect(typeof refusal).toBe("function");
    for (const p of ["../x", "a/../b", ".git/config", "notes/.GIT/x", "notes/.git./x", "GIT~1/config", "/tmp/x", "a//b", "MEMORY/HUB/probe.json"]) expect([p, refusal!(p) === null]).toEqual([p, false]);
    expect(refusal!("notes/a.md")).toBeNull();

    for (const kind of ["dotdot", "git", "absolute", "hub", "unchanged"] as const) {
      const r = rig({ "notes/b.md": "b\n" });
      const outside = join(r.root, "x"), abs = join(r.root, "abs.txt");
      writeFileSync(outside, "outside\n"); writeFileSync(abs, "abs\n");
      const label = { dotdot: "../x", git: ".git/config", absolute: abs, hub: "MEMORY/HUB/probe.json", unchanged: "notes/b.md" }[kind];
      // A hub process changed its own file; a trailer naming it must not put it back.
      writeFileSync(join(r.hub, "MEMORY", "HUB", "probe.json"), '{"nonce":"hub-2"}\n');
      r.write("notes/a.md", `a\n${kind}\n`);
      const b = r.batch({ seq: 1, time: new Date("2026-12-08T11:00:00Z"), trailers: [
        ["Mac-Held", `${label} employer-term`], ["Mac-Quarantined", `${label} scanner`], ["Mac-Torn", `${label} torn`], ["Mac-Released", label],
      ] });
      const res = await tick(r.cfg);
      expect([kind, res.result]).toEqual([kind, "applied batch 1"]);
      expect(r.show("main", "notes/a.md")).toBe(`a\n${kind}\n`);
      expect(readFileSync(outside, "utf8")).toBe("outside\n");
      expect(readFileSync(abs, "utf8")).toBe("abs\n");
      expect(existsSync(join(r.hub, ".git", "config"))).toBe(true);
      expect(readFileSync(join(r.hub, "MEMORY", "HUB", "probe.json"), "utf8")).toBe('{"nonce":"hub-2"}\n');
      expect(r.show("main", "notes/b.md")).toBe("b\n");
      // Nothing was kept from the batch, so it is a clean parent, and nothing was released.
      expect(parentsOfMain(r)).toEqual([expect.any(String), b]);
      expect(loadState(r.cfg).released).toEqual([]);
      const rows = readFileSync(join(r.state, "keeper.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
      expect(rows.some((x) => x.held_values_refused === 3)).toBe(true);
    }
  }, T);
});

describe("a hub release names the content it was shown (review of 709576c, MEDIUM)", () => {
  test("each content hold records its blob; a release must name that blob or its hold id, and is refused when the newest batch differs or changed while waiting", async () => {
    const releaseOnHub = km.releaseOnHub as HubReleaseFn;
    const holdId = km.holdId as ((p: string, b: string) => string) | undefined;
    expect(typeof holdId).toBe("function");
    const r = rig();
    const path = "notes/a.md";
    r.write(path, `a\nmet the ${TERM} team\n`);
    r.batch({ seq: 1, time: new Date("2026-12-08T11:00:00Z") });
    await tick(r.cfg);
    const b1 = sh(r.hub, ["rev-parse", `refs/remotes/origin/mac-outbox:${path}`]);
    expect((loadState(r.cfg) as unknown as { heldContent: unknown[] }).heldContent).toEqual([{ path, rule: "employer-term", blob: b1, hold: holdId!(path, b1) }]);
    // The record's status.json, which the window checks key by key, carries no blob.
    expect(status(r).holds).toEqual([{ path, rule: "employer-term" }]);
    // No blob, a wrong blob, or an unknown hold id releases nothing.
    expect(releaseOnHub(r.cfg, path, "t").ok).toBe(false);
    expect(releaseOnHub(r.cfg, path, "t", new Date(), { blob: "0".repeat(40) }).ok).toBe(false);
    expect(releaseOnHub(r.cfg, holdId!(path, "0".repeat(40)), "t").ok).toBe(false);
    // A newer batch swaps the content after the hold was shown: the shown blob no longer matches the outbox.
    r.write(path, `a\nmet the ${TERM} team\nand more\n`);
    r.batch({ seq: 2, time: new Date("2026-12-08T11:05:00Z") });
    sh(r.hub, ["fetch", "-q", "origin"]);
    expect(releaseOnHub(r.cfg, path, "t", new Date(), { blob: b1 }).ok).toBe(false);
    expect(releaseOnHub(r.cfg, holdId!(path, b1), "t").ok).toBe(false);
    expect(loadState(r.cfg).released).toEqual([]);
    // The tick shows the new hold; a release whose blob changed while it waited for the lock is refused.
    await tick(r.cfg);
    const b2 = sh(r.hub, ["rev-parse", `refs/remotes/origin/mac-outbox:${path}`]);
    expect(releaseOnHub(r.cfg, path, "t", new Date(), { blob: b2, seenBlob: b1 }).ok).toBe(false);
    // The hold id shown releases exactly that content, and the next batch ships it.
    expect(releaseOnHub(r.cfg, holdId!(path, b2), "t", new Date(), { seenBlob: b2 }).ok).toBe(true);
    expect(loadState(r.cfg).released).toEqual([expect.objectContaining({ path, blob: b2, by: "t" })]);
    r.batch({ seq: 3, time: new Date("2026-12-08T11:10:00Z") });
    expect((await tick(r.cfg)).result).toBe("applied batch 3");
    expect(r.show("main", path)).toBe(`a\nmet the ${TERM} team\nand more\n`);
  }, T);
});

// ── Review of fdbe4bf (round five) ─────────────────────────────────────────────────────────────────────────────
// Each test fails on fdbe4bf.

describe("one hostile batch never stalls the keeper (review of fdbe4bf)", () => {
  test("a held path git accepts (git~2) is held, not thrown on; a trailer naming ../x is refused as a label; this and later ticks apply the next good batch", async () => {
    const refusal = km.batchPathRefusal as (p: string) => string | null;
    // The same names git's own check refuses, no more: git~1 is the 8.3 name of .git, git~2 and .git~1 are not.
    expect(refusal("notes/GIT~1/x")).not.toBeNull();
    expect(refusal("notes/git~2/a.md")).toBeNull();
    expect(refusal("notes/.git~1/a.md")).toBeNull();
    const r = rig();
    r.write("notes/git~2/a.md", `x\nmet the ${TERM} team\n`);
    r.write("notes/b.md", "b\n");
    r.batch({ seq: 1, time: new Date("2026-12-08T11:00:00Z"), trailers: [["Mac-Held", "../x employer-term"]] });
    expect((await tick(r.cfg)).result).toBe("applied batch 1");
    expect(r.show("main", "notes/git~2/a.md")).toBeNull();
    expect(r.show("main", "notes/b.md")).toBe("b\n");
    expect(loadState(r.cfg).holds).toContainEqual({ path: "notes/git~2/a.md", rule: "employer-term" });
    expect((await tick(r.cfg)).result).not.toMatch(/^failed/);
    r.write("notes/c.md", "c\n");
    r.batch({ seq: 2, time: new Date("2026-12-08T11:05:00Z") });
    expect((await tick(r.cfg)).result).toBe("applied batch 2");
    expect(r.show("main", "notes/c.md")).toBe("c\n");
    expect(loadState(r.cfg).refused).toEqual([]);
  }, T);
});

describe("a hold id is the full digest, and a release matching two holds releases nothing (review of fdbe4bf)", () => {
  test("hold ids carry all 64 hex; a short id, or one matching more than one hold, is refused", async () => {
    const releaseOnHub = km.releaseOnHub as HubReleaseFn;
    const holdId = km.holdId as (p: string, b: string) => string;
    const path = "notes/a.md", blob = "1".repeat(40);
    expect(holdId(path, blob)).toMatch(/^hold-id:[0-9a-f]{64}$/);
    const r = rig();
    r.write(path, `a\nmet the ${TERM} team\n`);
    r.batch({ seq: 1, time: new Date("2026-12-08T11:00:00Z") });
    await tick(r.cfg);
    const b1 = sh(r.hub, ["rev-parse", `refs/remotes/origin/mac-outbox:${path}`]);
    const id = holdId(path, b1);
    // A prefix of the id is not an id.
    expect(releaseOnHub(r.cfg, id.slice(0, "hold-id:".length + 12), "t").ok).toBe(false);
    // Two holds the same name matches: nothing is released, by id or by path and blob.
    const st = JSON.parse(readFileSync(join(r.state, "keeper.json"), "utf8"));
    st.heldContent = [{ path, rule: "employer-term", blob: b1, hold: id }, { path, rule: "held", blob: b1, hold: id }];
    writeFileSync(join(r.state, "keeper.json"), JSON.stringify(st));
    expect(releaseOnHub(r.cfg, id, "t").ok).toBe(false);
    expect(releaseOnHub(r.cfg, path, "t", new Date(), { blob: b1 }).ok).toBe(false);
    expect(loadState(r.cfg).released).toEqual([]);
    // With one hold again, the full id releases it.
    st.heldContent = [{ path, rule: "employer-term", blob: b1, hold: id }];
    writeFileSync(join(r.state, "keeper.json"), JSON.stringify(st));
    expect(releaseOnHub(r.cfg, id, "t").ok).toBe(true);
  }, T);
});
