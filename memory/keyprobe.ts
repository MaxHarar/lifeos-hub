#!/usr/bin/env bun
/**
 * keyprobe.ts: does each integration work from the hub? One real read-only call per integration, run on the hub.
 *
 *   bun memory/keyprobe.ts keys          ElevenLabs, Garmin, X (bearer and app credentials), Telegram, from ~/hub-state/keys.env
 *   bun memory/keyprobe.ts connectors    Strava, Google Calendar and Gmail through the claude.ai connectors of this
 *                                        account's Claude Code login (no key file involved)
 *
 * Prints one JSON line per integration: name, ok, HTTP statuses, counts and booleans. Never a key, token, id,
 * profile field, calendar name, label name or response body. Every line is checked against the values this
 * process loaded before it is printed, and withheld if it would contain one. Each probe gets only its own names
 * (memory/jobkeys.ts).
 *
 * Single owner (design 4.5): nothing here refreshes a rotating grant. The X user grant and its client id and
 * secret belong to the Mac and are not exercised. Garmin has no refresh chain: its static key is exchanged for a
 * 24-hour token, and the probe measures whether a second exchange cancels the first token, which decides whether
 * a hub pull could ever invalidate a Mac pull. Telegram is asked getMe only; getUpdates has one consumer per bot.
 * Connector runs use --no-session-persistence, so no transcript of what a tool returned is written on the hub.
 *
 * EXIT: 0 every probe ran (ok or not, as reported) · 1 the probe itself could not run
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { keysFor, type Job } from "./jobkeys";

type Line = { integration: string; ok: boolean; [k: string]: unknown };
const loaded = new Set<string>();
const TIMEOUT = 20_000;

/** Print a line unless it would carry a value this process loaded. */
export function safeLine(line: Line, secrets: Iterable<string>): string {
  const text = JSON.stringify(line);
  for (const s of secrets) if (s.length >= 4 && text.includes(s)) return JSON.stringify({ integration: line.integration, ok: line.ok, note: "withheld: the line would have contained a loaded value" });
  return text;
}
const emit = (line: Line) => console.log(safeLine(line, loaded));

function load(job: Job): Record<string, string> | null {
  const { keys, missing } = keysFor(job, process.env.HUB_KEYS_FILE);
  for (const v of Object.values(keys)) loaded.add(v);
  return missing.length ? null : keys;
}
const status = async (url: string, init: RequestInit = {}) => {
  try { const r = await fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT) }); return { status: r.status, res: r }; }
  catch (e) { return { status: 0, res: null, error: (e as Error).name }; }
};

async function elevenlabs() {
  const k = load("probe-elevenlabs");
  if (!k) return emit({ integration: "elevenlabs", ok: false, note: "names missing from the key file" });
  const h = { "xi-api-key": k.ELEVENLABS_API_KEY! };
  const voice = await status(`https://api.elevenlabs.io/v1/voices/${encodeURIComponent(k.ELEVENLABS_VOICE_ID!)}`, { headers: h });
  const models = await status("https://api.elevenlabs.io/v1/models", { headers: h });
  emit({ integration: "elevenlabs", ok: voice.status === 200 || models.status === 200, voice_http: voice.status, models_http: models.status, call: "GET /v1/voices/{voice}, GET /v1/models" });
}

