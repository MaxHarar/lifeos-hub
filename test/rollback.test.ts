/**
 * rollback.test.ts: the security review findings of 2026-12-08 in the rollback and its helpers.
 *
 * M5  R3 revokes only a key that matches the recorded id, title, write access and fingerprint, and holds only when
 *     GitHub then lists no write-enabled deploy key (so the Mac backup job is never a second writer).
 * L3  the repo is read from the remote URL in use, and a 404 that is "gone" is told apart from "private".
 * L4  every rollback fetch checks the objects it receives, as the window's fetch does.
 * L5  the hub's write alias is one marked block in ~/.ssh/config, edited idempotently and read back.
 *
 * GitHub is a stand-in (an injected `gh`), the hub is a stand-in (an injected `ssh`), and every ssh config is a
 * scratch file. Nothing here reaches GitHub, the hub or the real ~/.ssh/config.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type DeployKey, type Gh, listDeployKeys, matchWriteKey, revokeWriteKey, sshFingerprint } from "../memory/deploykey";
import { FETCH_CHECKS_SH, slugFromUrl } from "../memory/git";
import { type Ctx, EXIT_PENDING, profile, readPending, recordSlug, runSteps, STEPS, stepsToRun, type StepResult } from "../memory/rollback";
import { addAlias, aliasBlock, editConfig, hubConfigIo, removeAlias } from "../memory/sshconfig";

const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const scratch = (p: string) => { const d = mkdtempSync(join(tmpdir(), p)); dirs.push(d); return d; };
const sh = (cwd: string, args: string[]) => spawnSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" });

/** A well-formed ed25519 public key line with random key bytes (no private half exists). */
function pubKey(comment = "test"): string {
  const t = Buffer.from("ssh-ed25519"), k = randomBytes(32), len = (n: number) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
  return `ssh-ed25519 ${Buffer.concat([len(t.length), t, len(k.length), k]).toString("base64")} ${comment}`;
}

/** A stand-in for GitHub's deploy key API for one repo. DELETE removes the key unless `deleteIgnored`. */
function fakeGitHub(slug: string, keys: DeployKey[], o: { deleteIgnored?: boolean; listFails?: boolean } = {}) {
  const calls: string[][] = [];
  const gh: Gh = (a) => {
    calls.push(a);
    if (a.join(" ") === `api --paginate repos/${slug}/keys`) return o.listFails ? { ok: false, out: "", err: "HTTP 502" } : { ok: true, out: JSON.stringify(keys), err: "" };
    const del = /^repos\/([^/]+\/[^/]+)\/keys\/(\d+)$/.exec(a[3] ?? "");
    if (a[0] === "api" && a[1] === "-X" && a[2] === "DELETE" && del && del[1] === slug) {
      const i = keys.findIndex((k) => k.id === Number(del[2]));
      if (i < 0) return { ok: false, out: "", err: "HTTP 404" };
      if (!o.deleteIgnored) keys.splice(i, 1);
      return { ok: true, out: "", err: "" };
    }
    return { ok: false, out: "", err: `unexpected gh ${a.join(" ")}` };
  };
  const deletes = () => calls.filter((c) => c[2] === "DELETE").map((c) => c[3]);
  return { gh, calls, keys, deletes };
}

const SLUG = "owner-x/memory-x";
const HUB_KEY = pubKey("hub-write"), READ_KEY = pubKey("hub-read"), OTHER_KEY = pubKey("someone");
const hubKey = (over: Partial<DeployKey> = {}): DeployKey => ({ id: 101, title: "hub-write-memory", key: HUB_KEY, read_only: false, ...over });
const readKey: DeployKey = { id: 7, title: "hub-read-memory", key: READ_KEY, read_only: true };

