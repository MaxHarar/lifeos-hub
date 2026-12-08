/**
 * lookalike.ts: decide whether text reads as a word it must not be, however it is spelled.
 *
 * A name on a card can imitate a word by its look alone: Cyrillic or Greek letters, accents, full-width or
 * mathematical forms, small capitals, digits and signs for letters ("4ppr0ve", "a11ow"), "rn" for "m" and
 * "vv" for "w". Each protected word is matched letter by letter against a class of look-alikes, after the
 * text is normalized, so one rule covers every spelling the classes know. Two callers use it: the approval
 * words a question's option labels may not be (sentinel-ui.ts, native PLAN A11) and the door's own names an
 * alert's source may not be (alerts.ts, A12).
 *
 * The classes are deliberately wide: "l" and "i" are one class, because "I", "l", "1" and "|" are the same
 * stroke in many fonts. A wide class can refuse an innocent word; a narrow one lets an imitation through,
 * and only the first costs nothing but a rewording.
 */

/**
 * Look-alikes of each letter, after normalize() has lowercased the text and taken the accents off. The code
 * points are what count; the comments only show them, so an editor that changes a comment changes nothing.
 */
const LOOKS: Record<string, number[]> = {
  a: [0x61, 0x430, 0x3b1, 0x251, 0x1d00, 0x40, 0x34], // а α ɑ ᴀ @ 4
  b: [0x62, 0x432, 0x3b2, 0x299, 0x44c, 0x38, 0x36], // в β ʙ ь 8 6
  c: [0x63, 0x441, 0x3f2, 0x1d04, 0x28, 0xa2], // с ϲ ᴄ ( ¢
  d: [0x64, 0x501, 0x1d05, 0x111], // ԁ ᴅ đ
  e: [0x65, 0x435, 0x3b5, 0x454, 0x4bd, 0x1d07, 0x33, 0x20ac], // е ε є ҽ ᴇ 3 €
  f: [0x66, 0xa730, 0x192], // ꜰ ƒ
  g: [0x67, 0x261, 0x262, 0x50d, 0x39], // ɡ ɢ ԍ 9
  h: [0x68, 0x4bb, 0x43d, 0x29c, 0x3b7, 0x127], // һ н ʜ η ħ
  i: [0x69, 0x6c, 0x456, 0x3b9, 0x26a, 0x131, 0x4cf, 0x1c0, 0x142, 0x31, 0x21, 0x7c], // l і ι ɪ ı ӏ ǀ ł 1 ! |
  j: [0x6a, 0x458, 0x29d, 0x1d0a], // ј ʝ ᴊ
  k: [0x6b, 0x43a, 0x3ba, 0x1d0b], // к κ ᴋ
  m: [0x6d, 0x43c, 0x1d0d], // м ᴍ, and "rn" below
  n: [0x6e, 0x43f, 0x3b7, 0x578, 0x274], // п η ո ɴ
  o: [0x6f, 0x43e, 0x3bf, 0x3c3, 0x1d0f, 0xf8, 0x4e9, 0x30], // о ο σ ᴏ ø ө 0
  p: [0x70, 0x440, 0x3c1, 0x1d18], // р ρ ᴘ
  q: [0x71, 0x51b], // ԛ
  r: [0x72, 0x433, 0x280], // г ʀ
  s: [0x73, 0x455, 0xa731, 0x35, 0x24], // ѕ ꜱ 5 $
  t: [0x74, 0x442, 0x3c4, 0x1d1b, 0x37, 0x2b], // т τ ᴛ 7 +
  u: [0x75, 0x3c5, 0x57d, 0x1d1c, 0x3bc], // υ ս ᴜ μ
  v: [0x76, 0x3bd, 0x475, 0x1d20], // ν ѵ ᴠ
  w: [0x77, 0x461, 0x3c9, 0x51d, 0x1d21], // ѡ ω ԝ ᴡ, and "vv" below
  x: [0x78, 0x445, 0x3c7], // х χ
  y: [0x79, 0x443, 0x3b3, 0x28f, 0x4af], // у γ ʏ ү
  z: [0x7a, 0x1d22, 0x32], // ᴢ 2
};
LOOKS.l = LOOKS.i!;

const inClass = (cps: number[]) => `[${cps.map((cp) => `\\u{${cp.toString(16)}}`).join("")}]`;
const CLASS: Record<string, string> = Object.fromEntries(Object.entries(LOOKS).map(([k, v]) => [k, inClass(v)]));
CLASS.m = `(?:${CLASS.m}|${CLASS.r}${CLASS.n})`;
CLASS.w = `(?:${CLASS.w}|${CLASS.v}${CLASS.v})`;

/** Every character some class counts as a letter. Anything else between letters is a separator and is dropped. */
const KEPT = new Set(Object.values(LOOKS).flat());

/** Compatibility forms to their plain letters, lowercase, accents off. */
export function normalize(s: string): string {
  return s.normalize("NFKC").toLowerCase().normalize("NFKD").replace(/\p{M}+/gu, "");
}

/** Only what could be part of a word: letters, digits, and the signs a class counts as a letter. */
export function squeeze(s: string): string {
  return Array.from(s).filter((ch) => /\p{L}|\p{N}/u.test(ch) || KEPT.has(ch.codePointAt(0)!)).join("");
}

const pattern = (word: string) => [...word].map((ch) => {
  const c = CLASS[ch];
  if (!c) throw new Error(`lookalike: "${word}" has a character with no class`);
  return c;
}).join("");
const cache = new Map<string, RegExp>();
const re = (word: string, whole: boolean): RegExp => {
  const key = `${whole ? "^" : ""}${word}`;
  let r = cache.get(key);
  if (!r) { r = new RegExp(whole ? `^${pattern(word)}$` : pattern(word), "u"); cache.set(key, r); }
  return r;
};

/**
 * The first of `words` that appears anywhere in `text`, inside one word or across words once the spaces and
 * signs between them are gone, or null. `words` are plain lowercase a to z.
 */
export function containsLookalike(text: string, words: readonly string[]): string | null {
  const n = normalize(text);
  const parts = [...n.split(/\s+/).map(squeeze), squeeze(n)];
  for (const w of words) if (parts.some((p) => re(w, false).test(p))) return w;
  return null;
}

/** The first of `words` that `text` is, whole, or null. */
export function isLookalike(text: string, words: readonly string[]): string | null {
  const s = squeeze(normalize(text));
  for (const w of words) if (re(w, true).test(s)) return w;
  return null;
}
