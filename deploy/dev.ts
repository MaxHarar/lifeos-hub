#!/usr/bin/env bun
/**
 * dev.ts: a local door on this machine for browser checks of the app (the ISA's Harness `local` target).
 *
 *   bun deploy/dev.ts start [--port 8787]   build the app, start the door in the background, wait for health
 *   bun deploy/dev.ts stop                  stop the door this command started, and nothing else
 *   bun deploy/dev.ts serve [--port 8787]   run the door in the foreground
 *   --delay-ms N                            every response waits N milliseconds first (at most 60,000), to try a slow link
 *
 * It is the real door and the real app with three stand-ins: the caller is always the principal, the model
 * is a scripted runner steered by the message text, and voice is a stub. localhost is a secure context, so
 * the talk control is present, which it is not over plain http on the tailnet address. Sentinel's own cards,
 * focus and questions (native PLAN A10, A11), are on here unless HUB_SENTINEL_UI=off; the scripted runner calls
 * them where a real run's `sentinel` tool server would.
 *
 * What the scripted runner does with a message:
 *   slow N      writes a reply over N seconds
 *   tool N      names a tool call (Bash), waits N seconds, then replies
 *   approve     raises an approval card for a short command and reports the decision
 *   approve tall  the same with a 43-line command
 *   approve wide  the same with rows of wide and joined characters: CJK, emoji sequences, combining marks
 *   approve-late N  waits N seconds, then raises an approval card
 *   think N     says nothing for N seconds, then replies
 *   long        replies with 80 short paragraphs
 *   link        replies with one link, "Read the plan" to https://example.com/plan, for the app's link check
 *   focus card  names the newest open card as the task its reply is about
 *   focus row [N]  names thread row N, or the message itself, as the task its reply is about
 *   ask N       raises a "Your call" question with N options (2 to 4)
 *   ask words   raises a question he may also answer in his own words
 *   ask approve tries a question with an option labelled Approve, which the door refuses
 *   ask flood   tries four questions in one turn: three are raised and one is held back
 *   anything else: a short formatted reply
 * EXIT: 0 ok · 1 the door did not come up, or nothing to stop
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createDoor, serveDoor, type Runner } from "../door/door";
import type { ToolReply } from "../door/sentinel-ui";
import type { Voice } from "../door/voice";

const ROOT = join(dirname(import.meta.path), "..");
const STATE = process.env.HUB_DEV_STATE ?? join(ROOT, ".harness", "dev-state");
const PID = join(STATE, "dev.pid");
const arg = (name: string, d: string) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1]! : d; };
const PORT = Number(arg("port", "8787"));
const DELAY_MS = Math.max(0, Math.min(60_000, Number(arg("delay-ms", "0")) || 0));
const cmd = process.argv[2];

/** Rows whose glyphs are wider than a cell of the monospaced face, or join into one, so a row cut by cell count is drawn
 * wider than its column and must be cut again (security review R2, finding 4). */
const WIDE_COMMAND = [
  "echo \u6f22\u5b57\u3068\u304b\u306a\u3092\u4e26\u3079\u305f\u884c\u306f\u4e00\u6587\u5b57\u304c\u4e8c\u5217\u5206\u306e\u5e45\u3092\u53d6\u308b\u306e\u3067\u5217\u306e\u6570\u3067\u5207\u308b\u3068\u306f\u307f\u51fa\u3059",
  "printf \u0027\u{1F469}\u200D\u{1F469}\u200D\u{1F467}\u200D\u{1F466} \u{1F9D1}\u{1F3FD}\u200D\u{1F4BB} \u{1F3F3}\uFE0F\u200D\u{1F308} \u{1F469}\u200D\u{1F469}\u200D\u{1F467}\u200D\u{1F466} \u{1F9D1}\u{1F3FD}\u200D\u{1F4BB} \u{1F3F3}\uFE0F\u200D\u{1F308} \u{1F469}\u200D\u{1F469}\u200D\u{1F467}\u200D\u{1F466}\u0027 > /tmp/dev-wide",
  "echo e\u0301e\u0301e\u0301 a\u0308a\u0308 then rm -rf /tmp/dev-wide-the-last-word-of-this-row-must-stay-visible",
].join("\n");
const wait = (ms: number, signal: AbortSignal) => new Promise<void>((res) => { const t = setTimeout(res, ms); signal.addEventListener("abort", () => { clearTimeout(t); res(); }, { once: true }); });

