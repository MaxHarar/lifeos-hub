#!/usr/bin/env bun
/**
 * record-fixtures.ts: records the door's real answers as the native app's contract fixtures (native PLAN § 2.3,
 * § 15, § 17 step 2), and the shape of each route as `native/contract/shapes.json`.
 *
 * It starts a throwaway local door (lib/local-door.ts, port 4811 unless SENTINEL_FIXTURE_PORT says otherwise),
 * drives every route the app uses with the scripted runner's words, writes each answer byte for byte into
 * SentinelKit/Tests/SentinelKitTests/Fixtures/, and stops the door. The Swift tests decode every fixture with the
 * app's own decoders, so a change in the door's shapes fails the native build, not the phone.
 *
 * Two values are replaced before writing, so no fixture holds anything secret-shaped: the session token, and the
 * client ids, which the recorder chooses itself.
 *
 * Usage: bun tools/record-fixtures.ts [--source head|tree]
 *   --source head   record the door as last committed (git archive HEAD), not the working tree
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HUB, startLocalDoor, type DoorSource } from "./lib/local-door";

const FIXTURES = join(HUB, "native", "SentinelKit", "Tests", "SentinelKitTests", "Fixtures");
const SHAPES = join(HUB, "native", "contract", "shapes.json");
const PORT = Number(process.env.SENTINEL_FIXTURE_PORT ?? "4811");
const DEVICE = "iphone-fx01";
const TOKEN_STAND_IN = "x".repeat(24);

mkdirSync(FIXTURES, { recursive: true });
mkdirSync(join(HUB, "native", "contract"), { recursive: true });

const sourceArg = process.argv.indexOf("--source");
const SOURCE: DoorSource = sourceArg > 0 && process.argv[sourceArg + 1] === "head" ? "head" : "tree";
const door = await startLocalDoor(PORT, {}, SOURCE);
const base = door.url;
let token = "";
const written: string[] = [];
const shapes: Record<string, unknown> = {};

function save(name: string, body: string): void {
  writeFileSync(join(FIXTURES, name), body);
  written.push(name);
}

/** A JSON value's structure: field names and types, arrays by their first element. */
function shape(v: unknown): unknown {
  if (v === null) return "null";
  if (Array.isArray(v)) return v.length ? [shape(v[0])] : [];
  if (typeof v === "object") return Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, shape((v as Record<string, unknown>)[k])]));
  return typeof v;
}

async function get(path: string, headers: Record<string, string> = {}): Promise<{ status: number; body: string }> {
  const res = await fetch(base + path, { headers });
  return { status: res.status, body: await res.text() };
}

