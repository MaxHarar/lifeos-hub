/**
 * The pre-cutover backup refuses when free space cannot be read (security review L2, 2026-12-08). Before the fix,
 * freeBytes returned NaN when df failed, and `NaN - need < floor` is false, so the check passed.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { create, freeBytes } from "../memory/backup";

const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
const scratch = () => { const d = mkdtempSync(join(tmpdir(), "backup-space-")); dirs.push(d); return d; };

describe("backup free-space check (review L2)", () => {
  test("df failing gives NaN, and a readable volume gives a finite count", () => {
    expect(freeBytes(join(scratch(), "no", "such", "path"))).toBeNaN();
    expect(Number.isFinite(freeBytes(tmpdir()))).toBe(true);
  });

  test("an unreadable or non-finite free-space answer refuses and makes nothing", async () => {
    const repo = scratch(), dest = scratch();
    const git = (args: string[]) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd: repo });
    git(["init", "-q"]);
    writeFileSync(join(repo, "a.md"), "a\n");
    git(["add", "a.md"]);
    git(["commit", "-qm", "a"]);
    for (const free of [NaN, Infinity, -1]) {
      const r = await create({ repo, dest, floorGib: 5, freeBytes: () => free });
      expect(r.ok).toBe(false);
      expect(r.lines.join(" ")).toContain("free space could not be read");
      expect(r.dir).toBeUndefined();
    }
    expect(existsSync(dest) && spawnSync("ls", ["-A", dest], { encoding: "utf8" }).stdout.trim()).toBe("");
  });
});