/** A Mac repo whose origin names the repo, and a Ctx with stand-in hub and GitHub. */
function r3ctx(o: { gh: Gh; cutover?: Ctx["cutover"]; hubUp?: boolean; hubPushUrl?: string; pub?: string | null; origin?: string; dry?: boolean }) {
  const repo = scratch("hub-r3-");
  sh(repo, ["init", "-q", "-b", "main"]);
  sh(repo, ["remote", "add", "origin", o.origin ?? `git@github.com:${SLUG}.git`]);
  const sent: string[] = [];
  const c: Ctx = {
    p: { ...profile("real"), macRepo: repo, windowState: join(repo, "state") }, dry: !!o.dry, stamp: "t", log: () => {}, r3ok: false,
    hubUp: () => o.hubUp ?? true,
    ssh: (script) => {
      sent.push(script);
      if (script.includes("remote get-url --push origin")) return { ok: true, out: o.hubPushUrl ?? `gh-alias-rw:${SLUG}.git`, err: "", code: 0 };
      if (script.startsWith("cat ") && script.endsWith(".pub")) return o.pub === null ? { ok: false, out: "", err: "No such file", code: 1 } : { ok: true, out: o.pub ?? HUB_KEY, err: "", code: 0 };
      return { ok: false, out: "", err: "unexpected", code: 1 };
    },
    gh: o.gh,
    cutover: o.cutover ?? { keyId: "101", keyTitle: "hub-write-memory", keyFingerprint: sshFingerprint(HUB_KEY)!, repo: SLUG },
  };
  return { c, sent };
}
const R = (id: string) => STEPS.find((s) => s.id === id)!;

describe("deploy keys at GitHub (review M5)", () => {
  test("a fingerprint is the one ssh-keygen prints, and a line that is not an OpenSSH key has none", () => {
    const d = scratch("hub-fp-");
    spawnSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "throwaway", "-f", join(d, "k")]);
    const pub = readFileSync(join(d, "k.pub"), "utf8");
    const keygen = spawnSync("ssh-keygen", ["-l", "-E", "sha256", "-f", join(d, "k.pub")], { encoding: "utf8" }).stdout.split(" ")[1];
    expect(sshFingerprint(pub)).toBe(keygen);
    for (const bad of ["", "ssh-ed25519", "ssh-ed25519 !!!", "ssh-rsa " + pub.split(" ")[1], "hello world"]) expect(sshFingerprint(bad)).toBeNull();
  });

  test("the key list is trusted only when every entry has id, title, key and read_only, across pages", () => {
    const page = (k: unknown[]) => JSON.stringify(k);
    const gh = (out: string): Gh => () => ({ ok: true, out, err: "" });
    const two = listDeployKeys(gh(`${page([hubKey()])}\n${page([readKey])}`), SLUG);
    expect(two.ok && two.keys.map((k) => k.id)).toEqual([101, 7]);
    expect(listDeployKeys(gh(page([{ id: 1, title: "x", read_only: false }])), SLUG).ok).toBe(false);
    expect(listDeployKeys(gh(page([{ id: "1", title: "x", key: HUB_KEY, read_only: false }])), SLUG).ok).toBe(false);
    expect(listDeployKeys(gh("<html>"), SLUG).ok).toBe(false);
    expect(listDeployKeys(gh("[]"), "owner/repo; rm -rf ~").ok).toBe(false);
  });

  test("a key matches only on id, title, write access and fingerprint together", () => {
    const want = { id: "101", title: "hub-write-memory", fingerprint: sshFingerprint(HUB_KEY)! };
    expect(matchWriteKey([hubKey()], want).state).toBe("match");
    expect(matchWriteKey([readKey], want).state).toBe("absent");
    for (const k of [hubKey({ title: "other" }), hubKey({ read_only: true }), hubKey({ key: OTHER_KEY })]) {
      const m = matchWriteKey([k], want);
      expect(m.state).toBe("mismatch");
    }
  });

  test("revoke: a matched key is deleted and the step holds only when no write key is left", () => {
    const g = fakeGitHub(SLUG, [hubKey(), readKey]);
    const r = revokeWriteKey(g.gh, SLUG, { id: "101", title: "hub-write-memory", fingerprint: sshFingerprint(HUB_KEY)! }, false);
    expect(r.ok).toBe(true);
    expect(g.deletes()).toEqual([`repos/${SLUG}/keys/101`]);
    expect(g.keys).toEqual([readKey]);
  });
});

