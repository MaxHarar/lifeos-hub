/**
 * made-lint.ts: the one lint on public text (MEDIA-DESIGN § 9 M19, F3; build step 1.8; ISC-283).
 *
 * Shared by the door (before it opens a post card) and `hub-post` (before it sends, on the text it is about
 * to send, even when the door passed it). The same code runs at ingest on every text part (§ 7.3 step 7):
 * the script, the cue text and the frame labels, through `lintText`.
 *
 * Each class answers as a named pass or fail with the number of hits it measured, never a bare boolean.
 * A finding names its class, its field and the code-point offset where it starts, and never the text it
 * matched: a hit may be a secret or a private detail, and the fix card, the record and the logs must not
 * repeat it.
 *
 * Classes (M19, plus the package rules the task names):
 *   hidden      a code point in MADE_HIDDEN (made-strict.ts, a superset of approvals.ts HIDDEN_RANGES)
 *   lookalike   a word mixing scripts, a letter from a confusable script (Cyrillic, Greek, Armenian,
 *               Cherokee), or a compatibility form (full-width, mathematical, ligature) that NFKC changes
 *   url         a link of any shape whose host is not on the series allow list (empty by default)
 *   tailnet     `ts.net`, a `tail<hex>` tailnet name, the word tailscale
 *   address     any IP address literal (not only 100.64.0.0/10)
 *   path        `/Users/`, `/home/`, `/root/`, `~/`, `/var/folders/`, `/private/`, `/srv/`, `/etc/`, `C:\Users\`
 *   email       an email shape, or one spelled out with [at]
 *   phone       10 to 15 digits joined by spaces, dots, dashes or brackets, or a 3-4 local number
 *   pii_term    a term on the PII scan list in USER config (employer names among them), however spelled
 *   secret      a secret shape gitleaks or trufflehog knows (cloud, git host, chat, payment, model API keys,
 *               JWTs, private keys, age identities, UUID tokens, long hex or mixed-case runs, key=value)
 *   form        title, description and tag lengths and characters YouTube accepts, one line where it must be
 *   disclosure  the made-with-AI disclosure: the description ends with DISCLOSURE, and the request says
 *               synthetic media yes, made for kids no, privacy private
 *   captions    the burned-in cue text equals the narrated script, word for word
 *
 * The PII terms are read from USER config at run time and are never copied into code. A missing, empty or
 * malformed list fails the lint closed.
 */
import { readFileSync } from "node:fs";
import { isHidden } from "./made-strict";
import { domainToASCII } from "node:url";
import { containsLookalike, isLookalike, normalize, squeeze } from "./lookalike";
import { checkCuesEqualScript } from "./made-checks";
import { Refused, strict } from "./made-record";

export const LINT_CLASSES = ["hidden", "lookalike", "url", "tailnet", "address", "path", "email", "phone", "pii_term", "secret", "form", "disclosure", "captions"] as const;
export type LintClass = (typeof LINT_CLASSES)[number];
export interface Finding { class: LintClass; field: string; at: number }
export interface LintCheck { name: LintClass; status: "pass" | "fail"; measured: number; unit: "hits"; limit: string; detail: string }
export interface LintResult { status: "pass" | "fail"; checks: LintCheck[]; findings: Finding[] }

/** The last line of every public description. Code's words, so the disclosure cannot drift or be left out. */
export const DISCLOSURE = "Made with AI: the script, narration and pictures were generated with AI tools.";
export const FORM = { title: 100, description: 3000, tag: 30, tags: 15, tagsTotal: 500 } as const;

// ── The PII scan list (USER config) ─────────────────────────────────────────────────────────────────────
export interface PiiList { readonly terms: ReadonlyArray<{ letters: string; words: number }> }
const TERMS_MAX = 500;
const CLASS_LETTERS = "abcdefghijklmnopqrstuvwxyz";
/** A character as the letter whose look-alike class holds it ("ø" is o, "ł" and "1" are i, "4" is a), or null. */
function classLetter(ch: string): string | null {
  if (/^[a-z]$/.test(ch)) return ch;
  for (const L of CLASS_LETTERS) if (isLookalike(ch, [L])) return L;
  return null;
}
/** A token's runs of word characters (what the matcher keeps), split at everything else: "ibm's" is "ibm" and "s". */
const subTokens = (tok: string): string[] => normalize(tok).split(/(?:(?![\p{L}\p{N}])[^])+/u).map(squeeze).filter(Boolean).concat(squeeze(normalize(tok)));
/**
 * Does `text` (one token, or a window of tokens joined) hold the term? A term of 4 letters or more is found
 * anywhere inside it, so a possessive, a prefix, a hashtag, a slash or a plural around it does not hide it
 * ("Globex's", "ex-Globex", "#GlobexLife", "Globex/Initech", "Globexes"). A 3-letter term must be a whole run of
 * letters, plural or possessive allowed, so it is not found inside ordinary words (M2).
 */
