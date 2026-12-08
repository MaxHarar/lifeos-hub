/**
 * passkey.test.ts: approvals need proof that he is at the device (ISA ISC-110).
 *
 * A software authenticator stands in for the phone: a real P-256 key that signs exactly what a passkey
 * signs. Every refusal here was written to fail on a door that takes a bare "approved".
 */
import { describe, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDoor, type Runner } from "../door/door";
import { b64u, cbor, derToRaw, Passkeys, unb64u } from "../door/passkey";

const RP = "hub.test", ORIGIN = "https://hub.test:8443", HOST = "hub.test:8443", PRINCIPAL = "max@example.com", REMOTE = "100.64.0.9";
const sha = (b: Uint8Array | string) => new Uint8Array(createHash("sha256").update(b).digest());
const cat = (...p: Uint8Array[]) => { const o = new Uint8Array(p.reduce((n, x) => n + x.length, 0)); let at = 0; for (const x of p) { o.set(x, at); at += x.length; } return o; };

// The least CBOR an authenticator writes.
const head = (major: number, n: number) => (n < 24 ? Uint8Array.of((major << 5) | n) : n < 256 ? Uint8Array.of((major << 5) | 24, n) : Uint8Array.of((major << 5) | 25, n >> 8, n & 255));
const enc = (v: unknown): Uint8Array => {
  if (typeof v === "number") return v >= 0 ? head(0, v) : head(1, -1 - v);
  if (typeof v === "string") { const b = new TextEncoder().encode(v); return cat(head(3, b.length), b); }
  if (v instanceof Uint8Array) return cat(head(2, v.length), v);
  if (v instanceof Map) return cat(head(5, v.size), ...[...v].flatMap(([k, x]) => [enc(k), enc(x)]));
  throw new Error("unsupported");
};
const rawToDer = (raw: Uint8Array) => { const int = (b: Uint8Array) => { let v = b; while (v.length > 1 && v[0] === 0 && !(v[1]! & 0x80)) v = v.slice(1); if (v[0]! & 0x80) v = cat(Uint8Array.of(0), v); return cat(Uint8Array.of(2, v.length), v); }; const body = cat(int(raw.slice(0, 32)), int(raw.slice(32))); return cat(Uint8Array.of(0x30, body.length), body); };

async function authenticator(o: { rpId?: string; origin?: string } = {}) {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const jwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  const id = new Uint8Array(randomBytes(16)), rpHash = sha(o.rpId ?? RP), origin = o.origin ?? ORIGIN;
  const u32 = (n: number) => Uint8Array.of(n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255);
  const client = (type: string, challenge: string, from = origin) => new TextEncoder().encode(JSON.stringify({ type, challenge, origin: from, crossOrigin: false }));
  return {
    id: b64u(id),
    create(challenge: string, flags = 0x45) {
      const cose = new Map<number, unknown>([[1, 2], [3, -7], [-1, 1], [-2, unb64u(jwk.x!)], [-3, unb64u(jwk.y!)]]);
      const authData = cat(rpHash, Uint8Array.of(flags), u32(0), new Uint8Array(16), Uint8Array.of(0, id.length), id, enc(cose));
      return { clientDataJSON: b64u(client("webauthn.create", challenge)), attestationObject: b64u(enc(new Map<string, unknown>([["fmt", "none"], ["attStmt", new Map()], ["authData", authData]]))) };
    },
    async get(challenge: string, x: { flags?: number; count?: number; origin?: string; type?: string } = {}) {
      const authData = cat(rpHash, Uint8Array.of(x.flags ?? 0x05), u32(x.count ?? 0)), cdj = client(x.type ?? "webauthn.get", challenge, x.origin);
      const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, cat(authData, sha(cdj))));
      return { id: b64u(id), clientDataJSON: b64u(cdj), authenticatorData: b64u(authData), signature: b64u(rawToDer(sig)) };
    },
  };
}
const dir = () => mkdtempSync(join(tmpdir(), "hub-passkey-"));
const keys = (now?: () => number) => new Passkeys(dir(), { rpId: RP, origins: [ORIGIN], now });
async function enrolled(now?: () => number) {
  const k = keys(now), a = await authenticator();
  const o = k.registerOptions(k.openEnrollment()) as { challenge: string };
  expect(k.register(a.create(o.challenge), "iphone")).toBe("ok");
  return { k, a };
}

