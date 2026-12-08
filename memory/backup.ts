#!/usr/bin/env bun
/**
 * backup.ts: the verified backup that must exist before anything changes where memory is written (ISC-220, G1).
 *
 *   bun memory/backup.ts create [--floor-gib N]   snapshot ref, bundle of every ref, non-git note
 *   bun memory/backup.ts verify [--max-age-h H]   check the newest backup: folder mode, bundle, snapshot head, note, age
 *
 * create, in order (design 6, Stage C):
 *   1. free space first: the bundle needs about the object store plus 1 GiB, and the disk must stay above the floor;
 *   2. `refs/backup/pre-m2`: a commit of the whole trackable working tree, made with a temp index and commit-tree
 *      with HEAD as parent, so the real index and HEAD are untouched (an earlier value is kept under
 *      `refs/backup/pre-m2-prev-<stamp>`, never dropped);
 *   3. `git bundle create ~/LifeOS-Backups/m2-<stamp>/user-<stamp>.bundle --all` (folder 0700, file 0600);
 *   4. `git bundle verify`, and the bundle's heads must hold `refs/backup/pre-m2` at the ref's current id;
 *   5. the note: size, file count and newest change of every untracked durable folder, names of folders only,
 *      plus the bundle's SHA-256. No file is opened for reading except the bundle (for its hash).
 * Nothing under the USER tree is moved, changed or deleted.
 * EXIT: 0 ok · 1 a check failed · 2 usage
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, createReadStream, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { commitTree, git, type GitOptions, must, revParse } from "./git";

export const SNAPSHOT_REF = "refs/backup/pre-m2";
/** Untracked durable content the note describes (design 6 step 5). */
export const UNTRACKED = ["MEMORY/WORK", "MEMORY/LEARNING", "MEMORY/OBSERVABILITY", "MEMORY/STATE", "MEMORY/VOICE", "MEMORY/SECURITY", "HEALTH/DATA", "HEALTH/current.json", "CACHE", "MEMORY/FITNESS/garmin-tokens", "CONFIG/CREDENTIALS"];
export const DEFAULT_FLOOR_GIB = 5;
const GIB = 1024 ** 3;

export interface BackupOptions { repo: string; dest: string; floorGib: number; now?: Date; freeBytes?: () => number }

const stampOf = (d: Date) => d.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");

/** Free bytes on the volume holding path, or NaN when df fails or its answer is not a count (callers refuse NaN). */
export function freeBytes(path: string): number {
  const r = spawnSync("df", ["-k", path], { encoding: "utf8", timeout: 30_000 });
  if (r.status !== 0) return NaN;
  const field = ((r.stdout ?? "").trim().split("\n").at(-1) ?? "").split(/\s+/)[3] ?? "";
  return /^\d+$/.test(field) ? Number(field) * 1024 : NaN;
}

/** Size, count and newest change of a folder or file, without following links and without reading any file. */
export function describe(path: string): { exists: boolean; bytes: number; files: number; newest: string | null } {
  if (!existsSync(path)) return { exists: false, bytes: 0, files: 0, newest: null };
  let bytes = 0, files = 0, newest = 0;
  const walk = (p: string) => {
    let st; try { st = lstatSync(p); } catch { return; }
    if (st.isSymbolicLink()) return;
    if (st.isDirectory()) { let names: string[] = []; try { names = readdirSync(p); } catch { return; } for (const n of names) walk(join(p, n)); return; }
    if (st.isFile()) { bytes += st.size; files++; newest = Math.max(newest, st.mtimeMs); }
  };
  walk(path);
  return { exists: true, bytes, files, newest: newest ? new Date(newest).toISOString() : null };
}

async function sha256File(path: string): Promise<string> {
  const h = createHash("sha256");
  await new Promise<void>((res, rej) => createReadStream(path).on("data", (c) => h.update(c)).on("end", () => res()).on("error", rej));
  return h.digest("hex");
}

function objectBytes(repo: string): number {
  const gitDir = must(["rev-parse", "--absolute-git-dir"], { cwd: repo }).trim();
  return describe(join(gitDir, "objects")).bytes;
}

