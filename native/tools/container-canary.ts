#!/usr/bin/env bun
/**
 * container-canary.ts: nothing the session showed is left on disk, and the app-switcher snapshot is the cover
 * (native PLAN § 15, ISC-175; SECURITY.md S7 and S12).
 *
 *   bun native/tools/container-canary.ts [--no-build] [--mac-only]
 *
 * In the iPhone simulator: one canary run (lib/canary.ts, `CanaryTests`) against a local door with throwaway state.
 * Then, with the simulator still booted, it finds the app's data container (`xcrun simctl get_app_container`) and
 * requires: the word in no file (as UTF-8, UTF-16LE or UTF-16BE); no audio file; at least one app-switcher snapshot,
 * and every snapshot the cover (lib/snapshot-check.swift: decoded, at least 90 % cover ground, no text); the defaults
 * keys within the allowlist of PLAN § 8. Every file in the container is listed in the evidence.
 *
 * On the Mac: the same search over `~/Library/Containers/com.maxharar.sentinel/Data`, links not followed. The Mac app
 * cannot be unlocked here (its check needs Max's Touch ID or password, and PLAN § 13 builds no test unlock), so no
 * door text ever reaches it in this run: the Mac half checks for audio files, the defaults keys, the hub's own words
 * from earlier runs, and lists the container, and says plainly that the word was never sent there.
 */
import { existsSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { evidenceDir, simctl } from "./shots";
import {
  ALLOWED_DEFAULTS, BUNDLE, audioFiles, checkSnapshots, defaultsKeys, filesHolding, newWord, runCanary, snapshotImages,
  walk, type Simulator,
} from "./lib/canary";

const args = process.argv.slice(2);
const dir = evidenceDir("container-canary");
const findings: string[] = [];
const report: Record<string, unknown> = {};

function inventory(root: string, files: string[]): { path: string; bytes: number }[] {
  return files.map((f) => ({ path: f.slice(root.length + 1), bytes: statSync(f).size }));
}

function checkDefaults(label: string, plist: string, required: boolean): void {
  const keys = defaultsKeys(plist);
  if (keys === null) {
    if (required) findings.push(`${label}: no readable defaults file at ${plist} (the device id is written at first launch)`);
    else console.log(`${label}: no defaults file (nothing written)`);
    return;
  }
  const extra = keys.filter((k) => !ALLOWED_DEFAULTS.has(k));
  console.log(`${label}: defaults keys ${JSON.stringify(keys.sort())}`);
  if (extra.length > 0) findings.push(`${label}: defaults keys outside the allowlist: ${extra.join(", ")}`);
}

async function simulatorHalf(): Promise<void> {
  const word = newWord();
  console.log(`canary word: ${word}`);
  report.word = word;
  const after = async (sim: Simulator): Promise<string[]> => {
    const f: string[] = [];
    const c = simctl(["get_app_container", sim.udid, BUNDLE, "data"]);
    const root = c.out.trim().split("\n")[0] ?? "";
    if (!c.ok || !root || !existsSync(root)) return [`the app's data container was not found: ${c.out.slice(0, 200)}`];
    await Bun.sleep(3000);
    const { files, links } = walk(root);
    report.simulator = { container: root, files: inventory(root, files), links: links.map((l) => l.slice(root.length + 1)) };
    console.log(`simulator container: ${root} (${files.length} files, ${links.length} links)`);
    for (const hit of filesHolding(files, word)) f.push(`simulator: the word is in ${hit.slice(root.length + 1)}`);
    for (const audio of audioFiles(files)) f.push(`simulator: an audio file stayed: ${audio.slice(root.length + 1)}`);
    const shots = snapshotImages(files);
    console.log(`simulator snapshots: ${shots.map((s) => s.slice(root.length + 1)).join(", ") || "none"}`);
    const checked = checkSnapshots(shots, word);
    report.snapshots = checked.readings;
    for (const r of checked.readings) {
      console.log(`  ${r.path.split("/").pop()}: decoded ${r.decoded}, ${r.width}x${r.height}, ground ${JSON.stringify(r.ground)}, texts ${JSON.stringify(r.texts)}`);
    }
    f.push(...checked.findings.map((x) => `simulator: ${x}`));
    let plist = join(root, "Library", "Preferences", `${BUNDLE}.plist`);
    for (let i = 0; i < 10 && defaultsKeys(plist) === null; i++) await Bun.sleep(1000);
    const before = findings.length;
    checkDefaults("simulator", plist, true);
    f.push(...findings.splice(before));
    plist = "";
    return f;
  };
  const r = await runCanary(dir, word, { after }, !args.includes("--no-build"));
  findings.push(...r.findings);
  if (!r.passed && r.findings.length === 0) findings.push("simulator: the canary run itself failed (see canary.log in the evidence)");
}

function macHalf(): void {
  const root = join(homedir(), "Library", "Containers", BUNDLE, "Data");
  if (!existsSync(root)) {
    findings.push(`Mac: no container at ${root}; the Mac app has never run here, so there is nothing to check`);
    return;
  }
  const { files, links } = walk(root);
  report.mac = { container: root, files: inventory(root, files), links: links.map((l) => l.slice(root.length + 1)) };
  console.log(`Mac container: ${root} (${files.length} files; ${links.length} links, not followed)`);
  for (const audio of audioFiles(files)) findings.push(`Mac: an audio file is in the container: ${audio.slice(root.length + 1)}`);
  // Words only the local door's scripted runs produce: if any is on the Mac's disk, door text was written there.
  for (const probe of ["touch /tmp/dev-approved", "Garmin sync failed twice", "dev heard this", "**Heard.**"]) {
    for (const hit of filesHolding(files, probe)) findings.push(`Mac: door text "${probe}" is in ${hit.slice(root.length + 1)}`);
  }
  checkDefaults("Mac", join(root, "Library", "Preferences", `${BUNDLE}.plist`), false);
  console.log("Mac: the canary word was not sent to the Mac app; its unlock needs Max (PLAN § 13).");
}

if (!args.includes("--mac-only")) await simulatorHalf();
macHalf();
writeFileSync(join(dir, "container-canary.json"), JSON.stringify({ ...report, findings }, null, 2));
for (const f of findings) console.log(`  ${f}`);
console.log(`evidence: ${dir}`);
console.log(findings.length === 0 ? "PASS" : `FAIL: ${findings.length} finding(s)`);
process.exit(findings.length === 0 ? 0 : 1);
