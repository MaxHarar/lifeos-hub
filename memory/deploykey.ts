/**
 * deploykey.ts: reading the record repository's deploy keys at GitHub and deciding which one is the hub's write key.
 *
 * Rollback step R3 revokes the hub's write key so the Mac's backup job can push again without a second writer.
 * Revoking whatever id a JSON file names would leave the real key live if the id were wrong (security review M5,
 * 2026-12-08), so the key is matched on id, title, write access and fingerprint before it is touched, and after
 * the revoke no write-enabled deploy key may remain. Nothing here calls GitHub itself: the caller passes `gh`,
 * so tests run against a stand-in and never change a real key.
 */
import { createHash } from "node:crypto";

export interface DeployKey { id: number; title: string; key: string; read_only: boolean }
export type Gh = (args: string[]) => { ok: boolean; out: string; err: string };

/** What the cutover recorded about the hub's write key. */
export interface ExpectedKey { id: string; title: string; fingerprint: string }

/** `SHA256:<base64, no padding>` of an OpenSSH public key line, the form `ssh-keygen -lf` prints; null if not one. */
export function sshFingerprint(pub: string): string | null {
  const [type, blob] = pub.trim().split(/\s+/);
  if (!type || !blob || !/^(ssh-|ecdsa-|sk-)/.test(type) || !/^[A-Za-z0-9+/]+={0,2}$/.test(blob)) return null;
  const bytes = Buffer.from(blob, "base64");
  // The blob starts with the key type as an SSH string: a 4-byte length, then the name.
  const n = bytes.length >= 4 ? bytes.readUInt32BE(0) : -1;
  if (n <= 0 || 4 + n > bytes.length || bytes.subarray(4, 4 + n).toString("latin1") !== type) return null;
  return `SHA256:${createHash("sha256").update(bytes).digest("base64").replace(/=+$/, "")}`;
}

/** The repo's deploy keys, or an error. Every entry's shape is checked before it is trusted. */
export function listDeployKeys(gh: Gh, slug: string): { ok: true; keys: DeployKey[] } | { ok: false; error: string } {
  if (!/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(slug)) return { ok: false, error: `not a repository name: ${slug}` };
  const r = gh(["api", "--paginate", `repos/${slug}/keys`]);
  if (!r.ok) return { ok: false, error: `GitHub did not list the deploy keys of ${slug}: ${r.err.split("\n")[0] || "no answer"}` };
  let parsed: unknown;
  // --paginate prints one JSON array per page; join them into one.
  try { parsed = JSON.parse(`[${r.out.trim().replace(/\]\s*\[/g, "],[")}]`).flat(); } catch { return { ok: false, error: "GitHub's deploy key list is not JSON" }; }
  const keys = parsed as unknown[];
  const bad = keys.find((k) => {
    const o = k as Record<string, unknown>;
    return !o || typeof o.id !== "number" || typeof o.title !== "string" || typeof o.key !== "string" || typeof o.read_only !== "boolean";
  });
  if (bad !== undefined) return { ok: false, error: "an entry in GitHub's deploy key list lacks id, title, key or read_only" };
  return { ok: true, keys: keys as DeployKey[] };
}

/**
 * Whether the listed key with the expected id is the hub's write key: same title, write access, same fingerprint.
 * `absent` when no key has that id (already revoked, or the id is wrong: the caller then checks that no write key
 * is left). Every mismatch is named.
 */
export function matchWriteKey(keys: DeployKey[], want: ExpectedKey): { state: "match" } | { state: "absent" } | { state: "mismatch"; why: string[] } {
  const k = keys.find((x) => String(x.id) === want.id);
  if (!k) return { state: "absent" };
  const why: string[] = [];
  if (k.title !== want.title) why.push(`title "${k.title}", expected "${want.title}"`);
  if (k.read_only) why.push("it is read-only, so it is not the write key");
  const fp = sshFingerprint(k.key);
  if (fp !== want.fingerprint) why.push(`fingerprint ${fp ?? "unreadable"}, expected ${want.fingerprint}`);
  return why.length ? { state: "mismatch", why } : { state: "match" };
}

/** The write-enabled deploy keys, as `id "title"` labels. */
export const writeKeys = (keys: DeployKey[]): string[] => keys.filter((k) => !k.read_only).map((k) => `${k.id} "${k.title}"`);

export interface RevokeResult { ok: boolean; action: string; post: string }

/**
 * R3's decision. With `dry` nothing is deleted. A matched key is deleted; an absent one is not; a mismatch is
 * refused. In every case the step holds only when GitHub then lists no write-enabled deploy key, so the Mac's
 * backup job cannot become a second writer beside a live hub key.
 */
export function revokeWriteKey(gh: Gh, slug: string, want: ExpectedKey | null, dry: boolean): RevokeResult {
  const before = listDeployKeys(gh, slug);
  if (!before.ok) return { ok: false, action: "none", post: before.error };
  let action = "none";
  if (want) {
    const m = matchWriteKey(before.keys, want);
    if (m.state === "mismatch") return { ok: false, action: `refused to revoke key ${want.id}: ${m.why.join("; ")}`, post: `write keys listed: ${writeKeys(before.keys).join(", ") || "none"}` };
    if (m.state === "match") {
      if (dry) return { ok: true, action: `would revoke key ${want.id} "${want.title}" (id, title, write access and fingerprint match)`, post: "not run" };
      const d = gh(["api", "-X", "DELETE", `repos/${slug}/keys/${want.id}`]);
      action = d.ok ? `revoked key ${want.id} "${want.title}"` : `revoke of key ${want.id} failed: ${d.err.split("\n")[0]}`;
    } else action = `key ${want.id} is not listed`;
  } else action = "no write key recorded";
  if (dry) return { ok: true, action, post: `write keys listed: ${writeKeys(before.keys).join(", ") || "none"}` };
  const after = listDeployKeys(gh, slug);
  if (!after.ok) return { ok: false, action, post: `could not confirm: ${after.error}` };
  const left = writeKeys(after.keys);
  return { ok: left.length === 0, action, post: left.length ? `WRITE KEY STILL LIVE: ${left.join(", ")}` : "no write-enabled deploy key is listed" };
}