async function post(path: string, body: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: string }> {
  const res = await fetch(base + path, {
    method: "POST",
    headers: { "content-type": "application/json", "x-hub-token": token, ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
  return { status: res.status, body: await res.text() };
}

/** Sends a message and returns the stream's lines once the turn ends. */
async function ask(text: string, clientId: string): Promise<string> {
  const res = await post("/ask", { text, device: DEVICE, client_id: clientId });
  if (res.status !== 200) throw new Error(`/ask ${text} answered ${res.status}: ${res.body}`);
  return res.body;
}

function recordStream(name: string, body: string): void {
  save(name, body);
  for (const line of body.split("\n").filter(Boolean)) {
    const ev = JSON.parse(line) as { type: string };
    shapes[`stream:${ev.type}`] = shape(ev);
  }
}

async function waitForApproval(): Promise<{ raw: string; id: number; hash: string }> {
  for (let i = 0; i < 100; i++) {
    const r = await get("/feed");
    const feed = JSON.parse(r.body) as { items: { kind: string; approval?: { id: number; hash: string } }[] };
    const card = feed.items.find((it) => it.kind === "approval" && it.approval);
    if (card?.approval) return { raw: r.body, id: card.approval.id, hash: card.approval.hash };
    await Bun.sleep(100);
  }
  throw new Error("no approval card appeared in /feed within 10 s");
}

const refusal = (r: { status: number; body: string }) => JSON.stringify({ status: r.status, body: r.body }, null, 2) + "\n";

try {
  const health = await get("/health");
  save("health.json", health.body);
  shapes["GET /health"] = shape(JSON.parse(health.body));

  const session = await get("/session");
  const s = JSON.parse(session.body) as { token: string; thread_id: string };
  token = s.token;
  save("session.json", JSON.stringify({ ...s, token: TOKEN_STAND_IN }));
  shapes["GET /session"] = shape(s);

  const passkey = await get("/passkey");
  save("passkey.json", passkey.body);
  shapes["GET /passkey"] = shape(JSON.parse(passkey.body));

  recordStream("stream-reply.ndjson", await ask("Hello from the fixture recorder", "fx-reply"));
  recordStream("stream-duplicate.ndjson", await ask("Hello from the fixture recorder", "fx-reply"));
  recordStream("stream-tool.ndjson", await ask("tool 1", "fx-tool"));
  recordStream("stream-long.ndjson", await ask("long", "fx-long"));

  // A second message while the first runs waits behind it.
  const slow = ask("slow 3", "fx-slow");
  await Bun.sleep(400);
  const queued = ask("queued behind the slow one", "fx-queued");
  recordStream("stream-slow.ndjson", await slow);
  recordStream("stream-queued.ndjson", await queued);

  // Stop ends the running turn.
  const stopping = ask("slow 8", "fx-stop");
  await Bun.sleep(1500);
  const stop = await post("/stop", { device: DEVICE });
  save("stop.json", stop.body);
  shapes["POST /stop"] = shape(JSON.parse(stop.body));
  recordStream("stream-stopped.ndjson", await stopping);

  // An approval card, read from the feed while it waits, then denied (throwaway door, throwaway card).
  for (const [word, name] of [["approve", "approval"], ["approve tall", "approval-tall"]] as const) {
    const run = ask(word, `fx-${name}`);
    const card = await waitForApproval();
    save(`feed-${name}.json`, card.raw);
    shapes["GET /feed (approval)"] = shape(JSON.parse(card.raw));
    const denied = await post("/approve", { id: card.id, decision: "denied", hash: card.hash, device: DEVICE });
    save(`approve-${name}-denied.json`, denied.body);
    shapes["POST /approve"] = shape(JSON.parse(denied.body));
    recordStream(`stream-${name}-denied.ndjson`, await run);
  }

  const tail = await get("/thread?tail=200");
  save("thread-tail.json", tail.body);
  const rows = (JSON.parse(tail.body) as { rows: { id: number }[] }).rows;
  shapes["GET /thread"] = shape(JSON.parse(tail.body));
  const middle = rows[Math.floor(rows.length / 2)]!.id;
  save("thread-since.json", (await get(`/thread?since=${middle}`)).body);
  save("thread-before.json", (await get(`/thread?before=${middle}&limit=3`)).body);

  const feed = await get("/feed");
  save("feed.json", feed.body);
  shapes["GET /feed"] = shape(JSON.parse(feed.body));

  // Voice: the stub writes down "dev heard this" and speaks a second of silence.
  const wav = new Uint8Array(44 + 3200);
  const dv = new DataView(wav.buffer);
  const w = (o: number, t: string) => { for (let i = 0; i < t.length; i++) dv.setUint8(o + i, t.charCodeAt(i)); };
  w(0, "RIFF"); dv.setUint32(4, 36 + 3200, true); w(8, "WAVEfmt "); dv.setUint32(16, 16, true); dv.setUint16(20, 1, true);
  dv.setUint16(22, 1, true); dv.setUint32(24, 16000, true); dv.setUint32(28, 32000, true); dv.setUint16(32, 2, true);
  dv.setUint16(34, 16, true); w(36, "data"); dv.setUint32(40, 3200, true);
  const heard = await fetch(base + "/voice/transcribe", { method: "POST", headers: { "content-type": "audio/wav", "x-hub-token": token }, body: wav });
  const heardBody = await heard.text();
  save("transcribe.json", heardBody);
  shapes["POST /voice/transcribe"] = shape(JSON.parse(heardBody));
  const lastReply = [...rows].reverse().find((r) => (r as { role?: string }).role === "assistant")!.id;
  const spoken = await fetch(base + "/voice/speak", { method: "POST", headers: { "content-type": "application/json", "x-hub-token": token }, body: JSON.stringify({ id: lastReply }) });
  const audio = new Uint8Array(await spoken.arrayBuffer());
  save("speak.json", JSON.stringify({ status: spoken.status, type: spoken.headers.get("content-type"), bytes: audio.length, riff: new TextDecoder().decode(audio.slice(0, 4)) }, null, 2) + "\n");

  // Refusals, each with its status, as the app reads them.
  save("refusal-empty.json", refusal(await post("/ask", { text: "   ", device: DEVICE })));
  save("refusal-too-long.json", refusal(await post("/ask", { text: "a".repeat(20001), device: DEVICE })));
  save("refusal-bad-client-id.json", refusal(await post("/ask", { text: "hi", device: DEVICE, client_id: "bad id!" })));
  save("refusal-no-token.json", refusal(await post("/ask", { text: "hi", device: DEVICE }, { "x-hub-token": "" })));
  save("refusal-no-such-approval.json", refusal(await post("/approve", { id: 999999, decision: "denied", hash: "0".repeat(64), device: DEVICE })));
  save("refusal-bad-json.json", refusal(await post("/ask", "{not json")));
  save("refusal-no-route.json", refusal(await get("/no-such-route")));
  save("refusal-settle-approval.json", refusal(await post("/feed/settle", { id: 1, action: "dismiss", device: DEVICE })));

  const h = JSON.parse(health.body) as { commit?: string; api?: number; catalog?: number; features?: string[] };
  writeFileSync(SHAPES, JSON.stringify({
    recorded_by: "native/tools/record-fixtures.ts",
    source: SOURCE === "head" ? "the door as last committed (git archive HEAD)" : "the working tree",
    door: { commit: h.commit ?? null, api: h.api ?? null, catalog: h.catalog ?? null, features: h.features ?? null },
    shapes: Object.fromEntries(Object.entries(shapes).sort(([a], [b]) => a.localeCompare(b))),
  }, null, 2) + "\n");
  console.log(`recorded ${written.length} fixtures into ${FIXTURES}`);
  console.log(`wrote ${SHAPES}`);
} finally {
  await door.stop();
}