function holds(text: string, t: { letters: string }): boolean {
  if (t.letters.length >= 4) return containsLookalike(text, [t.letters]) !== null;
  return subTokens(text).some((x) => isLookalike(x, [t.letters]) !== null || isLookalike(x.replace(/e?s$/u, ""), [t.letters]) !== null);
}
/** The code-point offsets where any term begins a hit: one token, the term's own number of tokens, or a run of single letters. */
function piiHits(s: string, list: PiiList): number[] {
  const toks = [...s.matchAll(/\S+/gu)];
  const out: number[] = [];
  for (let i = 0; i < toks.length; i++) {
    for (const term of list.terms) {
      // The term spelt as one token ("AcmeMutual") or across its own number of tokens ("Acme Mutual").
      let hit = false;
      for (const n of new Set([1, term.words])) {
        if (i + n > toks.length) continue;
        if (holds(toks.slice(i, i + n).map((m) => m[0]).join(""), term)) { hit = true; break; }
      }
      if (hit) { out.push(cpAt(s, toks[i]!.index!)); break; }
    }
  }
  // Letters spaced apart ("G l o b e x"): a run of one-character tokens is read as one word.
  for (let i = 0; i < toks.length; ) {
    let j = i;
    while (j < toks.length && squeeze(normalize(toks[j]![0])).length === 1) j++;
    if (j - i >= 3) {
      const folded = toks.slice(i, j).map((m) => m[0]).join("");
      // Spaced letters are never an ordinary word, so a term of any length is looked for anywhere inside the run.
      if (list.terms.some((t) => containsLookalike(folded, [t.letters]) !== null)) out.push(cpAt(s, toks[i]!.index!));
    }
    i = Math.max(j, i + 1);
  }
  return out;
}
/**
 * A list from terms in hand (the reader's output, or a test's). Each term is read with the matcher's own
 * normalizer: every character becomes the letter of its look-alike class, digits and letters like ø and ł
 * included, so a term and the text are compared the same way (#4). A term with a character no class holds, or
 * one the matcher does not find in its own spelling, is refused: the list never holds a term that cannot hit.
 */
export function piiList(terms: readonly string[]): PiiList {
  strict.arr(terms as unknown[], "PII terms", TERMS_MAX, 1);
  const out = terms.map((t, i) => {
    const s = strict.text(t, 60, `PII term ${i + 1}`);
    let letters = "";
    for (const ch of normalize(s)) {
      if (squeeze(ch) === "") continue; // spaces, dashes, apostrophes: separators, as in the text
      const L = classLetter(ch);
      if (!L) strict.no(`PII term ${i + 1} holds a character the matcher has no class for`);
      letters += L;
    }
    if (letters.length < 3) strict.no(`PII term ${i + 1} has fewer than 3 letters`);
    const term = { letters, words: s.trim().split(/\s+/).length };
    if (piiHits(s, { terms: [term] }).length === 0) strict.no(`PII term ${i + 1} is not found in its own spelling`);
    return term;
  });
  return { terms: out };
}
/** Reads `{"format":1,"terms":[...]}`. Missing, unreadable, empty or any other key: refused, and the lint fails closed. */
export function readPiiList(path: string): PiiList {
  let raw: string;
  try { raw = readFileSync(path, "utf8"); } catch { throw new Refused("the PII scan list is missing"); }
  let o: Record<string, unknown>;
  try { o = strict.obj(JSON.parse(raw), "PII scan list"); } catch { throw new Refused("the PII scan list is not a JSON object"); }
  strict.keys(o, ["format", "terms"]);
  if (o.format !== 1) strict.no("the PII scan list's format is not 1");
  return piiList(strict.arr(o.terms, "PII terms", TERMS_MAX, 1) as string[]);
}

