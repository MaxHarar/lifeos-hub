/**
 * canary.ts: what container-canary.ts and log-canary.ts share (native PLAN § 15, ISC-175 and ISC-176). One canary run
 * is `CanaryTests` in the iPhone simulator against a local door, through shots.ts's door, proxy and control port:
 * the app sends a message holding a random word, the door echoes it, a second message from another device comes back
 * as a card titled with it, one talk round runs if the microphone is granted, and the app goes to the background so
 * the system saves its app-switcher snapshot. The checks then look for the word where it must not be.
 */
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { extname, join } from "node:path";
import { build, drive, type Drive, type Kind } from "../shots";
import { HUB } from "./local-door";
import type { Simulator } from "./simulator";

export const NATIVE = join(HUB, "native");
export const BUNDLE = "com.maxharar.sentinel";
/** PLAN § 8 and SECURITY.md S7: the only keys the app may keep in UserDefaults today. The device label, enrolled key
 * ids and the menu bar settings join this list when the features that write them are built. */
export const ALLOWED_DEFAULTS = new Set(["device.id", "settings.tapToTalk", "settings.speakReplies", "settings.haptics"]);
const AUDIO_EXTENSIONS = new Set([".wav", ".m4a", ".caf", ".aac", ".mp3", ".aif", ".aiff", ".flac", ".opus", ".amr", ".pcm", ".mp4"]);
const IMAGE_EXTENSIONS = new Set([".ktx", ".png", ".jpg", ".jpeg", ".heic"]);

/** A fresh word, 16 lowercase letters and digits, that nothing else on this machine holds. */
export function newWord(): string {
  return `kz${crypto.randomUUID().replace(/-/g, "").slice(0, 14)}`;
}

/** Every regular file under `root`. Links are not followed: a Mac container links to the user's own folders. */
export function walk(root: string): { files: string[]; links: string[] } {
  const files: string[] = [];
  const links: string[] = [];
  const visit = (dir: string) => {
    let names: string[];
    try { names = readdirSync(dir); } catch { return; }
    for (const name of names) {
      const path = join(dir, name);
      let st;
      try { st = lstatSync(path); } catch { continue; }
      if (st.isSymbolicLink()) links.push(path);
      else if (st.isDirectory()) visit(path);
      else if (st.isFile()) files.push(path);
    }
  };
  visit(root);
  return { files, links };
}

/** Files holding the word as UTF-8 (or ASCII), UTF-16LE or UTF-16BE. */
export function filesHolding(files: string[], word: string): string[] {
  const forms = [Buffer.from(word, "utf8"), Buffer.from(word, "utf16le"), Buffer.from(word, "utf16le").swap16()];
  return files.filter((file) => {
    let bytes: Buffer;
    try { bytes = readFileSync(file); } catch { return false; }
    return forms.some((form) => bytes.includes(form));
  });
}

/** Audio files, by name or by their first bytes (RIFF WAVE, CAF, an MP4 or M4A box, AIFF). */
export function audioFiles(files: string[]): string[] {
  return files.filter((file) => {
    if (AUDIO_EXTENSIONS.has(extname(file).toLowerCase())) return true;
    let head: Buffer;
    try { head = readFileSync(file).subarray(0, 12); } catch { return false; }
    const ascii = head.toString("latin1");
    return (ascii.startsWith("RIFF") && ascii.slice(8, 12) === "WAVE") || ascii.startsWith("caff")
      || ascii.slice(4, 8) === "ftyp" || (ascii.startsWith("FORM") && /AIF[FC]/.test(ascii.slice(8, 12)));
  });
}

/** The images the system saved for the app switcher (SplashBoard's snapshots), wherever under the container. */
export function snapshotImages(files: string[]): string[] {
  return files.filter((f) => /\/Snapshots?\//.test(f) && IMAGE_EXTENSIONS.has(extname(f).toLowerCase()));
}

interface SnapshotReading {
  path: string;
  decoded: boolean;
  width?: number;
  height?: number;
  ground?: { light: number; dark: number };
  texts?: string[];
}

/**
 * Each snapshot must be the cover: decoded, at least 90 % of its pixels the cover's ground (light or dark), and no
 * text of two or more letters or digits read in it (the cover is the ground and the mark, with no words). Finding
 * no snapshot at all fails, so the check cannot pass by looking in the wrong place (ATTACK X15).
 */
export function checkSnapshots(paths: string[], word: string): { findings: string[]; readings: SnapshotReading[] } {
  if (paths.length === 0) return { findings: ["no app-switcher snapshot was found in the container"], readings: [] };
  const p = Bun.spawnSync(["xcrun", "swift", join(NATIVE, "tools", "lib", "snapshot-check.swift"), ...paths], { timeout: 300_000 });
  const readings: SnapshotReading[] = p.stdout.toString().split("\n").filter(Boolean).flatMap((line) => {
    try { return [JSON.parse(line) as SnapshotReading]; } catch { return []; }
  });
  const findings: string[] = [];
  if (p.exitCode !== 0 || readings.length !== paths.length) {
    findings.push(`the snapshot checker failed (exit ${p.exitCode}): ${p.stderr.toString().slice(0, 400)}`);
  }
  for (const r of readings) {
    const name = r.path.split("/").slice(-2).join("/");
    if (!r.decoded) { findings.push(`snapshot ${name} could not be decoded, so it cannot be shown to be the cover`); continue; }
    const share = Math.max(r.ground?.light ?? 0, r.ground?.dark ?? 0);
    if (share < 0.9) findings.push(`snapshot ${name} is ${(share * 100).toFixed(1)} % cover ground, under 90 %`);
    const words = (r.texts ?? []).filter((t) => (t.match(/[A-Za-z0-9]/g) ?? []).length >= 2);
    if (words.length > 0) findings.push(`snapshot ${name} shows text: ${JSON.stringify(words).slice(0, 300)}`);
    if ((r.texts ?? []).some((t) => t.toLowerCase().includes(word))) findings.push(`snapshot ${name} shows the canary word`);
  }
  return { findings, readings };
}

/** The keys of a defaults plist, read with plutil; null if the file does not exist or does not parse. */
export function defaultsKeys(plist: string): string[] | null {
  const p = Bun.spawnSync(["plutil", "-convert", "json", "-o", "-", plist]);
  if (p.exitCode !== 0) return null;
  try {
    const value: unknown = JSON.parse(p.stdout.toString());
    return value && typeof value === "object" ? Object.keys(value) : null;
  } catch {
    return null;
  }
}

export const CANARY_TEST = "SentinelUITests/CanaryTests/testCanary";

/** One canary run in the iPhone simulator; `before` and `after` run while the simulator is booted. */
export async function runCanary(dir: string, word: string, hooks: Pick<Drive, "before" | "after">, buildFirst: boolean):
  Promise<{ passed: boolean; findings: string[] }> {
  if (buildFirst && !build(dir)) return { passed: false, findings: ["the build for testing failed"] };
  const kind: Kind = "phone";
  const r = await drive(kind, dir, { test: CANARY_TEST, name: "canary", env: { TEST_RUNNER_SENTINEL_CANARY: word }, ...hooks });
  return { passed: r.passed, findings: r.findings };
}

export type { Simulator };