export async function create(b: BackupOptions): Promise<{ ok: boolean; dir?: string; lines: string[] }> {
  const lines: string[] = [];
  const now = b.now ?? new Date();
  const o: GitOptions = { cwd: b.repo };
  const need = objectBytes(b.repo) + GIB, free = (b.freeBytes ?? (() => freeBytes(homedir())))();
  // An unreadable free-space answer refuses, as a short one does (review L2): NaN would pass the comparison below.
  if (!Number.isFinite(free) || free < 0) return { ok: false, lines: [`free space could not be read (${String(free)}); nothing made`] };
  if (free - need < b.floorGib * GIB) return { ok: false, lines: [`free space: ${(free / GIB).toFixed(1)} GiB, the bundle needs about ${(need / GIB).toFixed(1)} GiB, and ${b.floorGib} GiB must stay free; nothing made`] };
  lines.push(`free space: ${(free / GIB).toFixed(1)} GiB; needs about ${(need / GIB).toFixed(1)} GiB; floor ${b.floorGib} GiB`);

  // 2. The snapshot of the working tree, with a temp index.
  const head = revParse("HEAD", o);
  if (!head) return { ok: false, lines: [...lines, "the repo has no HEAD"] };
  const tmp = mkdtempSync(join(tmpdir(), "hub-backup-"));
  let snap: string;
  try {
    const io: GitOptions = { cwd: b.repo, env: { GIT_INDEX_FILE: join(tmp, "index") } };
    must(["read-tree", head], io, "read-tree");
    must(["add", "-A", "--", "."], io, "add -A (temp index)");
    const tree = must(["write-tree"], io, "write-tree").trim();
    snap = commitTree(tree, [head], `backup: the Mac working tree before memory milestone 2 (${now.toISOString()})\n`, { ...o, who: { name: "LifeOS M2 backup", email: "backup@mac.invalid" } });
  } finally { rmSync(tmp, { recursive: true, force: true }); }
  const prev = revParse(SNAPSHOT_REF, o);
  if (prev && prev !== snap) must(["update-ref", `${SNAPSHOT_REF}-prev-${stampOf(now)}`, prev], o, "keep the previous snapshot ref");
  must(["update-ref", "-m", "memory m2 backup", SNAPSHOT_REF, snap], o, "update-ref");
  lines.push(`${SNAPSHOT_REF} = ${snap}`);

  // 3. The bundle.
  const stamp = stampOf(now);
  mkdirSync(b.dest, { recursive: true, mode: 0o700 });
  chmodSync(b.dest, 0o700);
  const dir = join(b.dest, `m2-${stamp}`);
  mkdirSync(dir, { mode: 0o700 });
  chmodSync(dir, 0o700);
  const bundle = join(dir, `user-${stamp}.bundle`);
  const bc = git(["bundle", "create", "-q", bundle, "--all"], { ...o, timeoutMs: 1_800_000 });
  if (!bc.ok) return { ok: false, dir, lines: [...lines, `git bundle create failed: ${bc.err.trim().split("\n").at(-1)}`] };
  chmodSync(bundle, 0o600);

  // 5. The note.
  const folders = Object.fromEntries(UNTRACKED.map((p) => [p, describe(join(b.repo, p))]));
  const note = { made: now.toISOString(), repo_head: head, snapshot_ref: SNAPSHOT_REF, snapshot: snap, bundle: bundle.split("/").at(-1), bundle_sha256: await sha256File(bundle), bundle_bytes: statSync(bundle).size, untracked: folders };
  writeFileSync(join(dir, "note.json"), JSON.stringify(note, null, 2) + "\n", { mode: 0o600 });
  lines.push(`bundle: ${bundle} (${(note.bundle_bytes / 1024 ** 2).toFixed(1)} MiB)`);

  const v = verify({ repo: b.repo, dest: b.dest, maxAgeH: 2, now });
  return { ok: v.ok, dir, lines: [...lines, ...v.lines] };
}

/** The newest m2-* backup under dest, checked line by line (G1). */
export function verify(v: { repo: string; dest: string; maxAgeH: number; now?: Date }): { ok: boolean; lines: string[]; dir?: string } {
  const lines: string[] = [];
  let ok = true;
  const check = (cond: boolean, line: string) => { lines.push(`${cond ? "ok  " : "FAIL"} ${line}`); if (!cond) ok = false; };
  const dirs = existsSync(v.dest) ? readdirSync(v.dest).filter((n) => /^m2-\d{8}T\d{6}Z$/.test(n)).sort() : [];
  if (!dirs.length) return { ok: false, lines: [`FAIL no m2-<stamp> backup under ${v.dest}`] };
  const dir = join(v.dest, dirs.at(-1)!);
  check((statSync(dir).mode & 0o777) === 0o700, `folder ${dir} is mode 0700`);
  const notePath = join(dir, "note.json");
  check(existsSync(notePath), "the note is present");
  if (!existsSync(notePath)) return { ok: false, lines, dir };
  const note = JSON.parse(readFileSync(notePath, "utf8"));
  const bundle = join(dir, note.bundle);
  check(existsSync(bundle) && (statSync(bundle).mode & 0o777) === 0o600, "the bundle is present at mode 0600");
  const o: GitOptions = { cwd: v.repo };
  const bv = git(["bundle", "verify", "-q", bundle], { ...o, timeoutMs: 1_800_000 });
  check(bv.ok, "git bundle verify passes");
  const heads = git(["bundle", "list-heads", bundle, SNAPSHOT_REF], o).out.trim().split(/\s+/)[0] ?? "";
  const current = revParse(SNAPSHOT_REF, o);
  check(!!current && heads === current, `the bundle's heads hold ${SNAPSHOT_REF} at its current id (${(current ?? "absent").slice(0, 12)})`);
  check(UNTRACKED.every((p) => p in (note.untracked ?? {})), "the note lists every untracked durable folder");
  const ageH = ((v.now ?? new Date()).getTime() - Date.parse(note.made)) / 3_600_000;
  check(ageH >= 0 && ageH < v.maxAgeH, `made ${ageH.toFixed(2)} h ago (limit ${v.maxAgeH} h)`);
  check(!dir.includes("/.claude/jobs/") && !dir.includes(`${join(v.repo)}/`), "outside harness scratch and outside the USER tree");
  return { ok, lines, dir };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const flag = (n: string, d: number) => { const i = args.indexOf(n); return i >= 0 ? Number(args[i + 1]) : d; };
  const repo = process.env.LIFEOS_USER_DIR ?? join(dirname(import.meta.path), "..", "..");
  const dest = process.env.LIFEOS_M2_BACKUPS ?? join(homedir(), "LifeOS-Backups");
  if (args[0] === "create") {
    const r = await create({ repo, dest, floorGib: flag("--floor-gib", DEFAULT_FLOOR_GIB) });
    for (const l of r.lines) console.log(l);
    process.exit(r.ok ? 0 : 1);
  } else if (args[0] === "verify") {
    const r = verify({ repo, dest, maxAgeH: flag("--max-age-h", 2) });
    for (const l of r.lines) console.log(l);
    process.exit(r.ok ? 0 : 1);
  } else { console.error("usage: backup.ts create [--floor-gib N] | verify [--max-age-h H]"); process.exit(2); }
}
