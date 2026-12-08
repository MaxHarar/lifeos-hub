/**
 * passkey.ts: proof that Max himself is at the device, asked for on every approval (ISA ISC-110).
 *
 * Being on the tailnet says which device is calling. It does not say who is holding it. A passkey does:
 * the phone signs a one-time challenge only after Face ID, Touch ID or the device passcode, and the
 * private key never leaves the device. The door keeps the public half and checks the signature.
 *
 * Each approval gets its own challenge, tied to that card's id and the hash of the exact action it showed.
 * A signature made for one card cannot approve another, and no challenge works twice.
 *
 * A new passkey can be added only while enrollment is open, and only by someone who knows the one-time
 * code printed when it was opened. Opening it takes a command run from the Mac over SSH
 * (deploy/passkey.ts), so a page or a stolen session on the tailnet can neither open the window nor use
 * one Max opened: it does not have the code, and five wrong codes shut the window.
 *
 * Only ES256 (P-256) keys are accepted, which is what phones and laptops make. No attestation is asked
 * for or checked: the door trusts the key because enrollment was opened by hand, not because of who made
 * the authenticator.
 */
import { createHash, randomBytes, randomInt, scryptSync, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const b64u = (b: Uint8Array): string => Buffer.from(b).toString("base64url");
export const unb64u = (s: string): Uint8Array => new Uint8Array(Buffer.from(s, "base64url"));
const sha256 = (b: Uint8Array | string): Uint8Array => new Uint8Array(createHash("sha256").update(b).digest());
const same = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((v, i) => v === b[i]);

/** The few CBOR shapes an attestation object and a COSE key use. Anything else is refused. */
export function cbor(buf: Uint8Array, at = 0): { value: unknown; end: number } {
  if (at >= buf.length) throw new Error("cbor: ran out of bytes");
  const head = buf[at]!, major = head >> 5, info = head & 31;
  let n = info, p = at + 1;
  if (info >= 24 && info <= 27) { const len = 1 << (info - 24); if (p + len > buf.length) throw new Error("cbor: ran out of bytes"); n = 0; for (let i = 0; i < len; i++) n = n * 256 + buf[p + i]!; p += len; }
  else if (info > 27) throw new Error("cbor: unsupported length");
  if (major === 0) return { value: n, end: p };
  if (major === 1) return { value: -1 - n, end: p };
  if (major === 2 || major === 3) { if (p + n > buf.length) throw new Error("cbor: ran out of bytes"); const bytes = buf.slice(p, p + n); return { value: major === 2 ? bytes : new TextDecoder().decode(bytes), end: p + n }; }
  if (major === 4) { const out: unknown[] = []; for (let i = 0; i < n; i++) { const r = cbor(buf, p); out.push(r.value); p = r.end; } return { value: out, end: p }; }
  if (major === 5) { const out = new Map<unknown, unknown>(); for (let i = 0; i < n; i++) { const k = cbor(buf, p); const v = cbor(buf, k.end); out.set(k.value, v.value); p = v.end; } return { value: out, end: p }; }
  if (major === 7 && (info === 20 || info === 21 || info === 22)) return { value: info === 22 ? null : info === 21, end: p };
  throw new Error("cbor: unsupported type");
}

export interface AuthData { rpIdHash: Uint8Array; present: boolean; verified: boolean; signCount: number; credentialId?: Uint8Array; key?: { x: Uint8Array; y: Uint8Array } }
/** What the authenticator says about itself: which site, whether a person was checked, and (when enrolling) the new key. */
export function parseAuthData(a: Uint8Array): AuthData {
  if (a.length < 37) throw new Error("authenticator data is too short");
  const flags = a[32]!;
  const out: AuthData = { rpIdHash: a.slice(0, 32), present: (flags & 0x01) !== 0, verified: (flags & 0x04) !== 0, signCount: new DataView(a.buffer, a.byteOffset + 33, 4).getUint32(0) };
  if (flags & 0x40) {
    if (a.length < 55) throw new Error("authenticator data is too short for a key");
    const idLen = (a[53]! << 8) | a[54]!;
    if (a.length < 55 + idLen) throw new Error("authenticator data is too short for its key id");
    out.credentialId = a.slice(55, 55 + idLen);
    const cose = cbor(a, 55 + idLen).value;
    if (!(cose instanceof Map) || cose.get(1) !== 2 || cose.get(3) !== -7 || cose.get(-1) !== 1) throw new Error("only ES256 passkeys are accepted");
    const x = cose.get(-2), y = cose.get(-3);
    if (!(x instanceof Uint8Array) || !(y instanceof Uint8Array) || x.length !== 32 || y.length !== 32) throw new Error("the passkey's public key is malformed");
    out.key = { x, y };
  }
  return out;
}

/** An ES256 signature arrives as ASN.1 DER; the verifier wants the two 32-byte numbers side by side. */
export function derToRaw(der: Uint8Array): Uint8Array {
  const bad = () => new Error("the signature is malformed");
  // A P-256 signature is at most 72 bytes, so every length fits in one byte. Anything else is not one.
  if (der.length < 8 || der.length > 72 || der[0] !== 0x30 || der[1] !== der.length - 2) throw bad();
  let p = 2;
  const int = (): Uint8Array => {
    if (der[p] !== 0x02) throw bad();
    const len = der[p + 1]!;
    if (len === 0 || len > 33 || p + 2 + len > der.length) throw bad();
    let v = der.slice(p + 2, p + 2 + len); p += 2 + len;
    if (v[0]! & 0x80) throw bad(); // negative
    if (v.length > 1 && v[0] === 0 && !(v[1]! & 0x80)) throw bad(); // padded more than needed
    if (v[0] === 0) v = v.slice(1);
    if (v.length > 32) throw bad();
    const out = new Uint8Array(32); out.set(v, 32 - v.length); return out;
  };
  const r = int(), s = int();
  if (p !== der.length) throw bad();
  const raw = new Uint8Array(64); raw.set(r, 0); raw.set(s, 32);
  return raw;
}

export interface Credential { id: string; x: string; y: string; signCount: number; added: string; device: string }
export interface PasskeyConfig { rpId: string; origins: string[]; now?: () => number }
type Challenge = { kind: "register" } | { kind: "approve"; approvalId: number; hash: string };
/** Why a check failed, as a short code the door turns into a refusal. */
export type Refusal = "enroll_closed" | "bad_code" | "bad_challenge" | "bad_origin" | "bad_site" | "no_person_check" | "bad_key" | "unknown_passkey" | "bad_signature" | "copied_passkey" | "malformed";

export const CHALLENGE_MS = 120_000;
export const ENROLL_MS = 10 * 60_000;
/** Wrong codes allowed before an open window shuts. */
export const CODE_TRIES = 5;
/** The most challenges held at once. One per waiting card and one for adding a key is all that is ever needed. */
export const MAX_CHALLENGES = 64;
/** The window file never holds the code itself, only a slow salted hash of it, so reading the file does not give the code inside the ten minutes it is good for. */
type Window = { until: number; salt: string; hash: string; tries: number };
export const codeHash = (code: string, salt: string): string => scryptSync(code, Buffer.from(salt, "hex"), 32, { N: 16384, r: 8, p: 1 }).toString("hex");

export class Passkeys {
  private creds: Credential[] = [];
  private challenges = new Map<string, Challenge & { expires: number }>();
  private readonly file: string;
  private readonly windowFile: string;
  private readonly now: () => number;
  /** Wrong codes counted in memory as well, per window, so the limit holds even when the file cannot be rewritten. */
  private misses = new Map<string, number>();
  /** Windows this door has shut and could not remove from disk. They stay shut. */
  private shut = new Set<string>();

  constructor(private readonly stateDir: string, private readonly cfg: PasskeyConfig) {
    this.file = join(stateDir, "passkeys.json");
    this.windowFile = join(stateDir, "passkey-enroll");
    this.now = cfg.now ?? Date.now;
    // A key file that is there but cannot be read stops the door. Treating it as empty would let the next
    // key added overwrite every key already in it.
    if (existsSync(this.file)) {
      let v: unknown;
      try { v = JSON.parse(readFileSync(this.file, "utf8")); } catch { throw new Error(`${this.file} cannot be read as a list of passkeys; fix or remove it by hand`); }
      if (!Array.isArray(v) || v.some((c) => typeof c?.id !== "string" || typeof c?.x !== "string" || typeof c?.y !== "string" || typeof c?.signCount !== "number")) throw new Error(`${this.file} is not a list of passkeys; fix or remove it by hand`);
      this.creds = v as Credential[];
    }
  }

  get rpId(): string { return this.cfg.rpId; }
  count(): number { return this.creds.length; }
  /** The window file: when it shuts, the one-time code, and how many wrong codes are left. Written from the Mac, by hand. */
  private window(): Window | null {
    try {
      const w = JSON.parse(readFileSync(this.windowFile, "utf8")) as Partial<Window>;
      if (typeof w.until !== "number" || typeof w.salt !== "string" || !/^[0-9a-f]{32}$/.test(w.salt) || typeof w.hash !== "string" || !/^[0-9a-f]{64}$/.test(w.hash) || typeof w.tries !== "number") return null;
      if (this.shut.has(w.hash) || (this.misses.get(w.hash) ?? 0) >= CODE_TRIES) return null;
      return w.until > this.now() && w.tries > 0 ? (w as Window) : null;
    } catch { return null; }
  }
  enrollOpen(): boolean { return this.window() !== null; }
  /** Opens the window and returns its code. Used by tests and the local door; on the hub the Mac writes the file. */
  openEnrollment(ms = ENROLL_MS, code = String(randomInt(0, 1_000_000)).padStart(6, "0")): string {
    const salt = randomBytes(16).toString("hex");
    writeFileSync(this.windowFile, JSON.stringify({ until: this.now() + ms, salt, hash: codeHash(code, salt), tries: CODE_TRIES }), { mode: 0o600 });
    return code;
  }
  /** Shuts the window. Throws when the file cannot be removed, so a caller never goes on with it open. */
  closeEnrollment(): void { rmSync(this.windowFile, { force: true }); if (existsSync(this.windowFile)) throw new Error("the passkey window could not be shut"); }
  /** True for the right code. A wrong one costs a try, and the last try shuts the window. */
  private codeOk(code: unknown): boolean {
    const w = this.window();
    if (!w) return false;
    const given = typeof code === "string" ? code.trim() : "";
    if (/^\d{6}$/.test(given) && timingSafeEqual(Buffer.from(codeHash(given, w.salt), "hex"), Buffer.from(w.hash, "hex"))) return true;
    // A wrong code is counted in memory first, then on disk. If the disk will not take it, the window is
    // shut in memory, so a file that cannot be rewritten or removed never leaves the limit open.
    const missed = (this.misses.get(w.hash) ?? 0) + 1;
    this.misses.set(w.hash, missed);
    try {
      if (w.tries <= 1 || missed >= CODE_TRIES) { this.shut.add(w.hash); this.closeEnrollment(); }
      else writeFileSync(this.windowFile, JSON.stringify({ ...w, tries: w.tries - 1 }), { mode: 0o600 });
    } catch { this.shut.add(w.hash); }
    return false;
  }

  private issue(c: Challenge): string {
    for (const [k, v] of this.challenges) {
      // One live challenge per card and one for adding a key: asking again replaces the last.
      const sameUse = v.kind === c.kind && (c.kind === "register" || (v.kind === "approve" && v.approvalId === c.approvalId));
      if (v.expires <= this.now() || sameUse) this.challenges.delete(k);
    }
    while (this.challenges.size >= MAX_CHALLENGES) this.challenges.delete(this.challenges.keys().next().value as string);
    const challenge = b64u(randomBytes(32));
    this.challenges.set(challenge, { ...c, expires: this.now() + CHALLENGE_MS });
    return challenge;
  }
  /** A challenge is used up by being looked at, whether or not the rest of the check passes. */
  private take(challenge: unknown): (Challenge & { expires: number }) | null {
    if (typeof challenge !== "string") return null;
    const c = this.challenges.get(challenge);
    this.challenges.delete(challenge);
    return c && c.expires > this.now() ? c : null;
  }
  private clientData(raw: Uint8Array, type: string): { challenge: unknown } | Refusal {
    let d: { type?: unknown; challenge?: unknown; origin?: unknown; crossOrigin?: unknown };
    try { d = JSON.parse(new TextDecoder().decode(raw)); } catch { return "malformed"; }
    if (typeof d !== "object" || d === null || d.type !== type) return "malformed";
    if (typeof d.origin !== "string" || !this.cfg.origins.includes(d.origin) || d.crossOrigin === true) return "bad_origin";
    return { challenge: d.challenge };
  }

  registerOptions(code?: unknown): Record<string, unknown> | Refusal {
    if (!this.enrollOpen()) return "enroll_closed";
    if (!this.codeOk(code)) return this.enrollOpen() ? "bad_code" : "enroll_closed";
    return {
      challenge: this.issue({ kind: "register" }), rp: { id: this.cfg.rpId, name: "Sentinel hub" },
      user: { id: b64u(new TextEncoder().encode("principal")), name: "Sentinel approvals", displayName: "Sentinel approvals" },
      pubKeyCredParams: [{ type: "public-key", alg: -7 }], attestation: "none", timeout: 60_000,
      authenticatorSelection: { residentKey: "preferred", userVerification: "required" },
      excludeCredentials: this.creds.map((c) => ({ type: "public-key", id: c.id })),
    };
  }

  register(r: { clientDataJSON?: unknown; attestationObject?: unknown }, device: string): "ok" | "known" | Refusal {
    if (typeof r.clientDataJSON !== "string" || typeof r.attestationObject !== "string") return "malformed";
    const cd = this.clientData(unb64u(r.clientDataJSON), "webauthn.create");
    if (typeof cd === "string") return cd;
    const c = this.take(cd.challenge);
    if (!c || c.kind !== "register") return "bad_challenge";
    // Looked at again here: the window may have shut between the two steps.
    if (!this.enrollOpen()) return "enroll_closed";
    let a: AuthData;
    try {
      const att = cbor(unb64u(r.attestationObject)).value;
      const authData = att instanceof Map ? att.get("authData") : null;
      if (!(authData instanceof Uint8Array)) return "malformed";
      a = parseAuthData(authData);
    } catch { return "bad_key"; }
    if (!same(a.rpIdHash, sha256(this.cfg.rpId))) return "bad_site";
    if (!a.present || !a.verified) return "no_person_check";
    if (!a.credentialId || !a.key) return "bad_key";
    const id = b64u(a.credentialId);
    if (this.creds.some((x) => x.id === id)) return "known";
    // The window shuts before the key is kept: one opening, one key, and never a key with the window left open.
    try { this.closeEnrollment(); } catch { return "enroll_closed"; }
    // Kept on disk first: a key that could not be saved must not be live in memory either.
    const next = [...this.creds, { id, x: b64u(a.key.x), y: b64u(a.key.y), signCount: a.signCount, added: new Date(this.now()).toISOString(), device }];
    this.save(next);
    this.creds = next;
    return "ok";
  }

  /** The challenge for one approval card. Null when no passkey has been added yet. */
  approveOptions(approvalId: number, hash: string): Record<string, unknown> | null {
    if (this.creds.length === 0) return null;
    return { challenge: this.issue({ kind: "approve", approvalId, hash }), rpId: this.cfg.rpId, userVerification: "required", timeout: 60_000, allowCredentials: this.creds.map((c) => ({ type: "public-key", id: c.id })) };
  }

  async verifyApproval(approvalId: number, hash: string, r: { id?: unknown; clientDataJSON?: unknown; authenticatorData?: unknown; signature?: unknown } | null | undefined): Promise<"ok" | Refusal> {
    if (!r || typeof r.id !== "string" || typeof r.clientDataJSON !== "string" || typeof r.authenticatorData !== "string" || typeof r.signature !== "string") return "malformed";
    const rawClient = unb64u(r.clientDataJSON);
    const cd = this.clientData(rawClient, "webauthn.get");
    if (typeof cd === "string") return cd;
    const c = this.take(cd.challenge);
    if (!c || c.kind !== "approve" || c.approvalId !== approvalId || c.hash !== hash) return "bad_challenge";
    const cred = this.creds.find((x) => x.id === r.id);
    if (!cred) return "unknown_passkey";
    const authBytes = unb64u(r.authenticatorData);
    let a: AuthData, sig: Uint8Array;
    try { a = parseAuthData(authBytes); sig = derToRaw(unb64u(r.signature)); } catch { return "malformed"; }
    if (!same(a.rpIdHash, sha256(this.cfg.rpId))) return "bad_site";
    if (!a.present || !a.verified) return "no_person_check";
    const signed = new Uint8Array(authBytes.length + 32); signed.set(authBytes, 0); signed.set(sha256(rawClient), authBytes.length);
    let ok = false;
    try {
      const key = await crypto.subtle.importKey("jwk", { kty: "EC", crv: "P-256", x: cred.x, y: cred.y, ext: true }, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
      ok = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, sig, signed);
    } catch { return "bad_key"; }
    if (!ok) return "bad_signature";
    // A counter that goes backwards means two copies of one key. Passkeys kept in a cloud keychain always say 0.
    if ((a.signCount !== 0 || cred.signCount !== 0) && a.signCount <= cred.signCount) return "copied_passkey";
    if (a.signCount !== cred.signCount) { cred.signCount = a.signCount; try { this.save(this.creds); } catch { /* the proof was good; a counter that could not be written is checked again next time */ } }
    return "ok";
  }

  private save(list: Credential[]): void {
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(list, null, 1), { mode: 0o600 });
    renameSync(tmp, this.file);
    try { chmodSync(this.file, 0o600); } catch { /* the rename kept the mode */ }
  }
}