describe("rollback R3 revokes only the hub's write key (review M5)", () => {
  test("the recorded key matches: it is revoked, GitHub lists no write key after, and R6 may restart the backup job", () => {
    const g = fakeGitHub(SLUG, [hubKey(), readKey]);
    const { c } = r3ctx({ gh: g.gh });
    const r = R("R3").run(c);
    expect(r.ok).toBe(true);
    expect(c.r3ok).toBe(true);
    expect(g.deletes()).toEqual([`repos/${SLUG}/keys/101`]);
    expect(r.post).toBe("no write-enabled deploy key is listed");
  });

  test("a wrong id (the key with that id is someone else's) is refused: nothing is deleted, the write key stays named, R6 stays off", () => {
    const g = fakeGitHub(SLUG, [hubKey({ id: 555, title: "hub-write-memory" }), hubKey({ id: 101, title: "ci-deploy", key: OTHER_KEY })]);
    const { c } = r3ctx({ gh: g.gh });
    const r = R("R3").run(c);
    expect(r.ok).toBe(false);
    expect(c.r3ok).toBe(false);
    expect(r.pending).toBe("revoke-key");
    expect(g.deletes()).toEqual([]);
    expect(r.action).toContain("refused to revoke key 101");
    expect(r.action).toContain('title "ci-deploy"');
    expect(r.action).toContain("fingerprint");
    expect(r.post).toContain('555 "hub-write-memory"');
  });

  test("the recorded id is not listed but another write key is: nothing is deleted and the step fails loudly", () => {
    const g = fakeGitHub(SLUG, [hubKey({ id: 999 }), readKey]);
    const { c } = r3ctx({ gh: g.gh });
    const r = R("R3").run(c);
    expect(r.ok).toBe(false);
    expect(g.deletes()).toEqual([]);
    expect(r.post).toBe('WRITE KEY STILL LIVE: 999 "hub-write-memory"');
    expect(c.r3ok).toBe(false);
  });

  test("GitHub accepts the delete but still lists the key: the step fails", () => {
    const g = fakeGitHub(SLUG, [hubKey()], { deleteIgnored: true });
    const { c } = r3ctx({ gh: g.gh });
    const r = R("R3").run(c);
    expect(g.deletes()).toHaveLength(1);
    expect(r.ok).toBe(false);
    expect(r.post).toContain("WRITE KEY STILL LIVE: 101");
  });

  test("no key id recorded: the step holds only if GitHub lists no write key", () => {
    const none = r3ctx({ gh: fakeGitHub(SLUG, [readKey]).gh, cutover: { repo: SLUG } });
    expect(R("R3").run(none.c).ok).toBe(true);
    const g = fakeGitHub(SLUG, [hubKey(), readKey]);
    const live = r3ctx({ gh: g.gh, cutover: { repo: SLUG } });
    const r = R("R3").run(live.c);
    expect(r.ok).toBe(false);
    expect(g.deletes()).toEqual([]);
  });

  test("no fingerprint recorded: the hub's public half is used while it exists; with neither, the key is not touched", () => {
    const g = fakeGitHub(SLUG, [hubKey()]);
    const fromHub = r3ctx({ gh: g.gh, cutover: { keyId: "101", keyTitle: "hub-write-memory", repo: SLUG } });
    expect(R("R3").run(fromHub.c).ok).toBe(true);
    expect(fromHub.sent.some((s) => s.endsWith(".pub"))).toBe(true);
    const g2 = fakeGitHub(SLUG, [hubKey()]);
    const blind = r3ctx({ gh: g2.gh, hubUp: false, cutover: { keyId: "101", keyTitle: "hub-write-memory", repo: SLUG } });
    const r = R("R3").run(blind.c);
    expect(r.ok).toBe(false);
    expect(r.action).toContain("unchecked");
    expect(g2.calls).toEqual([]);
  });

  test("the remotes name different repos (or none): the step refuses before asking GitHub anything", () => {
    for (const o of [{ hubPushUrl: "gh-alias-rw:someone/else.git" }, { origin: "/srv/scratch/repo.git", hubUp: false, cutover: {} as Ctx["cutover"] }]) {
      const g = fakeGitHub(SLUG, [hubKey()]);
      const { c } = r3ctx({ gh: g.gh, ...o });
      const r = R("R3").run(c);
      expect(r.ok).toBe(false);
      expect(g.calls).toEqual([]);
    }
    const { c } = r3ctx({ gh: fakeGitHub(SLUG, []).gh, hubPushUrl: "gh-alias-rw:someone/else.git" });
    expect(recordSlug(c).evidence).toContain("hub push URL someone/else");
  });

  test("a dry run lists and matches but deletes nothing", () => {
    const g = fakeGitHub(SLUG, [hubKey()]);
    const { c } = r3ctx({ gh: g.gh, dry: true });
    const r = R("R3").run(c);
    expect(r.ok).toBe(true);
    expect(r.action).toContain("would revoke key 101");
    expect(g.deletes()).toEqual([]);
  });

  test("the rehearsal profile has no write key and asks GitHub nothing", () => {
    const g = fakeGitHub(SLUG, []);
    const { c } = r3ctx({ gh: g.gh });
    c.p = { ...c.p, writeKey: null, writeAlias: null };
    expect(R("R3").run(c).ok).toBe(true);
    expect(g.calls).toEqual([]);
  });
});