describe("passkey", () => {
  test("a key added while enrollment is open approves its own card", async () => {
    const { k, a } = await enrolled();
    const o = k.approveOptions(7, "h7") as { challenge: string; rpId: string; allowCredentials: Array<{ id: string }> };
    expect(o.rpId).toBe(RP);
    expect(o.allowCredentials.map((c) => c.id)).toEqual([a.id]);
    expect(await k.verifyApproval(7, "h7", await a.get(o.challenge))).toBe("ok");
  });

  test("bound to the card: a signature for one card does not approve another, or another action", async () => {
    const { k, a } = await enrolled();
    const one = k.approveOptions(1, "h1") as { challenge: string };
    expect(await k.verifyApproval(2, "h1", await a.get(one.challenge))).toBe("bad_challenge");
    const two = k.approveOptions(1, "h1") as { challenge: string };
    expect(await k.verifyApproval(1, "other-action", await a.get(two.challenge))).toBe("bad_challenge");
  });

  test("single use: the same signature is refused the second time", async () => {
    const { k, a } = await enrolled();
    const o = k.approveOptions(3, "h3") as { challenge: string };
    const proof = await a.get(o.challenge);
    expect(await k.verifyApproval(3, "h3", proof)).toBe("ok");
    expect(await k.verifyApproval(3, "h3", proof)).toBe("bad_challenge");
  });

  test("a challenge the door never issued, or one that has expired, is refused", async () => {
    let t = 1_000_000;
    const { k, a } = await enrolled(() => t);
    expect(await k.verifyApproval(4, "h4", await a.get(b64u(new Uint8Array(randomBytes(32)))))).toBe("bad_challenge");
    const o = k.approveOptions(4, "h4") as { challenge: string };
    t += 121_000;
    expect(await k.verifyApproval(4, "h4", await a.get(o.challenge))).toBe("bad_challenge");
  });

  test("no person check, another site, another page, a registration replayed as an approval: all refused", async () => {
    const { k, a } = await enrolled();
    const ch = () => (k.approveOptions(5, "h5") as { challenge: string }).challenge;
    expect(await k.verifyApproval(5, "h5", await a.get(ch(), { flags: 0x01 }))).toBe("no_person_check");
    expect(await k.verifyApproval(5, "h5", await a.get(ch(), { origin: "https://evil.example" }))).toBe("bad_origin");
    expect(await k.verifyApproval(5, "h5", await a.get(ch(), { type: "webauthn.create" }))).toBe("malformed");
    const elsewhere = await authenticator({ rpId: "other.test" });
    const withKnownId = { ...(await elsewhere.get(ch())), id: a.id };
    expect(await k.verifyApproval(5, "h5", withKnownId)).toBe("bad_site");
  });

  test("a signature from a different key, a tampered signature and an unknown key are refused", async () => {
    const { k, a } = await enrolled();
    const ch = () => (k.approveOptions(6, "h6") as { challenge: string }).challenge;
    const stranger = await authenticator();
    expect(await k.verifyApproval(6, "h6", await stranger.get(ch()))).toBe("unknown_passkey");
    expect(await k.verifyApproval(6, "h6", { ...(await stranger.get(ch())), id: a.id })).toBe("bad_signature");
    const good = await a.get(ch()), sig = unb64u(good.signature); sig[sig.length - 1]! ^= 1;
    expect(["bad_signature", "malformed"]).toContain(await k.verifyApproval(6, "h6", { ...good, signature: b64u(sig) }));
    expect(await k.verifyApproval(6, "h6", null)).toBe("malformed");
  });

  test("a counter that goes backwards is a copied key", async () => {
    const { k, a } = await enrolled();
    const ch = () => (k.approveOptions(8, "h8") as { challenge: string }).challenge;
    expect(await k.verifyApproval(8, "h8", await a.get(ch(), { count: 5 }))).toBe("ok");
    expect(await k.verifyApproval(8, "h8", await a.get(ch(), { count: 5 }))).toBe("copied_passkey");
    expect(await k.verifyApproval(8, "h8", await a.get(ch(), { count: 6 }))).toBe("ok");
  });

  test("enrollment: closed by default, open only until its time, and a key must come with a person check", async () => {
    let t = 5_000_000;
    const k = keys(() => t), a = await authenticator();
    expect(k.registerOptions()).toBe("enroll_closed");
    expect(k.approveOptions(1, "h")).toBeNull();
    const code = k.openEnrollment(60_000);
    expect(k.registerOptions()).toBe("bad_code");
    const o = k.registerOptions(code) as { challenge: string; pubKeyCredParams: Array<{ alg: number }>; authenticatorSelection: { userVerification: string } };
    expect(o.pubKeyCredParams).toEqual([{ type: "public-key", alg: -7 }] as never);
    expect(o.authenticatorSelection.userVerification).toBe("required");
    expect(k.register(a.create(o.challenge, 0x41), "iphone")).toBe("no_person_check");
    const again = k.registerOptions(code) as { challenge: string };
    t += 61_000;
    expect(k.register(a.create(again.challenge), "iphone")).toBe("enroll_closed");
    expect(k.count()).toBe(0);
  });

  test("keys survive a restart, in a file only the owner can read", async () => {
    const d = dir(), k = new Passkeys(d, { rpId: RP, origins: [ORIGIN] }), a = await authenticator();
    expect(k.register(a.create((k.registerOptions(k.openEnrollment()) as { challenge: string }).challenge), "iphone")).toBe("ok");
    const { statSync } = await import("node:fs");
    expect(statSync(join(d, "passkeys.json")).mode & 0o777).toBe(0o600);
    const back = new Passkeys(d, { rpId: RP, origins: [ORIGIN] });
    expect(back.count()).toBe(1);
    const o = back.approveOptions(9, "h9") as { challenge: string };
    expect(await back.verifyApproval(9, "h9", await a.get(o.challenge))).toBe("ok");
  });

  test("the setup code: a wrong one is refused, five wrong ones shut the window, and the code is never guessable by retry", async () => {
    const k = keys(), code = k.openEnrollment(600_000, "424242");
    for (let i = 0; i < 4; i++) expect(k.registerOptions("000000")).toBe("bad_code");
    expect(k.enrollOpen()).toBe(true);
    expect(k.registerOptions("000001")).toBe("enroll_closed");
    expect(k.enrollOpen()).toBe(false);
    expect(k.registerOptions(code)).toBe("enroll_closed");
  });

  test("the wrong-code limit holds when the window file cannot be rewritten or removed, and the file never holds the code", async () => {
    const d = dir(), k = new Passkeys(d, { rpId: RP, origins: [ORIGIN] }), code = k.openEnrollment(600_000, "135790");
    const { readFileSync, chmodSync } = await import("node:fs");
    expect(readFileSync(join(d, "passkey-enroll"), "utf8")).not.toContain("135790");
    chmodSync(join(d, "passkey-enroll"), 0o400); chmodSync(d, 0o500); // neither rewritable nor removable
    try {
      // The count cannot be written down, so the first wrong code shuts the window outright.
      expect(k.registerOptions("000000")).toBe("enroll_closed");
      expect(k.registerOptions(code)).toBe("enroll_closed");
      expect(k.enrollOpen()).toBe(false);
    } finally { chmodSync(d, 0o700); }
  });

  test("one opening adds one key: the window is shut before the key is kept, and a second key is refused", async () => {
    const k = keys(), a = await authenticator(), b = await authenticator(), code = k.openEnrollment();
    const o1 = k.registerOptions(code) as { challenge: string };
    expect(k.register(a.create(o1.challenge), "iphone")).toBe("ok");
    expect(k.enrollOpen()).toBe(false);
    expect(k.registerOptions(code)).toBe("enroll_closed");
    expect(k.register(b.create("anything"), "other")).not.toBe("ok");
    expect(k.count()).toBe(1);
  });

  test("asking again for a card's challenge cancels the earlier one, and the store never grows without bound", async () => {
    const { k, a } = await enrolled();
    const first = k.approveOptions(11, "h11") as { challenge: string };
    const second = k.approveOptions(11, "h11") as { challenge: string };
    expect(await k.verifyApproval(11, "h11", await a.get(first.challenge))).toBe("bad_challenge");
    const third = k.approveOptions(11, "h11") as { challenge: string };
    for (let i = 100; i < 400; i++) k.approveOptions(i, "h");
    expect(await k.verifyApproval(11, "h11", await a.get(third.challenge))).toBe("bad_challenge");
    expect(second.challenge).not.toBe(third.challenge);
  });

  test("client data that is not an object is refused, not thrown", async () => {
    const { k, a } = await enrolled();
    const o = k.approveOptions(12, "h12") as { challenge: string };
    const good = await a.get(o.challenge);
    k.openEnrollment();
    for (const odd of ["éééééé", "12345", "1234567", 123456, null, { a: 1 }]) expect(["bad_code", "enroll_closed"]).toContain(k.registerOptions(odd) as string);
    for (const raw of ["null", "7", '"x"', "[]"]) expect(await k.verifyApproval(12, "h12", { ...good, clientDataJSON: b64u(new TextEncoder().encode(raw)) })).toBe("malformed");
    k.openEnrollment();
    expect(k.register({ clientDataJSON: b64u(new TextEncoder().encode("null")), attestationObject: "AA" }, "x")).toBe("malformed");
  });

  test("a key file that cannot be read stops the door instead of being treated as empty", async () => {
    const d = dir(); const { writeFileSync } = await import("node:fs");
    writeFileSync(join(d, "passkeys.json"), "{not json");
    expect(() => new Passkeys(d, { rpId: RP, origins: [ORIGIN] })).toThrow();
    writeFileSync(join(d, "passkeys.json"), JSON.stringify([{ id: 1 }]));
    expect(() => new Passkeys(d, { rpId: RP, origins: [ORIGIN] })).toThrow();
  });

  test("a signature that is not strictly formed is refused", () => {
    const ok = Uint8Array.of(0x30, 6, 2, 1, 1, 2, 1, 1, 0, 0).slice(0, 8);
    expect(derToRaw(ok)[31]).toBe(1);
    expect(() => derToRaw(Uint8Array.of(0x30, 6, 2, 1, 1, 2, 1, 1, 0xff))).toThrow();        // trailing byte
    expect(() => derToRaw(Uint8Array.of(0x30, 6, 2, 1, 0x80, 2, 1, 1))).toThrow();           // negative
    expect(() => derToRaw(Uint8Array.of(0x30, 7, 2, 2, 0, 1, 2, 1, 1))).toThrow();           // padded more than needed
    expect(() => derToRaw(Uint8Array.of(0x30, 0x81, 6, 2, 1, 1, 2, 1, 1))).toThrow();        // long-form length
  });

  test("the decoders refuse what they do not understand", () => {
    expect(() => cbor(Uint8Array.of(0xc0))).toThrow();
    expect(() => cbor(Uint8Array.of(0x58, 200, 1))).toThrow();
    expect(() => derToRaw(Uint8Array.of(1, 2, 3))).toThrow();
  });
});