// ── Detectors: each returns the code-point offsets of its hits ──────────────────────────────────────────
type Detector = (s: string) => number[];
/** UTF-16 index to code-point offset, so a finding's `at` means the same in every client. */
const cpAt = (s: string, i: number) => Array.from(s.slice(0, i)).length;
const all = (re: RegExp): Detector => (s) => [...s.matchAll(re)].map((m) => cpAt(s, m.index!));

const hidden: Detector = (s) => {
  const out: number[] = []; let i = 0;
  for (const ch of s) { const cp = ch.codePointAt(0)!; if (isHidden(cp)) out.push(i); i++; }
  return out;
};

const CONFUSABLE = /[\p{Script=Cyrillic}\p{Script=Greek}\p{Script=Armenian}\p{Script=Cherokee}]/u;
const lookalike: Detector = (s) => {
  const out: number[] = [];
  for (const m of s.matchAll(/[\p{L}\p{M}\p{N}]+/gu)) {
    const w = m[0];
    const scripts = new Set<string>();
    for (const ch of w) {
      if (/\p{Script=Latin}/u.test(ch)) scripts.add("Latin");
      else if (/\p{L}/u.test(ch)) scripts.add(CONFUSABLE.test(ch) ? "confusable" : "other");
    }
    if (scripts.size > 1 || scripts.has("confusable") || w.normalize("NFKC") !== w) out.push(cpAt(s, m.index!));
  }
  // Compatibility forms outside words too (full-width signs, enclosed letters).
  let i = 0;
  for (const ch of s) { if (!/[\p{L}\p{M}\p{N}]/u.test(ch) && ch.normalize("NFKC") !== ch && !/\s/u.test(ch)) out.push(i); i++; }
  return out;
};

/** A plain lowercase ASCII host: what the allow list holds. */
const HOST = String.raw`(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,24}|xn--[a-z0-9-]{1,59})`;
/**
 * Any host a reader or a browser would take as one (M6): labels of Unicode letters, digits and marks, dots
 * including the ideographic and full-width ones IDNA reads as dots, and a Unicode or punycode top level.
 */