describe("repo names from remote URLs (review L3)", () => {
  test("GitHub URLs in every form name owner/repo; paths and other hosts' URLs name none", () => {
    const cases: Array<[string, string | null]> = [
      ["git@github.com:o/r.git", "o/r"], ["git@github.com:o/r", "o/r"], ["gh-lifeos-memory-rw:o/r.git", "o/r"],
      ["ssh://git@github.com/o/r.git", "o/r"], ["https://github.com/o/r", "o/r"], ["https://github.com/o/r.git/", "o/r"],
      ["/home/hub/m2-rehearsal/github.git", null], ["./x/y", null], ["https://gitlab.com/o/r.git", null], ["git@github.com:o/r/x.git", null],
      ["git@github.com:o/r;rm.git", null], ["", null],
    ];
    for (const [url, slug] of cases) expect([url, slugFromUrl(url)]).toEqual([url, slug]);
  });
});

describe("rollback fetches check objects (review L4)", () => {
  /** A bare repo whose main holds a tree entry named `.GIT`, which git's fsck calls hasDotgit. */
  function hostileRemote() {
    const root = scratch("hub-l4-");
    const bare = join(root, "gh.git"), mac = join(root, "mac");
    sh(root, ["init", "-q", "--bare", "-b", "main", bare]);
    sh(root, ["clone", "-q", bare, mac]);
    writeFileSync(join(mac, "a.md"), "a\n");
    sh(mac, ["add", "-A"]); sh(mac, ["commit", "-qm", "seed"]); sh(mac, ["push", "-q", "origin", "HEAD:refs/heads/main"]);
    const blob = spawnSync("git", ["hash-object", "-w", "--stdin"], { cwd: bare, input: "x", encoding: "utf8" }).stdout.trim();
    const tree = spawnSync("git", ["mktree"], { cwd: bare, input: `100644 blob ${blob}\t.GIT\n`, encoding: "utf8" }).stdout.trim();
    const parent = sh(bare, ["rev-parse", "main"]).stdout.trim();
    const bad = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "commit-tree", tree, "-p", parent, "-m", "hostile"], { cwd: bare, encoding: "utf8" }).stdout.trim();
    sh(bare, ["update-ref", "refs/heads/main", bad]);
    return { mac, bad };
  }

  test("R5's fetch refuses a record holding a .GIT entry; the same fetch without the checks would have taken it", () => {
    const h = hostileRemote();
    const plain = scratch("hub-l4-plain-");
    sh(plain, ["clone", "-q", join(h.mac, "..", "gh.git"), "c"]);
    expect(sh(join(plain, "c"), ["rev-parse", "origin/main"]).stdout.trim()).toBe(h.bad);
    const { c } = r3ctx({ gh: fakeGitHub(SLUG, []).gh });
    c.p = { ...c.p, macRepo: h.mac };
    expect(() => R("R5").run(c)).toThrow(/fetch failed/);
    expect(sh(h.mac, ["rev-parse", "origin/main"]).stdout.trim()).not.toBe(h.bad);
  });

  test("R4's hub script and the rehearsal pull unit fetch with the same checks", async () => {
    const scripts: string[] = [];
    const { c } = r3ctx({ gh: fakeGitHub(SLUG, []).gh });
    c.p = { ...profile("rehearsal"), macRepo: c.p.macRepo };
    c.ssh = (s) => { scripts.push(s); return { ok: true, out: "mirror equals the record\nmode m1", err: "", code: 0 }; };
    expect(R("R4").run(c).ok).toBe(true);
    expect(scripts.at(-1)).toContain(`-c core.hooksPath=/dev/null ${FETCH_CHECKS_SH} fetch -q origin`);
    const { rehearsalPullUnit } = await import("../memory/rollback");
    expect(rehearsalPullUnit()).toContain(`${FETCH_CHECKS_SH} -C %h/m2-rehearsal/record pull -q --ff-only`);
    const { pullUnit } = await import("../deploy/deploy");
    for (const m of ["m1", "m2"] as const) for (const line of pullUnit(m).split("\n").filter((l) => l.startsWith("ExecStart=") && l.includes(" pull "))) expect(line).toContain(FETCH_CHECKS_SH);
    const { cutoverScript } = await import("../memory/install-hub");
    expect(cutoverScript("mac-1", "unit")).toContain(`${FETCH_CHECKS_SH} fetch -q origin`);
  });
});