// ── Through the door ────────────────────────────────────────────────────────
function door() {
  const d = dir(), ran: unknown[] = [];
  const run: Runner = async ({ requestApproval, onToolUse, text }) => {
    const input = { command: `do ${text}` }, id = `toolu_${text}`;
    onToolUse(id, "Bash", input);
    const r = await requestApproval!("Bash", input, id);
    if (r.behavior === "allow") { ran.push(input); return { ok: true, text: "Done." }; }
    return { ok: true, text: `Not done: ${r.message}` };
  };
  const dr = createDoor({ stateDir: d, principalLogin: PRINCIPAL, allowedHosts: [HOST], allowedOrigins: [ORIGIN], identify: async () => PRINCIPAL, isLocal: () => false, run, seenWaitMs: 30, stopGraceMs: 50, log: () => {}, approvals: { windowMs: 5000 }, passkey: { rpId: RP } });
  const call = (path: string, init: RequestInit = {}) => { const h = new Headers(init.headers); h.set("host", HOST); return dr.handle(new Request(`https://${HOST}${path}`, { ...init, headers: h }), REMOTE); };
  const post = (path: string, body: unknown) => call(path, { method: "POST", headers: { "content-type": "application/json", "x-hub-token": dr.thread.state.token, origin: ORIGIN }, body: JSON.stringify(body) });
  const waiting = async (text: string) => { const res = await post("/ask", { text, device: "phone" }); for (let i = 0; i < 400 && !dr.approvals!.pending().some((p) => p.detail.includes(text)); i++) await Bun.sleep(5); return { res, card: dr.approvals!.pending().find((p) => p.detail.includes(text))! }; };
  const enroll = async () => { const a = await authenticator(); const code = dr.passkeys!.openEnrollment(); const o = await (await post("/passkey/register/options", { device: "phone", code })).json(); const r = await post("/passkey/register", { ...a.create(o.challenge), device: "phone" }); return { a, status: r.status }; };
  return { dr, ran, call, post, waiting, enroll };
}