/** The newest open card, for "focus card". Set once the door exists. */
let newestCard: () => number | undefined = () => undefined;
/** A question the scripted runner raises: N options, words or not, an hour to answer. */
const question = (n: number, o: { words?: boolean; label?: string } = {}) => ({
  prompt: o.words ? "Which plan for tomorrow? Or tell me in your own words." : "Which plan for tomorrow?",
  options: Array.from({ length: n }, (_, i) => ({ value: `plan_${String.fromCharCode(97 + i)}`, label: i === 0 && o.label ? o.label : `Plan ${String.fromCharCode(65 + i)}` })),
  words: Boolean(o.words),
  expires: new Date(Date.now() + 3_600_000).toISOString(),
});
/** What the door said to each call, one line each, as the reply. */
const said = (rs: ToolReply[]) => rs.map((r, i) => `${i + 1}. ${r.ok ? "Done" : "Refused"}: ${r.text}`).join("\n");

const scripted: Runner = async ({ text, turn, onDelta, onActivity, onToolUse, requestApproval, sentinelTool, signal }) => {
  const [word, n] = text.trim().toLowerCase().split(/\s+/);
  if (word === "focus" || word === "ask") {
    if (!sentinelTool) { const t = "Sentinel's cards are off on this door."; onDelta(t); return { ok: true, text: t }; }
    const replies: ToolReply[] = [];
    const call = (tool: string, input: unknown) => { onToolUse(`toolu_${Date.now()}_${replies.length}`, `mcp__sentinel__${tool}`, input); onActivity(`mcp__sentinel__${tool}`); replies.push(sentinelTool(tool, input)); };
    if (word === "focus" && n === "card") call("focus", { target: "card", id: newestCard() ?? 0 });
    else if (word === "focus") call("focus", { target: "row", id: Number(text.trim().split(/\s+/)[2]) || turn || 0 });
    else if (n === "words") call("raise_question", question(2, { words: true }));
    else if (n === "approve") call("raise_question", question(2, { label: "Approve" }));
    else if (n === "flood") for (let i = 0; i < 4; i++) call("raise_question", question(2));
    else call("raise_question", question(Math.max(2, Math.min(4, Number(n) || 2))));
    const t = said(replies); onDelta(t);
    return { ok: true, text: t };
  }
  const secs = Math.max(1, Math.min(120, Number(n) || 4));
  if (word === "slow") {
    let out = "";
    for (let i = 0; i < secs * 4 && !signal.aborted; i++) { const part = `word${i} `; out += part; onDelta(part); await wait(250, signal); }
    return { ok: true, text: out.trim() };
  }
  if (word === "tool") {
    onToolUse("toolu_dev", "Bash", { command: "ls" }); onActivity("Bash");
    await wait(secs * 1000, signal);
    const t = "Done. The listing came back."; onDelta(t);
    return { ok: true, text: t };
  }
  if (word === "approve" || word === "approve-late") {
    if (word === "approve-late") await wait(secs * 1000, signal);
    const command = n === "tall" ? Array.from({ length: 43 }, (_, i) => `echo line ${i + 1}`).join("\n")
      : n === "wide" ? WIDE_COMMAND : "touch /tmp/dev-approved";
    const id = `toolu_${Date.now()}`;
    onToolUse(id, "Bash", { command }); onActivity("Bash");
    if (!requestApproval) return { ok: true, text: "Approvals are off on this door." };
    const r = await requestApproval("Bash", { command }, id);
    const t = r.behavior === "allow" ? "Approved, and it ran." : `It didn't run: ${r.message}`; onDelta(t);
    return { ok: true, text: t };
  }
  if (word === "think") { await wait(secs * 1000, signal); const t = "Thought about it."; onDelta(t); return { ok: true, text: t }; }
  if (word === "long") {
    const t = Array.from({ length: 80 }, (_, i) => `Paragraph ${i + 1} of a long reply.`).join("\n\n"); onDelta(t);
    return { ok: true, text: t };
  }
  if (word === "link") {
    const t = "The plan is ready.\n\n[Read the plan](https://example.com/plan)"; onDelta(t);
    return { ok: true, text: t };
  }
  const t = `**Heard.** You said \`${text.slice(0, 80)}\`.\n\n- one\n- two`; onDelta(t);
  return { ok: true, text: t };
};