describe("the hub's write alias in ~/.ssh/config (review L5)", () => {
  const A = "gh-memory-rw", K = "~/.ssh/id_memory_rw";
  const legacy = `Host ${A}\n  HostName github.com\n  User git\n  IdentityFile ${K}\n  IdentitiesOnly yes\n`;
  const others = "Host other\n  HostName example.com\n\n# a comment the old awk dropped\nMatch host x\n  User y\n";

  test("adding is idempotent, keeps a newline-less file intact, and is exactly one marked block", () => {
    const once = addAlias("Host other\n  HostName example.com", A, K);
    expect(once.ok).toBe(true);
    expect(once.text).toBe(`Host other\n  HostName example.com\n\n${aliasBlock(A, K).join("\n")}\n`);
    const twice = addAlias(once.text, A, K);
    expect(twice).toEqual({ ok: true, text: once.text, detail: `${A} already present` });
    expect(addAlias("", A, K).text).toBe(`${aliasBlock(A, K).join("\n")}\n`);
    expect(addAlias(legacy, A, K).text).toBe(legacy);
  });

  test("removing takes only our block (or the exact legacy stanza) and leaves everything else byte for byte", () => {
    const withBlock = addAlias(others, A, K).text;
    expect(removeAlias(withBlock, A, K).text).toBe(others);
    // The legacy stanza sat between other entries; the old awk rewrite would also have dropped the comment and Match.
    const mixed = `Host first\n  User a\n${legacy}# a comment the old awk dropped\nMatch host x\n  User y\n`;
    expect(removeAlias(mixed, A, K).text).toBe("Host first\n  User a\n# a comment the old awk dropped\nMatch host x\n  User y\n");
    const awk = spawnSync("awk", [`BEGIN{skip=0} /^Host /{skip=($2=="${A}")} !skip`], { input: mixed, encoding: "utf8" }).stdout;
    expect(awk).not.toContain("Match host x");
    expect(removeAlias(others, A, K)).toEqual({ ok: true, text: others, detail: `${A} already absent` });
  });

  test("a block edited by hand, broken markers, or another Host line naming the alias are refused unchanged", () => {
    const block = aliasBlock(A, K);
    const edited = [...block.slice(0, 3), "  User someone", ...block.slice(4)].join("\n");
    const cases = [edited, block.slice(0, -1).join("\n") + "\nHost tail\n", `${block.join("\n")}\n${block.join("\n")}\n`, `Host ${A} extra\n  User x\n`];
    for (const text of cases) {
      for (const e of [removeAlias(text, A, K), addAlias(text, A, K)]) { expect(e.ok).toBe(false); expect(e.text).toBe(text); }
    }
    expect(addAlias("", "bad alias", K).ok).toBe(false);
  });

  test("the hub's file is written whole through base64 and read back; a write that does not stick fails the edit", () => {
    const d = scratch("hub-sshcfg-");
    const file = join(d, "ssh", "config");
    const local = (script: string) => { const r = spawnSync("bash", ["-s"], { input: script, encoding: "utf8" }); return { ok: r.status === 0, out: (r.stdout ?? "").trim() }; };
    const io = hubConfigIo(local, file);
    expect(io.read()).toBe("");
    const tricky = "Host other\n  ProxyCommand sh -c 'echo $HOME `id` \"x\"'\n  User 'q'"; // no trailing newline
    expect(io.write(tricky)).toBe(true);
    expect(readFileSync(file, "utf8")).toBe(tricky);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const add = editConfig(io, (t) => addAlias(t, A, K), 1, A);
    expect(add.ok).toBe(true);
    expect(readFileSync(file, "utf8")).toBe(`${tricky}\n\n${aliasBlock(A, K).join("\n")}\n`);
    expect(editConfig(io, (t) => addAlias(t, A, K), 1, A).detail).toContain("already present");
    const rm = editConfig(io, (t) => removeAlias(t, A, K), 0, A);
    expect(rm.ok).toBe(true);
    expect(readFileSync(file, "utf8")).toBe(`${tricky}\n`);
    const lost = editConfig({ read: () => "", write: () => true }, (t) => addAlias(t, A, K), 1, A);
    expect(lost.ok).toBe(false);
    expect(lost.detail).toContain("read back differs");
    expect(() => hubConfigIo(local, "~/.ssh/config; rm -rf ~")).toThrow(/refusing/);
  });

  test("R4 stops before its hub script when the alias cannot be removed safely", () => {
    const { c } = r3ctx({ gh: fakeGitHub(SLUG, []).gh });
    const sent: string[] = [];
    const stray = Buffer.from(`Host ${c.p.writeAlias} extra\n  User x\n`).toString("base64");
    c.ssh = (s) => { sent.push(s); return s.includes("b64:") ? { ok: true, out: `b64:${stray}`, err: "", code: 0 } : { ok: true, out: "", err: "", code: 0 }; };
    const r = R("R4").run(c);
    expect(r.ok).toBe(false);
    expect(r.post).toContain("another Host line");
    expect(sent.some((s) => s.includes("memory.lock"))).toBe(false);
  });
});