async function garmin() {
  const k = load("probe-garmin");
  if (!k) return emit({ integration: "garmin", ok: false, note: "name missing from the key file" });
  const BASE = "https://personal.connectapi.garmin.com";
  const exchange = async () => {
    const r = await status(`${BASE}/personalapitoken-service/personal-api/personal-api-key/token`, { method: "POST", headers: { Authorization: `ApiKey ${k.GARMIN_PERSONAL_API_KEY}` } });
    const token = r.res && r.status === 200 ? (await r.res.text()).trim() : "";
    if (token) loaded.add(token);
    return { http: r.status, token };
  };
  const read = async (token: string) => token ? (await status(`${BASE}/userprofile-service/userprofile/settings`, { headers: { Authorization: `Bearer ${token}`, Accept: "application/json" } })).status : 0;
  const a = await exchange();
  const readA = await read(a.token);
  const b = await exchange();
  const readAAfterB = await read(a.token);
  const readB = await read(b.token);
  emit({
    integration: "garmin", ok: a.http === 200 && readA === 200,
    exchange_http: [a.http, b.http], read_with_first_token: readA, read_with_second_token: readB,
    first_token_still_valid_after_second_exchange: readA === 200 ? readAAfterB === 200 : null,
    call: "POST token exchange twice, GET /userprofile-service/userprofile/settings three times; tokens kept in memory only",
  });
}

async function xBearer() {
  const k = load("probe-x-bearer");
  if (!k) return emit({ integration: "x-bearer", ok: false, note: "name missing from the key file" });
  const r = await status("https://api.twitter.com/2/users/by/username/XDevelopers", { headers: { Authorization: `Bearer ${k.X_BEARER_TOKEN}` } });
  emit({ integration: "x-bearer", ok: r.status === 200, http: r.status, rate_remaining: r.res?.headers.get("x-rate-limit-remaining") ?? null, call: "GET /2/users/by/username/XDevelopers (app-only read)" });
}

async function xApp() {
  const k = load("probe-x-app");
  if (!k) return emit({ integration: "x-app", ok: false, note: "names missing from the key file" });
  const basic = Buffer.from(`${encodeURIComponent(k.TWITTER_API_KEY!)}:${encodeURIComponent(k.TWITTER_API_KEY_SECRET!)}`).toString("base64");
  loaded.add(basic);
  // Returns the app's existing bearer token; it does not mint a new one or change anything at X.
  const r = await status("https://api.twitter.com/oauth2/token", { method: "POST", headers: { Authorization: `Basic ${basic}`, "content-type": "application/x-www-form-urlencoded;charset=UTF-8" }, body: "grant_type=client_credentials" });
  let same: boolean | null = null;
  if (r.res && r.status === 200) { try { const j = (await r.res.json()) as { access_token?: string }; if (j.access_token) { loaded.add(j.access_token); same = decodeURIComponent(j.access_token) === decodeURIComponent(k.X_BEARER_TOKEN!); } } catch { /* reported as null */ } }
  emit({ integration: "x-app", ok: r.status === 200, http: r.status, bearer_matches_stored: same, call: "POST /oauth2/token client_credentials (returns the app's existing bearer)" });
}

async function telegram() {
  const k = load("probe-telegram");
  if (!k) return emit({ integration: "telegram", ok: false, note: "names missing from the key file" });
  const r = await status(`https://api.telegram.org/bot${k.TELEGRAM_BOT_TOKEN}/getMe`);
  let isBot: boolean | null = null;
  if (r.res && r.status === 200) { try { isBot = ((await r.res.json()) as { ok?: boolean; result?: { is_bot?: boolean } }).result?.is_bot === true; } catch { /* null */ } }
  const allowed = (k.TELEGRAM_ALLOWED_USERS ?? "").split(/[,\s]+/).filter(Boolean).length;
  emit({ integration: "telegram", ok: r.status === 200 && isBot === true, http: r.status, is_bot: isBot, allowed_users_count: allowed, call: "GET getMe (no getUpdates: one consumer per bot)" });
}

/** The parts of a stream-json run that say which tools ran and whether they failed. Never a tool's content. */
export function runFacts(stream: string): { tools: string[]; toolErrors: number; result: string; isError: boolean | null } {
  const tools: string[] = [];
  let toolErrors = 0, result = "", isError: boolean | null = null;
  for (const raw of stream.split("\n")) {
    let ev: { type?: string; message?: { content?: Array<{ type?: string; name?: string; is_error?: boolean }> }; result?: string; is_error?: boolean };
    try { ev = JSON.parse(raw); } catch { continue; }
    for (const c of ev.message?.content ?? []) {
      if (ev.type === "assistant" && c.type === "tool_use" && c.name) tools.push(c.name);
      if (ev.type === "user" && c.type === "tool_result" && c.is_error) toolErrors++;
    }
    if (ev.type === "result") { result = typeof ev.result === "string" ? ev.result : ""; isError = ev.is_error ?? null; }
  }
  return { tools, toolErrors, result, isError };
}

