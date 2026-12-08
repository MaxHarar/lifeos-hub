/**
 * made-strict.ts: the strict reader's checks, shared by every made-* file (MEDIA-DESIGN § 3.1, § 7.1).
 *
 * This file imports nothing but the language and node:fs. hub-probe's dispatcher runs from a root-owned copy of
 * `made-probe.ts` and this file alone (INTEGRATION-TODO § F), so nothing hub-probe needs may live in a file
 * that pulls in the door's own modules. `made-record.ts` re-exports all of it, so callers keep one import.
 *
 * Hidden characters: `MADE_HIDDEN` is a superset of `door/approvals.ts`' `HIDDEN_RANGES` (a test holds it to
 * that), widened with the default-ignorable code points and the blank fillers that render as nothing: the
 * combining grapheme joiner, the Hangul fillers, the Mongolian variation selectors, the Braille blank, the
 * interlinear annotation marks and the musical formatting controls.
 */

import { lstatSync } from "node:fs";

/** A refusal names the rule that failed. Every made file refuses with this one class. */
export class Refused extends Error { constructor(why: string) { super(why); this.name = "Refused"; } }
export function no(why: string): never { throw new Refused(why); }

export type Ulid = string;
export type Sha = string;
/** A rendition's segment table: the init range, then each fragment's [offset, length, ms]. */
export interface Segments { init: [number, number]; segs: Array<[number, number, number]> }

export const ULID_RE = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
export const SHA_RE = /^[0-9a-f]{64}$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
/** Whole-match and length (F14): a hash is exactly 64 lowercase hex characters, never a prefix of a longer string. */
export const isSha = (v: unknown): v is Sha => typeof v === "string" && v.length === 64 && SHA_RE.test(v);
export const isUlid = (v: unknown): v is Ulid => typeof v === "string" && v.length === 26 && ULID_RE.test(v);

/** Code points that draw nothing, or change how the text around them is drawn. */
export const MADE_HIDDEN: ReadonlyArray<readonly [number, number]> = [
  [0x0000, 0x0008], [0x000b, 0x001f], [0x007f, 0x009f], // C0 controls but newline and tab, DEL, C1 controls
  [0x00ad, 0x00ad], [0x034f, 0x034f], [0x061c, 0x061c], // soft hyphen, combining grapheme joiner, Arabic letter mark
  [0x115f, 0x1160], [0x17b4, 0x17b5], [0x180b, 0x180f], // Hangul choseong and jungseong fillers, Khmer inherent vowels, Mongolian selectors and separator
  [0x200b, 0x200f], [0x2028, 0x202e], [0x2060, 0x206f], // zero widths and marks, separators and embeddings, joiners, isolates, deprecated formats
  [0x2800, 0x2800], [0x3164, 0x3164], [0xfe00, 0xfe0f], // Braille blank, Hangul filler, variation selectors
  [0xfeff, 0xfeff], [0xffa0, 0xffa0], [0xfff0, 0xfffb], // zero-width no-break space, half-width Hangul filler, interlinear annotation and unassigned specials
  [0x1bca0, 0x1bca3], [0x1d173, 0x1d17a], [0xe0000, 0xe0fff], // shorthand format controls, musical formatting, tags and supplementary selectors
];
export const isHidden = (cp: number): boolean => MADE_HIDDEN.some(([lo, hi]) => cp >= lo && cp <= hi);
/** True when any code point of `s` is hidden. */
export const hasHidden = (s: string): boolean => { for (const ch of s) if (isHidden(ch.codePointAt(0)!)) return true; return false; };
/** Length in code points, the unit every cap counts in. */
export const charLength = (s: string) => Array.from(s).length;