const ULABEL = String.raw`[\p{L}\p{N}\p{M}](?:[\p{L}\p{N}\p{M}-]{0,61}[\p{L}\p{N}\p{M}])?`;
const UHOST = String.raw`(?:${ULABEL}[.\u3002\uff0e\uff61])+(?:\p{L}[\p{L}\p{M}]{1,23}|xn--[a-z0-9-]{1,59})`;
const URL_SCHEME = /\b[a-z][a-z0-9+.-]{1,20}:\/\/([^\s/?#<>"']*)/giu;
const URL_PSEUDO = /\b(?:javascript|data|vbscript|file|mailto|tel|sms|blob):/giu;
/** Whatever comes before it (a dash, an underscore, a dot, a sign), a host-shaped run is a host. */
// The trailing guard names letters, digits and marks only: a host followed by '-', '--' or '_' is still a host.
const URL_BARE = new RegExp(String.raw`(?<![\p{L}\p{N}\p{M}])(${UHOST})(?![\p{L}\p{N}\p{M}])`, "giu");
/** An email address, with the same dot characters a host may be written with. */
const EMAIL_ADDR = String.raw`[\p{L}\p{N}._%+-]+@[\p{L}\p{N}-]+(?:[.\u3002\uff0e\uff61][\p{L}\p{N}-]+)*[.\u3002\uff0e\uff61]\p{L}{2,}`;
/** A host as the allow list holds it: ASCII (punycode) and lowercase. "" when IDNA cannot read it. */
const asciiHost = (h: string): string => { try { return domainToASCII(h.toLowerCase()); } catch { return ""; } };
function urls(allow: ReadonlySet<string>): Detector {
  return (s) => {
    const out: number[] = [];
    const seen = new Set<number>();
    for (const m of s.matchAll(URL_SCHEME)) {
      const host = asciiHost((m[1] ?? "").replace(/^[^@]*@/, "").replace(/:\d+$/, ""));
      // A scheme link is allowed only when it is https, with no user part, to a listed host.
      if (!(m[0].toLowerCase().startsWith("https://") && !(m[1] ?? "").includes("@") && host !== "" && allow.has(host))) out.push(cpAt(s, m.index!));
      for (let k = m.index!; k < m.index! + m[0].length; k++) seen.add(k);
    }
    for (const m of s.matchAll(URL_PSEUDO)) out.push(cpAt(s, m.index!));
    // A bare host is left to the email class only when it lies inside a real email match, not merely beside an @.
    const mails = [...s.matchAll(new RegExp(EMAIL_ADDR, "giu"))].map((m) => [m.index!, m.index! + m[0].length] as const);
    for (const m of s.matchAll(URL_BARE)) {
      const at = m.index!, end = at + m[0].length;
      if (seen.has(at)) continue;
      if (mails.some(([a, b]) => at >= a && end <= b)) continue;
      const host = asciiHost(m[1]!);
      if (host === "" || !allow.has(host)) out.push(cpAt(s, at));
    }
    return out;
  };
}

const tailnet = all(/ts\.net\b|\btail(?=[0-9a-f]*\d)[0-9a-f]{4,}\b|tailscale|magicdns/giu);
const IPV4 = /(?<![\d.])(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}(?![\d.])/g;
const IPV6 = /(?<![0-9a-f:])(?:(?:[0-9a-f]{1,4}:){5,7}[0-9a-f]{1,4}|(?:[0-9a-f]{1,4}:){0,6}[0-9a-f]{0,4}::(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,6})?)(?![0-9a-f:])/gi;
const address: Detector = (s) => [...all(IPV4)(s), ...[...s.matchAll(IPV6)].filter((m) => (m[0].match(/[0-9a-f]/gi) ?? []).length >= 2).map((m) => cpAt(s, m.index!))];
const path = all(/\/Users\/|\/home\/|\/root\/|(?<![\p{L}\p{N}])~\/|\/var\/folders\/|\/private\/(?:var|tmp|etc)\b|\/srv\/|\/etc\/|[A-Za-z]:\\(?:Users|Documents and Settings)\\/giu);
const email = all(new RegExp(EMAIL_ADDR + String.raw`|[\p{L}\p{N}._-]+\s*[[(]\s*at\s*[\])]\s*[\p{L}\p{N}-]+\s*[[(]\s*dot\s*[\])]`, "giu"));
const phone: Detector = (s) => {
  const out: number[] = [];
  for (const m of s.matchAll(/(?<![\p{N}])\+?\(?\d(?:[\s.()-]{0,3}\d){9,14}(?![\p{N}])/gu)) out.push(cpAt(s, m.index!));
  for (const m of s.matchAll(/(?<![\p{N}.,-])\d{3}[-.]\d{4}(?![\p{N}.,-]?\d)/gu)) out.push(cpAt(s, m.index!));
  return out;
};

/** Secret shapes gitleaks and trufflehog know, by family. Over-wide on purpose: public prose holds none of these. */
export const SECRET_SHAPES: ReadonlyArray<RegExp> = [
  /\b(?:AKIA|ASIA|ABIA|ACCA|AGPA|AIDA|AROA|ANPA)[0-9A-Z]{16}\b/,          // AWS access key ids
  /\bgh[pousr]_[A-Za-z0-9]{30,}/, /\bgithub_pat_[A-Za-z0-9_]{40,}/, /\bglpat-[A-Za-z0-9_-]{20,}/, // GitHub, GitLab
  /\bxox[abposre]-[A-Za-z0-9-]{10,}/, /\bxapp-\d-[A-Za-z0-9-]{10,}/,       // Slack
  /\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}/, /\bwhsec_[A-Za-z0-9]{20,}/, // Stripe
  /\bAIza[0-9A-Za-z_-]{35}/, /\bGOCSPX-[A-Za-z0-9_-]{20,}/, /\bya29\.[A-Za-z0-9_-]{20,}/, /\b1\/\/0[A-Za-z0-9_-]{30,}/, // Google
  /\bsk-(?:ant-|proj-|svcacct-|admin-)?[A-Za-z0-9_-]{20,}/,              // OpenAI, Anthropic
  /\bsb_(?:secret|publishable)_[A-Za-z0-9_-]{16,}/,                      // Supabase
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/,     // JWT
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY( BLOCK)?-----/,                       // PEM, OpenSSH, PGP
  /AGE-SECRET-KEY-1[QPZRY9X8GF2TVDW0S3JN54KHCE6MUA7L]{58}/,               // age identities
  /\b(?:SK|AC)[0-9a-f]{32}\b/,                                            // Twilio
  /\b\d{8,10}:[A-Za-z0-9_-]{35}\b/,                                       // Telegram bot tokens
  /\bsk_[0-9a-f]{48}\b/, /\bhf_[A-Za-z]{30,}/, /\bnpm_[A-Za-z0-9]{36}/, /\bdop_v1_[0-9a-f]{64}/, /\bshp(?:at|ss|ca|pa)_[0-9a-fA-F]{32}/, // ElevenLabs, HF, npm, DO, Shopify
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i,    // UUID tokens (Railway and others)
  /\b[0-9a-f]{32,}\b/i,                                                   // long hex: keys, hashes
  /(?<![A-Za-z0-9+/_-])(?=[A-Za-z0-9+/_-]*\d)(?=[A-Za-z0-9+/_-]*[a-z])(?=[A-Za-z0-9+/_-]*[A-Z])[A-Za-z0-9+/_-]{32,}={0,2}/, // long mixed runs
  /\b(?:api[_-]?key|secret|token|passw(?:or)?d|pwd|bearer)\b\s*[:=]\s*\S{8,}/i, // key=value
  /\bBearer\s+[A-Za-z0-9._~+/-]{16,}/,
];
const secret: Detector = (s) => SECRET_SHAPES.flatMap((re) => all(new RegExp(re.source, re.flags.includes("g") ? re.flags : `${re.flags}g`))(s));

function pii(list: PiiList): Detector { return (s) => piiHits(s, list); }

// ── The lint ────────────────────────────────────────────────────────────────────────────────────────────
export interface LintOptions {
  pii: PiiList;
  /** The series URL allow list: exact lowercase hosts. Empty by default; a link to any other host fails. */
  allowHosts?: readonly string[];
}
const HOST_RE = new RegExp(`^${HOST}$`);
function detectors(o: LintOptions): Array<[LintClass, Detector]> {
  const allow = new Set((o.allowHosts ?? []).map((h) => { if (typeof h !== "string" || !HOST_RE.test(h)) strict.no("an allow-list host is not a plain lowercase host"); return h; }));
  if (!o.pii || !Array.isArray(o.pii.terms) || o.pii.terms.length === 0) strict.no("the PII scan list is missing");
  return [["hidden", hidden], ["lookalike", lookalike], ["url", urls(allow)], ["tailnet", tailnet], ["address", address], ["path", path], ["email", email], ["phone", phone], ["pii_term", pii(o.pii)], ["secret", secret]];
}

const LIMIT: Record<LintClass, string> = {
  hidden: "no hidden character", lookalike: "no look-alike or mixed-script word", url: "no link off the series allow list",
  tailnet: "no tailnet name", address: "no IP address", path: "no home or system path", email: "no email address",
  phone: "no phone number", pii_term: "no term on the PII scan list", secret: "no secret shape",
  form: "YouTube's lengths and characters", disclosure: "the made-with-AI disclosure and flags", captions: "cues equal the narrated script",
};
function summarize(findings: Finding[], classes: readonly LintClass[], extra: Partial<Record<LintClass, string>> = {}): LintResult {
  const checks = classes.map((c): LintCheck => {
    const mine = findings.filter((f) => f.class === c);
    const fields = [...new Set(mine.map((f) => f.field))].slice(0, 5);
    return { name: c, status: mine.length === 0 ? "pass" : "fail", measured: mine.length, unit: "hits", limit: LIMIT[c],
      detail: mine.length === 0 ? "None." : extra[c] ?? `${mine.length} in ${fields.join(", ")}${fields.length < new Set(mine.map((f) => f.field)).size ? ", …" : ""}.` };
  });
  return { status: findings.length === 0 ? "pass" : "fail", checks, findings };
}

const TEXT_CLASSES = ["hidden", "lookalike", "url", "tailnet", "address", "path", "email", "phone", "pii_term", "secret"] as const satisfies readonly LintClass[];
function scan(field: string, s: string, ds: Array<[LintClass, Detector]>): Finding[] {
  const out: Finding[] = [];
  for (const [c, d] of ds) for (const at of [...new Set(d(s))].sort((a, b) => a - b)) out.push({ class: c, field, at });
  return out;
}

/** One text part (a script, a cue file's text, a frame label) through the text classes. */
export function lintText(field: string, text: string, o: LintOptions): LintResult {
  if (typeof text !== "string") strict.no("text is not text");
  return summarize(scan(field, text, detectors(o)), TEXT_CLASSES);
}

/** What leaves for YouTube, as `hub-post` will send it and the card shows it (§ 8.2's canonical input). */
export interface PublicText {
  title: string; description: string; tags: string[];
  /** The burned-in cue texts in order, and the script exactly as it was sent to TTS. */
  cues: string[]; narrated: string;
  synthetic_media: boolean; made_for_kids: boolean; privacy: string;
}

/** The whole lint on a post. Pass only when every class has 0 hits. */
export function lintPost(p: PublicText, o: LintOptions): LintResult {
  const ds = detectors(o);
  const f: Finding[] = [];
  const form = (field: string, at = 0) => f.push({ class: "form", field, at });
  const isStr = (v: unknown): v is string => typeof v === "string";

  if (!isStr(p.title)) form("title");
  else {
    const n = Array.from(p.title).length;
    // Not NFC: what was checked would not be the bytes a renormalizing service posts.
    if (n === 0 || n > FORM.title || p.title.trim() !== p.title || p.title.normalize("NFC") !== p.title) form("title");
    for (const m of p.title.matchAll(/[<>\n\r\t]/g)) form("title", cpAt(p.title, m.index!));
    f.push(...scan("title", p.title, ds));
  }
  if (!isStr(p.description)) form("description");
  else {
    if (Array.from(p.description).length > FORM.description || p.description.normalize("NFC") !== p.description) form("description");
    for (const m of p.description.matchAll(/[<>]/g)) form("description", cpAt(p.description, m.index!));
    f.push(...scan("description", p.description, ds));
    const lines = p.description.replace(/\s+$/u, "").split("\n");
    if (lines[lines.length - 1] !== DISCLOSURE || lines.length < 3 || lines[lines.length - 2] !== "") f.push({ class: "disclosure", field: "description", at: Array.from(p.description).length });
  }
  if (!Array.isArray(p.tags) || p.tags.length > FORM.tags) form("tags");
  else {
    const seen = new Set<string>(); let total = 0;
    p.tags.forEach((t, i) => {
      const field = `tags[${i}]`;
      if (!isStr(t)) { form(field); return; }
      const n = Array.from(t).length;
      total += n + (/\s/.test(t) ? 2 : 0) + (i > 0 ? 1 : 0);
      if (n === 0 || n > FORM.tag || t.trim() !== t || t.normalize("NFC") !== t || /[<>,"\n\r\t]/.test(t) || seen.has(t.toLowerCase())) form(field);
      seen.add(t.toLowerCase());
      f.push(...scan(field, t, ds));
    });
    if (total > FORM.tagsTotal) form("tags");
  }
  if (p.synthetic_media !== true) f.push({ class: "disclosure", field: "synthetic_media", at: 0 });
  if (p.made_for_kids !== false) f.push({ class: "disclosure", field: "made_for_kids", at: 0 });
  if (p.privacy !== "private") f.push({ class: "disclosure", field: "privacy", at: 0 });

  const cues = Array.isArray(p.cues) && p.cues.every(isStr) ? p.cues : null;
  if (!cues || !isStr(p.narrated)) f.push({ class: "captions", field: "cues", at: 0 });
  else {
    cues.forEach((c, i) => f.push(...scan(`cues[${i}]`, c, ds)));
    f.push(...scan("narrated", p.narrated, ds));
    const eq = checkCuesEqualScript(cues, p.narrated);
    if (eq.status === "fail") for (let k = 0; k < Math.min(1000, Math.max(1, eq.measured)); k++) f.push({ class: "captions", field: "cues", at: k });
  }
  return summarize(f, LINT_CLASSES, { disclosure: `Missing or wrong: ${[...new Set(f.filter((x) => x.class === "disclosure").map((x) => x.field))].join(", ")}.` });
}