const CONNECTORS = [
  { integration: "strava", tool: "mcp__claude_ai_Strava__get_athlete_profile", prompt: "Call the tool mcp__claude_ai_Strava__get_athlete_profile exactly once. Then reply with exactly one line and nothing else: STRAVA_OK if it returned a profile, or STRAVA_FAIL followed by at most five words saying why. Do not repeat any data from the result.", shape: /\b(STRAVA_(?:OK|FAIL)(?: [A-Za-z ,.'-]{0,60})?)\s*$/ },
  { integration: "calendar", tool: "mcp__claude_ai_Google_Calendar__list_calendars", prompt: "Call the tool mcp__claude_ai_Google_Calendar__list_calendars exactly once. Then reply with exactly one line and nothing else: CALENDAR_OK <number of calendars> EMPLOYER <yes or no>, where EMPLOYER is yes when any calendar's name or id contains the word ACME in any letter case; or CALENDAR_FAIL followed by at most five words saying why. Do not name any calendar.", shape: /\b(CALENDAR_(?:OK \d{1,3} EMPLOYER (?:yes|no)|FAIL(?: [A-Za-z ,.'-]{0,60})?))\s*$/ },
  { integration: "gmail", tool: "mcp__claude_ai_Gmail__list_labels", prompt: "Call the tool mcp__claude_ai_Gmail__list_labels exactly once. Do not read, search or open any message. Then reply with exactly one line and nothing else: GMAIL_OK <number of labels>, or GMAIL_FAIL followed by at most five words saying why. Do not name any label.", shape: /\b(GMAIL_(?:OK \d{1,4}|FAIL(?: [A-Za-z ,.'-]{0,60})?))\s*$/ },
] as const;

// In a headless run the account's connectors are still connecting when the first turn starts ("pending" in the
// init event) unless MCP_CONNECTION_NONBLOCKING=false makes the run wait for them (measured on the hub 2026-12-08).
// ToolSearch stays allowed in case the client defers the tools.
function connectors() {
  const local = join(homedir(), ".local", "bin", "claude");
  const claude = existsSync(local) ? local : "claude";
  for (const c of CONNECTORS) {
    const r = spawnSync(claude, ["-p", c.prompt, "--output-format", "stream-json", "--verbose", "--no-session-persistence", "--tools", "ToolSearch", "--allowedTools", "ToolSearch", c.tool, "--max-turns", "4", "--model", "haiku"], { encoding: "utf8", timeout: 180_000, cwd: homedir(), stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, MCP_CONNECTION_NONBLOCKING: "false" } });
    const f = runFacts(r.stdout ?? "");
    const m = f.result.trim().match(c.shape);
    emit({
      integration: c.integration, ok: !!m && m[1]!.includes("_OK") && f.tools.includes(c.tool) && f.toolErrors === 0,
      tool_called: f.tools.includes(c.tool), other_tools: f.tools.filter((t) => t !== c.tool && t !== "ToolSearch"), tool_errors: f.toolErrors,
      reply: m ? m[1] : "reply did not match the expected shape (not printed)", exit: r.status, transcript: "not persisted",
    });
  }
}

if (import.meta.main) {
  const mode = process.argv[2];
  if (mode === "keys") { await elevenlabs(); await garmin(); await xBearer(); await xApp(); await telegram(); }
  else if (mode === "connectors") connectors();
  else { console.error("usage: keyprobe.ts keys | connectors"); process.exit(1); }
}