describe("presence at the door (ISC-110)", () => {
  test("presence: an approval with no passkey proof is refused and nothing runs", async () => {
    const d = door(); await d.enroll();
    const { res, card } = await d.waiting("alpha");
    const bare = await d.post("/approve", { id: card.id, decision: "approved", hash: card.hash, device: "phone" });
    expect(bare.status).toBe(403);
    expect((await bare.json()).error.code).toBe("presence_required");
    expect(d.ran).toHaveLength(0);
    expect(d.dr.approvals!.pending()).toHaveLength(1);
    await d.post("/approve", { id: card.id, decision: "denied", hash: card.hash, device: "phone" });
    await res.text();
  });

  test("with his passkey the stated action runs once; a denial needs no passkey", async () => {
    const d = door(); const { a, status } = await d.enroll();
    expect(status).toBe(200);
    const one = await d.waiting("beta");
    const o = await (await d.post("/approve/challenge", { id: one.card.id, hash: one.card.hash })).json();
    const ok = await d.post("/approve", { id: one.card.id, decision: "approved", hash: one.card.hash, device: "phone", assertion: await a.get(o.challenge) });
    expect(ok.status).toBe(200);
    await one.res.text();
    expect(d.ran).toEqual([{ command: "do beta" }]);
    const two = await d.waiting("gamma");
    expect((await d.post("/approve", { id: two.card.id, decision: "denied", hash: two.card.hash, device: "phone" })).status).toBe(200);
    await two.res.text();
    expect(d.ran).toHaveLength(1);
  });

  test("proof made for one card is refused on the next card", async () => {
    const d = door(); const { a } = await d.enroll();
    const one = await d.waiting("delta");
    const o = await (await d.post("/approve/challenge", { id: one.card.id, hash: one.card.hash })).json();
    const proof = await a.get(o.challenge);
    await d.post("/approve", { id: one.card.id, decision: "denied", hash: one.card.hash, device: "phone" });
    await one.res.text();
    const two = await d.waiting("epsilon");
    expect((await d.post("/approve", { id: two.card.id, decision: "approved", hash: two.card.hash, device: "phone", assertion: proof })).status).toBe(403);
    expect(d.ran).toHaveLength(0);
    await d.post("/approve", { id: two.card.id, decision: "denied", hash: two.card.hash, device: "phone" });
    await two.res.text();
  });

  test("no passkey yet: nothing can be approved, and the door says why", async () => {
    const d = door();
    expect(await (await d.call("/passkey")).json()).toEqual({ required: true, enrolled: false, enroll_open: false, rp_id: RP });
    const { res, card } = await d.waiting("zeta");
    const ch = await d.post("/approve/challenge", { id: card.id, hash: card.hash });
    expect(ch.status).toBe(409);
    expect((await ch.json()).error.code).toBe("passkey_not_set_up");
    expect((await d.post("/approve", { id: card.id, decision: "approved", hash: card.hash, device: "phone" })).status).toBe(403);
    expect((await d.post("/approve/challenge", { id: card.id, hash: "not-this-card" })).status).toBe(409);
    expect((await d.post("/approve/challenge", { id: 9999, hash: card.hash })).status).toBe(404);
    await d.post("/approve", { id: card.id, decision: "denied", hash: card.hash, device: "phone" });
    await res.text();
  });

  test("adding a passkey: refused while closed, and the opening is used up by one key", async () => {
    const d = door();
    expect((await d.post("/passkey/register/options", { device: "phone" })).status).toBe(403);
    expect((await d.enroll()).status).toBe(200);
    expect((await (await d.call("/passkey")).json()).enroll_open).toBe(false);
    expect((await d.post("/passkey/register/options", { device: "phone" })).status).toBe(403);
    const b = await authenticator();
    expect((await d.post("/passkey/register", { ...b.create("made-up"), device: "phone" })).status).toBe(403);
    expect(d.dr.passkeys!.count()).toBe(1);
  });
});