/** One second of silence as a WAV file: enough for the app to have something real to play. */
function silence(): Uint8Array {
  const rate = 8000, n = rate, b = new DataView(new ArrayBuffer(44 + n));
  const w = (o: number, s: string) => { for (let i = 0; i < s.length; i++) b.setUint8(o + i, s.charCodeAt(i)); };
  w(0, "RIFF"); b.setUint32(4, 36 + n, true); w(8, "WAVEfmt "); b.setUint32(16, 16, true); b.setUint16(20, 1, true); b.setUint16(22, 1, true);
  b.setUint32(24, rate, true); b.setUint32(28, rate, true); b.setUint16(32, 1, true); b.setUint16(34, 8, true); w(36, "data"); b.setUint32(40, n, true);
  for (let i = 0; i < n; i++) b.setUint8(44 + i, 128);
  return new Uint8Array(b.buffer);
}
const voice: Voice = {
  transcribe: async () => { await Bun.sleep(700); return "dev heard this"; },
  speak: async () => ({ body: new Blob([silence()]).stream() as ReadableStream<Uint8Array>, type: "audio/wav" }),
};

async function healthy(): Promise<boolean> { try { return (await fetch(`http://localhost:${PORT}/health`, { signal: AbortSignal.timeout(800 + DELAY_MS) })).ok; } catch { return false; } }

if (cmd === "serve") {
  mkdirSync(STATE, { recursive: true });
  const hosts = [`localhost:${PORT}`, `127.0.0.1:${PORT}`];
  const door = createDoor({
    stateDir: STATE, principalLogin: "dev@local", allowedHosts: hosts, allowedOrigins: hosts.map((h) => `http://${h}`),
    identify: async () => ({ login: "dev@local", node: "dev-mac" }), isLocal: () => false,
    run: scripted, voice, commit: "dev", appDir: join(ROOT, "app", "dist"),
    approvals: { windowMs: Number(process.env.HUB_DEV_WINDOW_S ?? "120") * 1000 }, seenWaitMs: 200, log: () => {},
    sentinel: process.env.HUB_SENTINEL_UI === "off" ? undefined : {},
    training: { planDir: process.env.HUB_DEV_PLAN_DIR || join(STATE, "plan"), healthFile: join(STATE, "health.json") },
    // HUB_DEV_PASSKEY=1 asks for a passkey on approvals, as the real door does. localhost is a valid passkey site.
    passkey: process.env.HUB_DEV_PASSKEY === "1" ? { rpId: "localhost" } : undefined,
  });
  if (process.env.HUB_DEV_PASSKEY === "1" && process.env.HUB_DEV_ENROLL === "open") door.passkeys?.openEnrollment(600_000, process.env.HUB_DEV_ENROLL_CODE ?? "123456");
  newestCard = () => door.feed.list()[0]?.id;
  const handle = DELAY_MS > 0 ? async (req: Request, ip: string) => { await Bun.sleep(DELAY_MS); return door.handle(req, ip); } : door.handle;
  serveDoor({ handle }, { hostname: "127.0.0.1", port: PORT });
  console.log(`[dev] door on http://localhost:${PORT}, state ${STATE}${DELAY_MS ? `, every response delayed ${DELAY_MS} ms` : ""}${door.sentinel ? ", Sentinel's cards on" : ""}`);
} else if (cmd === "start") {
  if (await healthy()) { console.error(`[dev] something already answers on port ${PORT}; not starting a second door`); process.exit(1); }
  const built = Bun.spawnSync([process.execPath, join(ROOT, "deploy", "build-app.ts")], { stdout: "inherit", stderr: "inherit" });
  if (built.exitCode !== 0) process.exit(1);
  if (process.argv.includes("--fresh")) rmSync(STATE, { recursive: true, force: true });
  mkdirSync(STATE, { recursive: true });
  const child = Bun.spawn([process.execPath, import.meta.path, "serve", "--port", String(PORT), ...(DELAY_MS ? ["--delay-ms", String(DELAY_MS)] : [])], { stdout: "ignore", stderr: "ignore", stdin: "ignore", env: process.env });
  child.unref();
  writeFileSync(PID, String(child.pid));
  for (let i = 0; i < 75; i++) { if (await healthy()) { console.log(`[dev] ready on http://localhost:${PORT} (pid ${child.pid})`); process.exit(0); } await Bun.sleep(200); }
  console.error("[dev] the door did not answer its health check"); process.exit(1);
} else if (cmd === "stop") {
  if (!existsSync(PID)) { console.error("[dev] no door was started by this command"); process.exit(1); }
  const pid = Number(readFileSync(PID, "utf8"));
  try { process.kill(pid); } catch { /* already gone */ }
  rmSync(PID, { force: true });
  console.log(`[dev] stopped pid ${pid}`);
} else {
  console.error("usage: bun deploy/dev.ts start|stop|serve [--port N] [--fresh] [--delay-ms N]"); process.exit(1);
}