describe("rollback's pending file (review: undo fail-open 1 and 2)", () => {
  const ALL = STEPS.map((s) => s.id);
  /** Stub steps with the real ids; each records what the pending file said while it ran. */
  function stubs(outcome: Record<string, Partial<StepResult>> = {}) {
    const seen: Record<string, string[] | null> = {}, ran: string[] = [];
    let file = "";
    const steps = ALL.map((id) => ({ id, run: (): StepResult => { ran.push(id); seen[id] = JSON.parse(readFileSync(file, "utf8")).pending; return { id, pre: "", action: "stub", post: "", ok: true, ...outcome[id] }; } }));
    const ctx = (dir: string, dry = false) => { file = join(dir, "rollback-pending.json"); return { dry, stamp: "T", log: () => {} } as unknown as Ctx; };
    return { steps, seen, ran, ctx, file: () => file };
  }

  test("the file lists every step before the first one runs and drops each as it holds, so a run killed part way leaves the rest pending", () => {
    const dir = scratch("pend-"), s = stubs();
    const r = runSteps(s.ctx(dir), { resume: false, pendingFile: join(dir, "rollback-pending.json"), logFile: "/l", steps: s.steps });
    expect(s.seen.R1).toEqual(ALL);
    expect(s.seen.R4).toEqual(ALL.slice(3));
    expect(r).toEqual({ failed: 0, left: [], code: 0, summary: "every step held; pending: none; log /l" });
    expect(JSON.parse(readFileSync(s.file(), "utf8"))).toMatchObject({ loop: "done", pending: [] });
    // Had the run died inside R4, a resume reads exactly what the file held then: R4 to R8, plus R3 and R5 always.
    writeFileSync(s.file(), JSON.stringify({ loop: "running", pending: s.seen.R4 }));
    expect(stepsToRun(true, readPending(s.file()))).toEqual(["R3", "R4", "R5", "R6", "R7", "R8"]);
  });

  test("a step left pending exits EXIT_PENDING with the step named; a failed step exits 1 and stays pending", () => {
    const dir = scratch("pend-");
    const a = stubs({ R2: { pending: "resume-hub" } });
    expect(runSteps(a.ctx(dir), { resume: false, pendingFile: join(dir, "rollback-pending.json"), logFile: "/l", steps: a.steps })).toMatchObject({ failed: 0, code: EXIT_PENDING, summary: "every step held; pending: R2; log /l" });
    const b = stubs({ R3: { ok: false } });
    expect(runSteps(b.ctx(dir), { resume: false, pendingFile: join(dir, "rollback-pending.json"), logFile: "/l", steps: b.steps })).toMatchObject({ failed: 1, code: 1, left: ["R3"] });
    expect(EXIT_PENDING).not.toBe(0);
    expect(EXIT_PENDING).not.toBe(1);
  });

  test("--resume treats a missing, unreadable, old-form or unknown-step pending file as every step pending", () => {
    const dir = scratch("pend-"), f = join(dir, "rollback-pending.json");
    expect(readPending(f)).toBeNull();
    for (const bad of ["{not json", "[]", '["R3"]', '{"pending":["R9"]}', '{"pending":"R3"}', "null"]) {
      writeFileSync(f, bad);
      expect(readPending(f)).toBeNull();
      const s = stubs();
      runSteps(s.ctx(dir), { resume: true, pendingFile: f, logFile: "/l", steps: s.steps });
      expect(s.ran).toEqual(ALL);
    }
    writeFileSync(f, JSON.stringify({ loop: "done", pending: ["R6"] }));
    const s = stubs();
    runSteps(s.ctx(dir), { resume: true, pendingFile: f, logFile: "/l", steps: s.steps });
    // R3 always runs on a resume: R6 restarts the backup job only on this run's own proof that no write key is live.
    expect(s.ran).toEqual(["R3", "R5", "R6"]);
  });

  test("a dry run never writes the pending file", () => {
    const dir = scratch("pend-"), s = stubs();
    const r = runSteps(s.ctx(dir, true), { resume: false, pendingFile: join(dir, "rollback-pending.json"), logFile: "/l", steps: s.steps });
    // Each stub's read of the file throws (caught as a failed step), because a dry run does not write it.
    expect(r.failed).toBe(STEPS.length);
    expect(readPending(join(dir, "rollback-pending.json"))).toBeNull();
  });
});