type R = Record<string, unknown>;
const isObj = (v: unknown): v is R => typeof v === "object" && v !== null && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype;
function keys(o: R, required: readonly string[], optional: readonly string[] = []): void {
  for (const k of required) if (!Object.hasOwn(o, k)) no(`missing ${k}`);
  for (const k of Object.keys(o)) if (!required.includes(k) && !optional.includes(k)) no(`unknown key ${JSON.stringify(k.slice(0, 40))}`);
}
const obj = (v: unknown, what: string): R => (isObj(v) ? v : no(`${what} is not an object`));
const arr = (v: unknown, what: string, max: number, min = 0): unknown[] => (Array.isArray(v) && v.length >= min && v.length <= max ? v : no(`${what} must be a list of ${min} to ${max}`));
const int = (v: unknown, lo: number, hi: number, what: string): number => (typeof v === "number" && Number.isSafeInteger(v) && v >= lo && v <= hi ? v : no(`${what} must be a whole number from ${lo} to ${hi}`));
const oneOf = <T extends string>(v: unknown, list: readonly T[], what: string): T => (typeof v === "string" && (list as readonly string[]).includes(v) ? (v as T) : no(`${what} is not one of the known values`));
const bool = (v: unknown, what: string): boolean => (typeof v === "boolean" ? v : no(`${what} must be true or false`));
const sha = (v: unknown, what: string): Sha => (isSha(v) ? v : no(`${what} is not a sha256`));
const ulid = (v: unknown, what: string): Ulid => (isUlid(v) ? v : no(`${what} is not a ULID`));
const iso = (v: unknown, what: string): string => (typeof v === "string" && ISO_RE.test(v) && !Number.isNaN(Date.parse(v)) && new Date(v).toISOString() === v ? v : no(`${what} is not a UTC time`));
/** Words: a string of 1..max code points with no hidden character; one line unless `multiline`. */
function text(v: unknown, max: number, what: string, multiline = false): string {
  if (typeof v !== "string" || v.length === 0) return no(`${what} is empty or not text`);
  if (charLength(v) > max) return no(`${what} is longer than ${max} characters`);
  if (hasHidden(v)) return no(`${what} holds a hidden character`);
  if (!multiline && /[\n\t]/.test(v)) return no(`${what} must be one line`);
  if (v.trim() !== v) return no(`${what} has leading or trailing space`);
  return v;
}

/**
 * The reader's checks, for every made file's own strict reader (the record, the queue, the listener, the
 * probe results), so every made file refuses the same way. Each throws Refused.
 */
export const strict = { keys, obj, arr, int, oneOf, bool, sha, ulid, iso, text, isObj, no } as const;

/** An own property of a record keyed by a caller's string, never one inherited from Object.prototype. */
export const own = <T>(o: Readonly<Record<string, T>>, k: string): T | undefined => (Object.hasOwn(o, k) ? o[k] : undefined);

// ── Files and folders under /srv/hub-media (§ 7.1, § 7.2) ───────────────────────────────────────────────
/** This process's user, or -1 where there is none (never on the hub). */
export const myUid = (): number => (process.getuid ? process.getuid() : -1);
/** The media group by default: this process's own group. On the hub, hub-made's config passes hub-media's gid. */
export const myGid = (): number => (process.getgid ? process.getgid() : -1);
/**
 * The set-group-id bit a shared folder carries on Linux, so files hub-probe writes there take the folder's
 * group. BSD (macOS) always gives a new file its folder's group and drops the bit, so it is not asked for there.
 */
export const SETGID_DIR = process.platform === "linux" ? 0o2000 : 0;

/**
 * A folder hub-made trusts as a root (records/, jobs/, upload/, work/, objects/ and the folders under it): a
 * real directory, never a link, owned by this process's user and writable by nobody else (M4).
 */
export function checkRoot(path: string, what: string): void {
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (!st) no(`${what} does not exist`);
  if (st.isSymbolicLink()) no(`${what} is a link`);
  if (!st.isDirectory()) no(`${what} is not a folder`);
  if (myUid() >= 0 && st.uid !== myUid()) no(`${what} belongs to someone else`);
  if ((st.mode & 0o022) !== 0) no(`${what} is writable by others`);
}

/** What a hub-made media file must be: its owner, its group and its exact permission bits. */
export interface FileWant { uid: number; gid: number; mode: number }
/**
 * Why a file is not a hub-made media file, or null when it is: a plain file with one link, owned by `uid`, in
 * group `gid`, with exactly `mode`. A file another user owns (hub-probe's output, say) is refused even when it is
 * group-readable: hub-made never chmods, links or keeps an inode it does not own (H1).
 */
export function fileFault(st: { isFile(): boolean; nlink: number; uid: number; gid: number; mode: number }, want: FileWant): string | null {
  if (!st.isFile()) return "is not a plain file";
  if (st.nlink !== 1) return "has another link";
  if (want.uid >= 0 && st.uid !== want.uid) return "belongs to someone else";
  if (want.gid >= 0 && st.gid !== want.gid) return "is not in the media group";
  if ((st.mode & 0o7777) !== want.mode) return `is not mode ${want.mode.toString(8).padStart(4, "0")}`;
  return null;
}
