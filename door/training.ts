/**
 * training.ts: the training log (ISA F10).
 *
 * Three sources, one view. The plan is a file in the memory copy, written on the Mac. What the body did
 * comes from Garmin, as a small file the Mac pushes to the hub. What Garmin cannot know, body weight on a
 * scale it does not own and the weights on a bar, he logs here, into an append-only file in the hub's
 * state folder.
 *
 * Nothing here calls a model. The morning call is the plan's own stop rules applied to last night's
 * numbers, so it says the same thing every time for the same night.
 *
 * Only training readings are kept from a Garmin day (ISC-122): sleep, HRV, heart rate, body battery,
 * weight, VO2 max and a summary of each activity. Everything else in the day file is dropped before it
 * leaves the Mac.
 */
import { appendFileSync, lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { readLines, repairTail } from "./jsonl";
import { legsOf, matchSessions, workoutsOf, type HandActivity, type Matched, type SessionState, type Workout } from "./training-match";
import { foldSessions, type Command, type Session, type SessionEvent, type StoredEvent } from "./training-sessions";

const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const str = (v: unknown, max: number): string => (typeof v === "string" ? v.slice(0, max) : "");
const round = (n: number, d = 0): number => { const f = 10 ** d; return Math.round(n * f) / f; };
export const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

// ── Garmin, compacted ───────────────────────────────────────────────────────
export interface Activity { type: string; name: string; start: string; dist_m: number; dur_s: number; moving_s: number; avg_hr?: number; load?: number }
/**
 * One Garmin day, cut to training readings. hrv_low and hrv_high are Garmin's own balanced band for that night
 * (hrv_balanced_low, hrv_balanced_high): HRV readings, which the morning call compares last night's HRV against (D4).
 */
export interface HealthDay { day: string; sleep_h?: number; sleep_score?: number; hrv?: number; hrv_week?: number; hrv_status?: string; hrv_low?: number; hrv_high?: number; rhr?: number; bb_max?: number; weight_kg?: number; vo2?: number; activities: Activity[] }
/**
 * What the hub stores. `pushed_at` is when the Mac last pushed; `fetched_at` is when the Mac last fetched from
 * Garmin, the newest fetch among the day files that push read (a timestamp, never a reading). The two differ when
 * the Mac's own Garmin pull is failing: the push still runs hourly and carries old days.
 */
export interface HealthFile { pushed_at: string; fetched_at?: string; days: HealthDay[] }

/** A Garmin fetch time is trusted this far ahead of the door's clock (two machines' clocks drift); later is junk. */
export const FETCHED_AHEAD_MS = 10 * 60_000;
/**
 * A pushed Garmin fetch time, checked: a string that parses as a moment, not later than now plus FETCHED_AHEAD_MS,
 * returned as an ISO UTC timestamp so only that shape is ever stored. Anything else is null: the age is unknown.
 */
export function checkFetchedAt(v: unknown, now: number): string | null {
  if (typeof v !== "string" || v.length > 40) return null;
  const t = Date.parse(v);
  return Number.isFinite(t) && t <= now + FETCHED_AHEAD_MS ? new Date(t).toISOString() : null;
}

/** One Garmin day file reduced to what training needs. Unknown fields never pass (ISC-122). */
export function compactDay(day: string, raw: unknown): HealthDay | null {
  if (!DAY_RE.test(day) || typeof raw !== "object" || raw === null) return null;
  const m = ((raw as { metrics?: unknown }).metrics ?? raw) as Record<string, unknown>;
  if (typeof m !== "object" || m === null) return null;
  const acts = Array.isArray(m.activities) ? m.activities : [];
  const out: HealthDay = { day, activities: acts.flatMap((a): Activity[] => {
    if (typeof a !== "object" || a === null) return [];
    const r = a as Record<string, unknown>;
    const type = str(r.type, 40);
    if (!type) return [];
    return [{ type, name: str(r.name, 80), start: str(r.start_local, 19), dist_m: round(num(r.distance_m) ?? 0), dur_s: round(num(r.duration_s) ?? 0), moving_s: round(num(r.moving_s) ?? num(r.duration_s) ?? 0), ...(num(r.avg_hr) !== undefined ? { avg_hr: round(num(r.avg_hr)!) } : {}), ...(num(r.training_load) !== undefined ? { load: round(num(r.training_load)!) } : {}) }];
  }) };
  const take = (to: keyof HealthDay, from: string, d = 0) => { const v = num(m[from]); if (v !== undefined) (out as unknown as Record<string, unknown>)[to] = round(v, d); };
  take("sleep_h", "sleep_duration_h", 2); take("sleep_score", "garmin_sleep_score"); take("hrv", "avg_sleep_hrv"); take("hrv_week", "hrv_weekly_avg");
  take("hrv_low", "hrv_balanced_low"); take("hrv_high", "hrv_balanced_high"); take("rhr", "resting_hr"); take("bb_max", "body_battery_max"); take("weight_kg", "weight_kg", 2); take("vo2", "vo2_max", 1);
  const status = str(m.hrv_status, 20).toUpperCase();
  if (/^[A-Z_]+$/.test(status)) out.hrv_status = status;
  return out;
}

/**
 * A day that is already compacted (the hub's own stored file), checked field by field: only the known short
 * names, of the same types and caps `compactDay` produces. Running `compactDay` here instead would look for
 * Garmin's long names, find none, and drop every reading (STATE.md P2).
 */
export function checkHealthDay(raw: unknown): HealthDay | null {
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Record<string, unknown>;
  const day = typeof r.day === "string" ? r.day : "";
  if (!DAY_RE.test(day)) return null;
  const acts = Array.isArray(r.activities) ? r.activities : [];
  const out: HealthDay = { day, activities: acts.flatMap((a): Activity[] => {
    if (typeof a !== "object" || a === null) return [];
    const x = a as Record<string, unknown>;
    const type = str(x.type, 40);
    if (!type) return [];
    return [{ type, name: str(x.name, 80), start: str(x.start, 19), dist_m: round(num(x.dist_m) ?? 0), dur_s: round(num(x.dur_s) ?? 0), moving_s: round(num(x.moving_s) ?? num(x.dur_s) ?? 0), ...(num(x.avg_hr) !== undefined ? { avg_hr: round(num(x.avg_hr)!) } : {}), ...(num(x.load) !== undefined ? { load: round(num(x.load)!) } : {}) }];
  }) };
  const keep = (k: keyof HealthDay, d = 0) => { const v = num(r[k]); if (v !== undefined) (out as unknown as Record<string, unknown>)[k] = round(v, d); };
  keep("sleep_h", 2); keep("sleep_score"); keep("hrv"); keep("hrv_week"); keep("hrv_low"); keep("hrv_high"); keep("rhr"); keep("bb_max"); keep("weight_kg", 2); keep("vo2", 1);
  const status = str(r.hrv_status, 20).toUpperCase();
  if (/^[A-Z_]+$/.test(status)) out.hrv_status = status;
  return out;
}

/** The most Garmin days the hub keeps: a season and some, well past the 41-week plan. */
export const HEALTH_KEEP_DAYS = 400;
/**
 * What is stored, with a push merged in by day: a pushed day replaces that day (the newest push wins, and within
 * one push the later copy of a day), every other day is kept, and only the newest `keep` days stay. A push of the
 * last 14 days never erases the history before it.
 */
export function mergeHealth(stored: HealthDay[], pushed: HealthDay[], keep = HEALTH_KEEP_DAYS): HealthDay[] {
  const by = new Map(stored.map((d) => [d.day, d] as const));
  for (const d of pushed) by.set(d.day, d);
  return [...by.values()].sort((a, b) => a.day.localeCompare(b.day)).slice(-keep);
}

export function readHealth(file: string | undefined): HealthFile | null {
  if (!file) return null;
  try {
    const v = JSON.parse(readFileSync(file, "utf8")) as Partial<HealthFile>;
    if (typeof v.pushed_at !== "string" || !Array.isArray(v.days)) return null;
    // Checked again on the way in: the hub trusts the shape, not the file. The file holds compacted days, so
    // they are checked as compacted days; `compactDay` is for Garmin's raw days at the door.
    const fetched = checkFetchedAt(v.fetched_at, Date.now());
    return { pushed_at: v.pushed_at, ...(fetched ? { fetched_at: fetched } : {}), days: v.days.flatMap((d) => { const c = checkHealthDay(d); return c ? [c] : []; }) };
  } catch { return null; }
}

// ── The plan ────────────────────────────────────────────────────────────────
// The Mac writes the plan in the site's ImportSchema shape (maxharar.com lib/health/training/import.ts): week files
// named by their Monday (plan-2026-12-07.json) and the season file (plan-ironman-maryland.json), each
// { templates, sessions[], meta?, weeks? }. The hub only reads it (D3): what he changes here is an event in his log.

export const PLAN_SPORTS = ["swim", "bike", "run", "brick", "lift", "other"] as const;
export type PlanSport = (typeof PLAN_SPORTS)[number];
/** Any plan-*.json with a plain name: a week file named by its Monday, or the season file. No dot first, no folder, no temporary suffix. */
export const PLAN_FILE_RE = /^plan-[A-Za-z0-9][A-Za-z0-9_-]{0,79}\.json$/;
/** The site's own limits (lib/health/training/model.ts), so a session the site would refuse is refused here too. */
export const PLAN_LIMITS = { source: 200, title: 80, detail: 2_000, name: 60, miles: 200, yards: 20_000, minutes: 1_440, sessions: 5_000, templates: 50, items: 30, files: 120, fileBytes: 4_000_000 } as const;

export interface PlanAmounts { miles: number | null; yards: number | null; minutes: number | null }
export interface PlanPart extends PlanAmounts { sport: "swim" | "bike" | "run" }
export interface PlanSession {
  source: string; day: string; start: string | null; sport: PlanSport; title: string; plan: PlanAmounts; detail: string; template: string | null;
  /** The season file's extensions; null or false when a file does not carry them. */
  week: number | null; block: string | null; key: boolean; intensity: string | null; parts: PlanPart[] | null;
  /** The plan file this copy was read from. */
  file: string;
}
export interface PlanTemplateItem { name: string; measure: "reps" | "secs"; sets: number; reps: number | null; secs: number | null }
export interface PlanTemplate { name: string; note: string; items: PlanTemplateItem[] }
export interface PlanWeek { week: number; monday: string; block: string | null; recovery: boolean; swim_yd: number | null; bike_min: number | null; run_mi: number | null; lifts: number | null; endurance_h: number | null; lift_h: number | null; long_ride_min: number | null; long_run_mi: number | null; note: string }
export interface PlanBlock { name: string; block: string; start: string; end: string; weeks: [number, number]; recovery_weeks: number[] }
export interface PlanRules { morning: { rest_if_two_nights_under_h: number | null; ease_if_hrv_status: string[]; ease_means: string } | null; notes: Array<{ name: string; text: string }> }
export interface PlanMeta { id: string | null; status: string | null; written: string | null; race: { name: string; day: string } | null; blocks: PlanBlock[]; rules: PlanRules | null; weight_targets_lb: Array<{ week: number | null; monday: string; lb: number }> }
/** Every plan file read and folded: one session per source. What could not be read is named in `skipped`, never silently dropped. */
export interface Plan { sessions: PlanSession[]; templates: PlanTemplate[]; meta: PlanMeta | null; weeks: PlanWeek[]; files: string[]; skipped: Array<{ file: string; at: string; why: string }> }
export const emptyPlan = (): Plan => ({ sessions: [], templates: [], meta: null, weeks: [], files: [], skipped: [] });

const CLOCK_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
/** A real calendar day, not only the shape of one: 2026-02-30 is refused. */
export const isDay = (d: unknown): d is string => typeof d === "string" && DAY_RE.test(d) && new Date(`${d}T12:00:00Z`).toISOString().startsWith(d);
/** Case and spacing do not make a new exercise: "Bench  press" is "bench press" (the site's rule). */
export const exerciseKey = (name: string): string => name.trim().replace(/\s+/g, " ").toLowerCase();

/** A plan field that cannot be read, with the reason in words. Caught by the reader, which names the session and goes on. */
class Unreadable extends Error {}
const fail = (why: string): never => { throw new Unreadable(why); };
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const absent = (v: unknown) => v === undefined || v === null;
const thousands = (n: number) => n.toLocaleString("en-US");

function amount(v: unknown, max: number, what: string): number | null {
  if (absent(v)) return null;
  return typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= max ? v : fail(`${what} must be a number from 0 to ${thousands(max)}`);
}
function amounts(v: unknown): PlanAmounts {
  if (absent(v)) return { miles: null, yards: null, minutes: null };
  if (!isObj(v)) fail("plan must hold miles, yards and minutes");
  const a = v as Record<string, unknown>;
  return { miles: amount(a.miles, PLAN_LIMITS.miles, "miles"), yards: amount(a.yards, PLAN_LIMITS.yards, "yards"), minutes: amount(a.minutes, PLAN_LIMITS.minutes, "minutes") };
}
const wholeOrNull = (v: unknown, lo: number, hi: number, what: string): number | null =>
  absent(v) ? null : typeof v === "number" && Number.isInteger(v) && v >= lo && v <= hi ? v : fail(`${what} must be a whole number from ${lo} to ${thousands(hi)}`);
const textOrNull = (v: unknown, max: number, what: string): string | null =>
  absent(v) ? null : typeof v === "string" && v.length <= max ? v : fail(`${what} must be at most ${thousands(max)} characters`);

/** One session, checked field by field against the site's limits. Throws Unreadable with the reason. */
function checkPlanSession(raw: unknown, file: string): PlanSession {
  if (!isObj(raw)) return fail("not a session");
  const source = typeof raw.source === "string" && raw.source.length >= 1 && raw.source.length <= PLAN_LIMITS.source ? raw.source : fail("source must be 1 to 200 characters");
  const day = isDay(raw.day) ? raw.day : fail("day is not a calendar day");
  const start = absent(raw.start) ? null : typeof raw.start === "string" && CLOCK_RE.test(raw.start) ? raw.start : fail("start must be HH:MM, 00:00 to 23:59");
  const sport = (PLAN_SPORTS as readonly unknown[]).includes(raw.sport) ? (raw.sport as PlanSport) : fail("sport must be swim, bike, run, brick, lift or other");
  const title = typeof raw.title === "string" ? raw.title.trim() : "";
  if (!title || title.length > PLAN_LIMITS.title) fail("title must be 1 to 80 characters");
  const detail = textOrNull(raw.detail, PLAN_LIMITS.detail, "detail") ?? "";
  const template = (textOrNull(typeof raw.template === "string" ? raw.template.trim() : raw.template, PLAN_LIMITS.name, "template") ?? "") || null;
  const week = wholeOrNull(raw.week, 1, 100, "week");
  const block = textOrNull(raw.block, 40, "block");
  const key = absent(raw.key) ? false : typeof raw.key === "boolean" ? raw.key : fail("key must be true or false");
  const intensity = textOrNull(raw.intensity, 20, "intensity");
  let parts: PlanPart[] | null = null;
  if (!absent(raw.parts)) {
    if (!Array.isArray(raw.parts) || raw.parts.length < 1 || raw.parts.length > 4) fail("parts must be a list of 1 to 4 parts");
    parts = (raw.parts as unknown[]).map((q): PlanPart => {
      if (!isObj(q) || (q.sport !== "swim" && q.sport !== "bike" && q.sport !== "run")) return fail("each part's sport must be swim, bike or run");
      return { sport: q.sport, ...amounts(q) };
    });
  }
  return { source, day, start, sport, title, plan: amounts(raw.plan), detail, template, week, block, key, intensity, parts, file };
}

function checkTemplate(raw: unknown): PlanTemplate {
  if (!isObj(raw)) return fail("not a template");
  const name = typeof raw.name === "string" ? raw.name.trim().replace(/\s+/g, " ") : "";
  if (!name || name.length > PLAN_LIMITS.name) fail("name must be 1 to 60 characters");
  const note = textOrNull(raw.note, PLAN_LIMITS.detail, "note") ?? "";
  if (!Array.isArray(raw.items) || raw.items.length < 1 || raw.items.length > PLAN_LIMITS.items) fail("items must be a list of 1 to 30 exercises");
  const items = (raw.items as unknown[]).map((i): PlanTemplateItem => {
    if (!isObj(i)) return fail("an item is not an exercise");
    const n = typeof i.name === "string" ? i.name.trim().replace(/\s+/g, " ") : "";
    if (!n || n.length > PLAN_LIMITS.name) fail("each exercise needs a name of 1 to 60 characters");
    const measure = i.measure === "reps" || i.measure === "secs" ? i.measure : fail("measure must be reps or secs");
    return { name: n, measure, sets: wholeOrNull(i.sets, 1, PLAN_LIMITS.items, "sets") ?? fail("sets must be a whole number from 1 to 30"), reps: wholeOrNull(i.reps, 0, 1_000, "reps"), secs: wholeOrNull(i.secs, 0, 36_000, "secs") };
  });
  return { name, note, items };
}

function checkWeek(raw: unknown): PlanWeek | null {
  if (!isObj(raw) || typeof raw.week !== "number" || !Number.isInteger(raw.week) || raw.week < 1 || raw.week > 100 || !isDay(raw.monday)) return null;
  const n = (v: unknown, max: number) => (typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= max ? v : null);
  return { week: raw.week, monday: raw.monday, block: typeof raw.block === "string" ? raw.block.slice(0, 40) : null, recovery: raw.recovery === true,
    swim_yd: n(raw.swim_yd, 100_000), bike_min: n(raw.bike_min, 10_080), run_mi: n(raw.run_mi, 1_000), lifts: n(raw.lifts, 50), endurance_h: n(raw.endurance_h, 168), lift_h: n(raw.lift_h, 168),
    long_ride_min: n(raw.long_ride_min, 1_440), long_run_mi: n(raw.long_run_mi, 200), note: typeof raw.note === "string" ? raw.note.slice(0, 500) : "" };
}

function checkRules(raw: unknown): PlanRules | null {
  if (!isObj(raw)) return null;
  let morning: PlanRules["morning"] = null;
  if (isObj(raw.morning)) {
    const m = raw.morning, h = m.rest_if_two_nights_under_h;
    morning = {
      rest_if_two_nights_under_h: typeof h === "number" && h > 0 && h < 24 ? h : null,
      ease_if_hrv_status: Array.isArray(m.ease_if_hrv_status) ? m.ease_if_hrv_status.filter((x): x is string => typeof x === "string" && /^[A-Z_]{1,20}$/.test(x)).slice(0, 6) : [],
      ease_means: typeof m.ease_means === "string" ? m.ease_means.slice(0, 500) : "",
    };
  }
  const notes = Object.entries(raw).filter(([k, v]) => k !== "morning" && typeof v === "string").slice(0, 20).map(([name, text]) => ({ name: name.slice(0, 40), text: (text as string).slice(0, PLAN_LIMITS.detail) }));
  return { morning, notes };
}

function checkMeta(raw: unknown): PlanMeta | null {
  if (!isObj(raw)) return null;
  const s = (v: unknown, max: number) => (typeof v === "string" && v.length <= max ? v : null);
  const race = isObj(raw.race) && typeof raw.race.name === "string" && isDay(raw.race.day) ? { name: raw.race.name.slice(0, 80), day: raw.race.day } : null;
  const blocks = Array.isArray(raw.blocks) ? raw.blocks.slice(0, 20).flatMap((b): PlanBlock[] => {
    if (!isObj(b) || typeof b.block !== "string" || !isDay(b.start) || !isDay(b.end) || !Array.isArray(b.weeks) || b.weeks.length !== 2 || !b.weeks.every((w) => Number.isInteger(w))) return [];
    return [{ name: typeof b.name === "string" ? b.name.slice(0, 80) : b.block.slice(0, 40), block: b.block.slice(0, 40), start: b.start, end: b.end, weeks: [b.weeks[0] as number, b.weeks[1] as number],
      recovery_weeks: Array.isArray(b.recovery_weeks) ? b.recovery_weeks.filter((w): w is number => Number.isInteger(w)).slice(0, 60) : [] }];
  }) : [];
  const weight = Array.isArray(raw.weight_targets_lb) ? raw.weight_targets_lb.slice(0, 100).flatMap((w) =>
    isObj(w) && isDay(w.monday) && typeof w.lb === "number" && w.lb >= 80 && w.lb <= 500 ? [{ week: typeof w.week === "number" && Number.isInteger(w.week) ? w.week : null, monday: w.monday, lb: w.lb }] : []) : [];
  return { id: s(raw.id, 80), status: s(raw.status, 200), written: isDay(raw.written) ? raw.written : null, race, blocks, rules: checkRules(raw.rules), weight_targets_lb: weight };
}
/** Field by field, the later file's value wins where it has one: a week file's thin meta never blanks the season's. */
function mergeMeta(a: PlanMeta | null, b: PlanMeta | null): PlanMeta | null {
  if (!a || !b) return b ?? a;
  return { id: b.id ?? a.id, status: b.status ?? a.status, written: b.written ?? a.written, race: b.race ?? a.race, blocks: b.blocks.length ? b.blocks : a.blocks, rules: b.rules ?? a.rules, weight_targets_lb: b.weight_targets_lb.length ? b.weight_targets_lb : a.weight_targets_lb };
}

const planCache = new Map<string, { stamp: string; plan: Plan }>();
export const byDayStart = (a: { day: string; start: string | null; source: string }, b: { day: string; start: string | null; source: string }) =>
  a.day.localeCompare(b.day) || (a.start ?? "99:99").localeCompare(b.start ?? "99:99") || a.source.localeCompare(b.source);

/**
 * Every plan-*.json in the folder, folded into one plan. A session present in two files is one session: the copy
 * from the file with the later meta.written wins, then the later file name. A session, template or file that
 * cannot be read is skipped and named; the rest still load. The result is cached until a file changes, and is
 * shared: callers must not change it.
 */
export function readPlan(dir: string | undefined): Plan {
  if (!dir) return emptyPlan();
  let names: string[];
  try { names = readdirSync(dir).filter((n) => PLAN_FILE_RE.test(n)).sort(); } catch { return emptyPlan(); }
  const skipped: Plan["skipped"] = names.slice(PLAN_LIMITS.files).map((file) => ({ file, at: "file", why: `more than ${PLAN_LIMITS.files} plan files; this one is not read` }));
  names = names.slice(0, PLAN_LIMITS.files);
  const facts = names.map((n) => { try { return { n, s: lstatSync(join(dir, n)) }; } catch { return { n, s: null }; } });
  const stamp = facts.map(({ n, s }) => `${n}:${s ? `${s.isFile() ? "f" : "x"}:${s.size}:${s.mtimeMs}` : "gone"}`).join("|");
  const hit = planCache.get(dir);
  if (hit && hit.stamp === stamp) return hit.plan;

  const reads: Array<{ name: string; rank: string; body: Record<string, unknown> }> = [];
  for (const { n, s } of facts) {
    // lstat: a link is not followed out of the plan folder.
    if (!s || !s.isFile()) { skipped.push({ file: n, at: "file", why: "not a plain file" }); continue; }
    if (s.size > PLAN_LIMITS.fileBytes) { skipped.push({ file: n, at: "file", why: "larger than 4 MB" }); continue; }
    let body: unknown;
    try { body = JSON.parse(readFileSync(join(dir, n), "utf8")); } catch { skipped.push({ file: n, at: "file", why: "not JSON" }); continue; }
    if (!isObj(body) || !Array.isArray(body.sessions)) { skipped.push({ file: n, at: "file", why: "no sessions list: not a plan in the shape the Mac writes" }); continue; }
    const written = isObj(body.meta) && isDay(body.meta.written) ? body.meta.written : "";
    reads.push({ name: n, rank: `${written}\u0000${n}`, body });
  }
  reads.sort((a, b) => (a.rank < b.rank ? -1 : a.rank > b.rank ? 1 : 0));

  const sessions = new Map<string, PlanSession>(), templates = new Map<string, PlanTemplate>(), weeks = new Map<string, PlanWeek>();
  let meta: PlanMeta | null = null;
  for (const r of reads) {
    (r.body.sessions as unknown[]).forEach((raw, i) => {
      try { const s = checkPlanSession(raw, r.name); sessions.set(s.source, s); }
      catch (e) {
        if (!(e instanceof Unreadable)) throw e;
        const src = isObj(raw) && typeof raw.source === "string" && raw.source && raw.source.length <= PLAN_LIMITS.source ? raw.source : `#${i + 1}`;
        skipped.push({ file: r.name, at: src, why: e.message });
      }
    });
    (Array.isArray(r.body.templates) ? r.body.templates : []).forEach((raw, i) => {
      try { const t = checkTemplate(raw); templates.set(exerciseKey(t.name), t); }
      catch (e) { if (!(e instanceof Unreadable)) throw e; skipped.push({ file: r.name, at: `template #${i + 1}`, why: e.message }); }
    });
    (Array.isArray(r.body.weeks) ? r.body.weeks : []).forEach((raw, i) => {
      const w = checkWeek(raw);
      if (w) weeks.set(w.monday, w); else skipped.push({ file: r.name, at: `week #${i + 1}`, why: "not a plan week (week number and a Monday)" });
    });
    meta = mergeMeta(meta, checkMeta(r.body.meta));
  }
  let list = [...sessions.values()].sort(byDayStart);
  if (list.length > PLAN_LIMITS.sessions) { skipped.push({ file: "", at: "plan", why: `more than ${thousands(PLAN_LIMITS.sessions)} sessions; the latest are not read` }); list = list.slice(0, PLAN_LIMITS.sessions); }
  const plan: Plan = { sessions: list, templates: [...templates.values()].slice(0, PLAN_LIMITS.templates), meta, weeks: [...weeks.values()].sort((a, b) => a.monday.localeCompare(b.monday)), files: reads.map((r) => r.name).sort(), skipped };
  planCache.set(dir, { stamp, plan });
  return plan;
}

// ── What he logs by hand ────────────────────────────────────────────────────
export type Entry = { id: number; ts: string; date: string; device: string } & (
  | { kind: "weight"; lb: number }
  | { kind: "lift"; exercise: string; lb: number; reps: number; sets: number }
  | { kind: "note"; text: string }
  /** A swim, ride or run he did without Garmin (or before it synced): a pool swim in yards, a ride or run in miles. */
  | { kind: "activity"; sport: "swim" | "bike" | "run"; minutes: number; miles?: number; yards?: number; start?: string; note?: string });
/** An entry before the log gives it an id, a time and a device: Omit applied to each kind of entry, not to their union. */
export type NewEntryChecked = Entry extends infer E ? (E extends unknown ? Omit<E, "id" | "ts" | "device"> : never) : never;
type LogRow = ({ ev: "add" } & Entry) | { ev: "remove"; id: number; ts: string; device: string } | ({ ev: "session" } & SessionEvent);
export type NewEntry = { kind?: unknown; date?: unknown; lb?: unknown; exercise?: unknown; reps?: unknown; sets?: unknown; text?: unknown; sport?: unknown; minutes?: unknown; miles?: unknown; yards?: unknown; start?: unknown; note?: unknown };

/** A request to log something, checked. Returns the reason it is not loggable, as words for him. */
export function checkEntry(e: NewEntry, today: string): { ok: true; entry: NewEntryChecked } | { ok: false; why: string } {
  const date = typeof e.date === "string" && DAY_RE.test(e.date) ? e.date : today;
  if (date > today) return { ok: false, why: "That date has not happened yet." };
  const n = (v: unknown, lo: number, hi: number) => (typeof v === "number" && Number.isFinite(v) && v >= lo && v <= hi ? v : null);
  if (e.kind === "weight") { const lb = n(e.lb, 80, 500); return lb === null ? { ok: false, why: "Body weight must be between 80 and 500 lb." } : { ok: true, entry: { kind: "weight", date, lb: round(lb, 1) } }; }
  if (e.kind === "lift") {
    const exercise = typeof e.exercise === "string" ? e.exercise.replace(/\s+/g, " ").trim().slice(0, 40) : "";
    const lb = n(e.lb, 0, 1500), reps = n(e.reps, 1, 500), sets = n(e.sets, 1, 50);
    if (!exercise) return { ok: false, why: "Name the lift." };
    if (lb === null || reps === null || sets === null || !Number.isInteger(reps) || !Number.isInteger(sets)) return { ok: false, why: "A lift needs a weight, whole reps and whole sets." };
    return { ok: true, entry: { kind: "lift", date, exercise, lb: round(lb, 1), reps, sets } };
  }
  if (e.kind === "note") { const text = typeof e.text === "string" ? e.text.trim().slice(0, 500) : ""; return text ? { ok: true, entry: { kind: "note", date, text } } : { ok: false, why: "The note is empty." }; }
  if (e.kind === "activity") {
    const sport = e.sport === "swim" || e.sport === "bike" || e.sport === "run" ? e.sport : null;
    if (!sport) return { ok: false, why: "Log a swim, a ride or a run." };
    const minutes = n(e.minutes, 1, 1_440);
    if (minutes === null) return { ok: false, why: "Give the minutes, 1 to 1,440." };
    const given = (v: unknown) => v !== undefined && v !== null;
    if (sport === "swim" && given(e.miles)) return { ok: false, why: "A swim is logged in yards." };
    if (sport !== "swim" && given(e.yards)) return { ok: false, why: "A ride or a run is logged in miles." };
    const miles = given(e.miles) ? n(e.miles, 0, PLAN_LIMITS.miles) : undefined, yards = given(e.yards) ? n(e.yards, 0, PLAN_LIMITS.yards) : undefined;
    if (miles === null) return { ok: false, why: "Miles go from 0 to 200." };
    if (yards === null) return { ok: false, why: "Yards go from 0 to 20,000." };
    const start = given(e.start) ? (typeof e.start === "string" && CLOCK_RE.test(e.start) ? e.start : null) : undefined;
    if (start === null) return { ok: false, why: "The start is HH:MM, 00:00 to 23:59." };
    const note = given(e.note) ? (typeof e.note === "string" && e.note.trim().length <= 500 ? e.note.trim() : null) : undefined;
    if (note === null) return { ok: false, why: "A note is at most 500 characters." };
    return { ok: true, entry: { kind: "activity", date, sport, minutes: round(minutes, 1), ...(miles !== undefined ? { miles: round(miles, 2) } : {}), ...(yards !== undefined ? { yards: Math.round(yards) } : {}), ...(start ? { start } : {}), ...(note ? { note } : {}) } };
  }
  return { ok: false, why: "Log a weight, a lift, a note, or a swim, ride or run." };
}

/**
 * training.jsonl, append-only. Three kinds of row: `add` (an entry he logged), `session` (an event on a planned
 * or hub-made session: mark, note, link, move, set, add) and `remove` (names the id of either; it leaves the
 * day, and both rows stay in the file, ISC-120). Entries and events share one id sequence.
 */
export class TrainingLog {
  readonly dir: string;
  private readonly path: string;
  private entries = new Map<number, Entry>();
  private events = new Map<number, StoredEvent>();
  private nextId = 1;
  constructor(dir: string) {
    this.dir = dir;
    this.path = join(dir, "training.jsonl");
    if (repairTail(this.path) === "torn_line_dropped") console.error(`[training] dropped a torn last line of ${this.path}`);
    for (const r of readLines<LogRow>(this.path).rows) {
      if (r.ev === "add") { const { ev: _ev, ...e } = r; this.entries.set(e.id, e); this.nextId = Math.max(this.nextId, e.id + 1); }
      else if (r.ev === "session") { const { ev: _ev, ...e } = r; this.events.set(e.id, { ...e, removed: false }); this.nextId = Math.max(this.nextId, e.id + 1); }
      else if (r.ev === "remove") { this.entries.delete(r.id); const e = this.events.get(r.id); if (e) e.removed = true; }
    }
  }
  private write(r: LogRow): void { appendFileSync(this.path, JSON.stringify(r) + "\n", { mode: 0o600 }); }
  add(e: NewEntryChecked, device: string): Entry {
    const entry = { ...e, id: this.nextId++, ts: new Date().toISOString(), device } as Entry;
    this.write({ ev: "add", ...entry });
    this.entries.set(entry.id, entry);
    return entry;
  }
  /** An event on a session. A session made on the hub (source null) is named `hub:<its event id>`. */
  addEvent(source: string | null, cmd: Command, device: string): SessionEvent {
    const id = this.nextId++;
    const e: SessionEvent = { id, ts: new Date().toISOString(), device, source: source ?? `hub:${id}`, cmd };
    this.write({ ev: "session", ...e });
    this.events.set(id, { ...e, removed: false });
    return e;
  }
  /** Every session event, removed ones included (they still count in a session's rev). */
  sessionEvents(): StoredEvent[] { return [...this.events.values()]; }
  /** The session event with this id, if the id is one. */
  event(id: number): StoredEvent | undefined { return this.events.get(id); }
  /** The entry or event leaves the day; both rows stay in the file (ISC-120). */
  remove(id: number, device: string): boolean {
    const ev = this.events.get(id);
    if (!this.entries.has(id) && !(ev && !ev.removed)) return false;
    this.write({ ev: "remove", id, ts: new Date().toISOString(), device });
    this.entries.delete(id);
    if (ev) ev.removed = true;
    return true;
  }
  /** Every swim, ride and run he logged by hand, as the matcher reads them. */
  activities(): HandActivity[] {
    return [...this.entries.values()].flatMap((e) => (e.kind === "activity" ? [{ id: e.id, date: e.date, sport: e.sport, minutes: e.minutes, miles: e.miles, yards: e.yards, start: e.start, note: e.note }] : []));
  }
  between(from: string, to: string): Entry[] { return [...this.entries.values()].filter((e) => e.date >= from && e.date <= to).sort((a, b) => a.id - b.id); }
  weights(limit = 30): Array<{ date: string; lb: number }> {
    const byDay = new Map<string, number>();
    for (const e of this.entries.values()) if (e.kind === "weight") byDay.set(e.date, e.lb);
    return [...byDay].sort((a, b) => a[0].localeCompare(b[0])).slice(-limit).map(([date, lb]) => ({ date, lb }));
  }
}

// ── The view ────────────────────────────────────────────────────────────────
export type Sport = "swim" | "bike" | "run" | "lift" | "other";
export function sportOf(type: string): Sport {
  const t = type.toLowerCase();
  if (t.includes("swim")) return "swim";
  if (t.includes("cycling") || t.includes("biking") || t.includes("ride") || t.includes("bike")) return "bike";
  if (t.includes("run")) return "run";
  if (t.includes("strength")) return "lift";
  return "other";
}
/** Hours per sport. `total` is swim, bike, run and lift; `other` (a walk, yoga) is shown but not in the total. */
export interface Hours { swim: number; bike: number; run: number; lift: number; other: number; total: number }
export interface Totals { swim_yd: number; bike_min: number; run_mi: number; lifts: number; hours: Hours }
export interface PlannedTotals extends Totals {
  /** Bricks whose plan has no bike and run parts: their minutes count as bike and nothing as run. */
  unsplit_bricks: number;
  /** Legs whose time was estimated from distance because the plan gives none. */
  estimated: number;
}
export interface DoneTotals extends Totals {
  /** Minutes of multisport activities whose legs did not arrive as their own activities: in the total hours, in no sport. */
  multi_min: number;
}

// Paces for a leg the plan gives by distance only, from PLAN.md: pool 2:00 per 100 yd, easy run 10:00 per mile, 16 mph on the bike.
const MIN_PER = { swim: 1 / 50, run: 10, bike: 60 / 16 } as const;
/** Hours to one decimal, rounded from minutes exactly (minutes / 6 is tenths of an hour). */
const hoursOf = (min: number): number => Math.round(min / 6) / 10;

/** The plan's numbers for a set of sessions: per sport, and hours. A brick counts its parts; a brick with no parts counts as bike and says so. */
export function plannedTotals(sessions: PlanSession[]): PlannedTotals {
  const min = { swim: 0, bike: 0, run: 0, lift: 0, other: 0 };
  let swim_yd = 0, bike_min = 0, run_mi = 0, lifts = 0, unsplit = 0, estimated = 0;
  const leg = (sport: "swim" | "bike" | "run", a: PlanAmounts) => {
    const dist = sport === "swim" ? a.yards ?? 0 : a.miles ?? 0;
    let m = a.minutes;
    if (m === null && dist > 0) { m = dist * MIN_PER[sport]; estimated++; }
    min[sport] += m ?? 0;
    if (sport === "swim") swim_yd += a.yards ?? 0;
    else if (sport === "bike") bike_min += m ?? 0;
    else run_mi += a.miles ?? 0;
  };
  for (const s of sessions) {
    if (s.sport === "swim" || s.sport === "bike" || s.sport === "run") leg(s.sport, s.plan);
    else if (s.sport === "brick") {
      if (s.parts?.length) for (const p of s.parts) leg(p.sport, p);
      else { unsplit++; bike_min += s.plan.minutes ?? 0; min.bike += s.plan.minutes ?? 0; }
    } else if (s.sport === "lift") { lifts++; min.lift += s.plan.minutes ?? 0; }
    else min.other += s.plan.minutes ?? 0;
  }
  return { swim_yd: Math.round(swim_yd), bike_min: Math.round(bike_min), run_mi: round(run_mi, 1), lifts, unsplit_bricks: unsplit, estimated,
    hours: { swim: hoursOf(min.swim), bike: hoursOf(min.bike), run: hoursOf(min.run), lift: hoursOf(min.lift), other: hoursOf(min.other), total: hoursOf(min.swim + min.bike + min.run + min.lift) } };
}
/**
 * What was done, from workouts: Garmin's and the ones he logged by hand. A hand entry Garmin also recorded counts
 * once (Garmin's); a multisport activity whose legs arrived on their own counts as its legs. A lift day is any
 * day with a strength workout, plus the days given (lifts he logged, lift sessions done).
 */
export function doneTotals(workouts: Workout[], liftDays: Iterable<string> = []): DoneTotals {
  const min = { swim: 0, bike: 0, run: 0, lift: 0, other: 0, multi: 0 }, days = new Set(liftDays);
  let yd = 0, bike = 0, mi = 0;
  for (const w of workouts) {
    if (w.duplicate_of) continue;
    if (w.sport === "multi") { if (legsOf(w, workouts).length === 0) min.multi += w.minutes ?? 0; continue; }
    min[w.sport] += w.minutes ?? 0;
    if (w.sport === "swim") yd += w.yards ?? 0;
    else if (w.sport === "bike") bike += w.minutes ?? 0;
    else if (w.sport === "run") mi += w.miles ?? 0;
    else if (w.sport === "lift") days.add(w.day);
  }
  return { swim_yd: Math.round(yd / 25) * 25, bike_min: Math.round(bike), run_mi: round(mi, 1), lifts: days.size, multi_min: Math.round(min.multi),
    hours: { swim: hoursOf(min.swim), bike: hoursOf(min.bike), run: hoursOf(min.run), lift: hoursOf(min.lift), other: hoursOf(min.other), total: hoursOf(min.swim + min.bike + min.run + min.lift + min.multi) } };
}
/** What was done on these Garmin days and in these log entries. */
export function actualTotals(days: HealthDay[], logged: Entry[]): DoneTotals {
  const hand = logged.flatMap((e): HandActivity[] => (e.kind === "activity" ? [{ id: e.id, date: e.date, sport: e.sport, minutes: e.minutes, miles: e.miles, yards: e.yards, start: e.start, note: e.note }] : []));
  return doneTotals(workoutsOf(days, hand), logged.flatMap((e) => (e.kind === "lift" ? [e.date] : [])));
}

const addDays = (day: string, n: number): string => { const d = new Date(`${day}T12:00:00Z`); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
/** Monday to Sunday holding the day. */
export function weekOf(day: string): string[] {
  const dow = (new Date(`${day}T12:00:00Z`).getUTCDay() + 6) % 7;
  return Array.from({ length: 7 }, (_, i) => addDays(day, i - dow));
}
/** The calendar day in his time zone. */
export function localDay(now: Date, tz: string): string {
  const p = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
  return DAY_RE.test(p) ? p : now.toISOString().slice(0, 10);
}
export function localHour(now: Date, tz: string): number {
  return Number(new Intl.DateTimeFormat("en-US", { timeZone: tz, hour: "2-digit", hour12: false }).format(now)) % 24;
}

export type Call = "go" | "ease" | "rest" | "nodata";

/** The numbers the morning call uses when the plan sets none (the card then says so). */
export const MORNING_DEFAULTS = { rest_under_h: 6.5, ease_means: "any hard or steady session becomes easy at the same duration" } as const;
/** The morning rules in force: the plan's own (meta.rules.morning) where it sets them, else the defaults. */
export interface MorningRules { rest_under_h: number; ease_means: string; from: "plan" | "default" }
export function morningRules(plan: Plan | null): MorningRules {
  const m = plan?.meta?.rules?.morning ?? null;
  if (!m) return { ...MORNING_DEFAULTS, from: "default" };
  return { rest_under_h: m.rest_if_two_nights_under_h ?? MORNING_DEFAULTS.rest_under_h, ease_means: m.ease_means || MORNING_DEFAULTS.ease_means, from: "plan" };
}

/** A call, why it was made in words, the one rule that made it (named on the card, P12), and whose numbers it used. */
export interface MorningCall { call: Call; why: string; rule: string; from: MorningRules["from"] }

/**
 * The morning call for `day`, from the night before it (sleep and HRV on a Garmin day are from the night that ended
 * that morning). In order, the first that holds:
 *   rest  both of the last two nights under the plan's sleep line (rest_if_two_nights_under_h);
 *   ease  last night's HRV under Garmin's own balanced band for that night (hrv_balanced_low), or Garmin's status
 *         LOW two nights running (D4);
 *   go    otherwise.
 * D4 replaces the plan's one-night status rule (ease_if_hrv_status): Garmin called 8 of 9 nights after the marathon LOW
 * or UNBALANCED while his HRV sat inside its band, and a card that says ease every day is not read.
 */
export function morningCall(day: string, health: HealthFile | null, rules: MorningRules = morningRules(null)): MorningCall {
  const by = new Map((health?.days ?? []).map((d) => [d.day, d] as const));
  const last = by.get(day), before = by.get(addDays(day, -1)), from = rules.from, h = rules.rest_under_h;
  if (!last || (last.sleep_h === undefined && !last.hrv_status && last.hrv === undefined))
    return { call: "nodata", why: "No sleep or HRV reading for last night yet.", rule: "no reading for last night", from };
  if (last.sleep_h !== undefined && before?.sleep_h !== undefined && last.sleep_h < h && before.sleep_h < h)
    return { call: "rest", why: `Two short nights (${before.sleep_h} h, then ${last.sleep_h} h, both under ${h} h). Skip the morning session and sleep.`, rule: `two nights under ${h} h (${from === "plan" ? "the plan's rule" : "the default"})`, from };
  const band = last.hrv_low !== undefined && last.hrv_high !== undefined ? `${last.hrv_low} to ${last.hrv_high}` : null;
  if (last.hrv !== undefined && last.hrv_low !== undefined && last.hrv < last.hrv_low)
    return { call: "ease", why: `HRV ${last.hrv} is under its balanced range (${band ?? `from ${last.hrv_low}`}) for last night. Ease off today.`, rule: "HRV below its balanced band (D4)", from };
  if (last.hrv_status === "LOW" && before?.hrv_status === "LOW")
    return { call: "ease", why: `HRV status LOW two nights running${last.hrv !== undefined ? ` (HRV ${last.hrv})` : ""}. Ease off today.`, rule: "HRV status LOW two nights running (D4)", from };
  const hrv = last.hrv !== undefined ? (band ? `HRV ${last.hrv} inside its balanced range (${band})` : `HRV ${last.hrv}`) : last.hrv_status ? `HRV ${last.hrv_status.toLowerCase()}` : "";
  return { call: "go", why: `${[last.sleep_h !== undefined ? `Sleep ${last.sleep_h} h` : "", hrv].filter(Boolean).join(", ")}. Train as planned.`, rule: "none fired", from };
}

/** What the card adds around the call: what easing means, the week so far, the race. All optional. */
export interface BriefExtra { ease_means?: string; week?: { planned_h: number; done_h: number } | null; race?: Race | null }
/** The morning card's words: the call, today's sessions in start order (key ones marked), why, what ease means, the week, the race, the rule. */
export function briefText(day: string, sessions: Array<Pick<PlanSession, "day" | "start" | "source" | "title" | "key">>, c: MorningCall, x: BriefExtra = {}): string {
  const head = c.call === "go" ? "Go as planned." : c.call === "ease" ? "Ease off today." : c.call === "rest" ? "Rest this morning." : "No reading yet.";
  const lines = [...sessions].sort(byDayStart).map((s) => `${s.start ? `${s.start} ` : ""}${s.title}${s.key ? " (key)" : ""}`);
  const parts = [`**Today, ${day}.** ${head}`, lines.length ? lines.join("\n") : "Nothing is planned for today.", c.why];
  if (c.call === "ease" && lines.length && x.ease_means) parts.push(`For today's sessions, ease means: ${x.ease_means.replace(/\.?\s*$/, "")}.`);
  const tail: string[] = [];
  if (x.week) tail.push(`This week: ${x.week.done_h} h done of ${x.week.planned_h} h planned.`);
  if (x.race && x.race.days_to_go > 0) tail.push(`${x.race.days_to_go} day${x.race.days_to_go === 1 ? "" : "s"} to ${x.race.name}.`);
  else if (x.race && x.race.days_to_go === 0) tail.push(`Race day: ${x.race.name}.`);
  if (tail.length) parts.push(tail.join(" "));
  // With no reading no rule was weighed, and the why above already says there is no reading: no rule line.
  if (c.call !== "nodata") parts.push(`Rule: ${c.rule}.${c.from === "default" ? ` The plan sets no morning rules, so the defaults stand (${MORNING_DEFAULTS.rest_under_h} h of sleep).` : ""}`);
  return parts.join("\n\n");
}

/** A session as the view shows it: the plan's copy with his events applied, and whether it was done. */
export type SessionView = Session & Matched;

/** The plan's sessions with his events applied (moved, marked, added on the hub), in day and start order. */
export function liveSessions(plan: Plan, log: TrainingLog): Session[] {
  return [...foldSessions(plan.sessions, log.sessionEvents()).values()].sort(byDayStart);
}

/**
 * Planned against done for the days from..to: the sessions of those days, matched with the workouts of those
 * days (Garmin's and his hand-logged swims, rides and runs) and any workout a session there links by hand.
 * `today` decides what is missed. `done` is what was done in those days, each workout counted once.
 */
export function matchDays(sessions: Session[], health: HealthFile | null, hand: HandActivity[], liftsLogged: string[], from: string, to: string, today: string): { sessions: SessionView[]; workouts: Workout[]; unplanned: Workout[]; done: DoneTotals } {
  const inRange = (d: string) => d >= from && d <= to;
  const mine = sessions.filter((s) => inRange(s.day));
  const linked = new Set(mine.flatMap((s) => s.link ?? []));
  const all = workoutsOf(health?.days ?? [], hand);
  const workouts = all.filter((w) => inRange(w.day) || linked.has(w.id));
  const m = matchSessions(mine, workouts, today);
  const views = mine.map((s) => ({ ...s, ...m.bySession.get(s.source)! }));
  // A lift day: a strength workout, a lift he logged, or a lift session done (marked, or with a set ticked).
  const liftDays = [...liftsLogged.filter(inRange), ...views.filter((s) => s.sport === "lift" && s.state === "done").map((s) => s.day)];
  return { sessions: views, workouts, unplanned: m.unplanned.filter((w) => inRange(w.day)), done: doneTotals(all.filter((w) => inRange(w.day)), liftDays) };
}

/** The race the season builds to: the plan's own (meta.race), else IRONMAN Maryland on 2027-09-18 (TELOS G5). */
export const RACE_FALLBACK = { name: "IRONMAN Maryland", day: "2027-09-18" } as const;
export interface Race { name: string; day: string; days_to_go: number }
/** Whole calendar days from one day to another. */
export const daysBetween = (from: string, to: string): number => Math.round((Date.parse(`${to}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`)) / 86_400_000);
export function raceOf(plan: Plan, today: string): Race {
  const r = plan.meta?.race ?? RACE_FALLBACK;
  return { name: r.name, day: r.day, days_to_go: daysBetween(today, r.day) };
}

/** Where a week sits in the season: its number, block and recovery flag, the plan's own numbers for it, and the weight target. */
export interface WeekFacts { monday: string; number: number | null; block: string | null; recovery: boolean; plan: PlanWeek | null; weight_target_lb: number | null }
export function weekFacts(plan: Plan, monday: string, sessions: Array<{ week: number | null; block: string | null }> = []): WeekFacts {
  const pw = plan.weeks.find((w) => w.monday === monday) ?? null;
  const number = pw?.week ?? sessions.find((s) => s.week !== null)?.week ?? null;
  const inBlock = plan.meta?.blocks.find((b) => b.start <= monday && monday <= b.end) ?? null;
  const block = pw?.block ?? inBlock?.block ?? sessions.find((s) => s.block !== null)?.block ?? null;
  const recovery = pw ? pw.recovery : number !== null && (inBlock?.recovery_weeks.includes(number) ?? false);
  // The target in force: the latest one set for this Monday or before it.
  const target = (plan.meta?.weight_targets_lb ?? []).filter((t) => t.monday <= monday).sort((a, b) => a.monday.localeCompare(b.monday)).at(-1);
  return { monday, number, block, recovery, plan: pw, weight_target_lb: target?.lb ?? null };
}

/** Every body weight on file: Garmin's scale days and the ones he typed, the typed one winning for its day. */
function allWeights(health: HealthFile | null, log: TrainingLog): Array<{ date: string; lb: number }> {
  const garmin = (health?.days ?? []).flatMap((d) => (d.weight_kg ? [{ date: d.day, lb: round(d.weight_kg * 2.20462, 1) }] : []));
  const typed = log.weights(Number.MAX_SAFE_INTEGER), typedDays = new Set(typed.map((w) => w.date));
  return [...garmin.filter((w) => !typedDays.has(w.date)), ...typed].sort((a, b) => a.date.localeCompare(b.date));
}

export interface TrainingView {
  date: string;
  /** The race and how many days are left, counted from his today. */
  race: Race;
  /** The day's sessions, in start order, each with its state (done, skipped, missed, planned) and what did it. */
  sessions: SessionView[];
  /** The day's workouts no session took. */
  unplanned: Workout[];
  /** The morning call for that day, by the plan's own rules (D4 for HRV), naming the rule that fired. */
  call: MorningCall;
  last_night: Pick<HealthDay, "sleep_h" | "sleep_score" | "hrv" | "hrv_week" | "hrv_status" | "hrv_low" | "hrv_high" | "rhr" | "bb_max"> | null;
  done: Activity[];
  /** What he logged that day. A swim, ride or run Garmin also recorded carries `duplicate_of`, Garmin's workout id, and is not counted twice. */
  logged: Array<Entry & { duplicate_of?: string }>;
  /** Monday to Sunday: where the week sits in the season, every session with its state, and planned against done (`actual`), hours included. */
  week: WeekFacts & { days: Array<{ date: string; sessions: SessionView[]; done: Activity[] }>; sessions: SessionView[]; planned: PlannedTotals; actual: DoneTotals };
  weights: Array<{ date: string; lb: number }>;
  /** Seconds since the Mac last pushed Garmin data, or null when the hub has none. */
  health_age_s: number | null;
  /**
   * Seconds since the Mac last fetched from Garmin (the newest fetch the last push read), or null when that is not
   * known. This, not the push's age, is how old the readings are: the push keeps running while the Garmin pull fails.
   */
  garmin_age_s: number | null;
  has_plan: boolean;
  /** The plan files read, and anything in them that could not be read, named so it can be fixed on the Mac. */
  plan_files: string[];
  plan_skipped: Plan["skipped"];
}

/** `today` is his calendar day, for what counts as missed; by default the UTC day of `now`. */
export function trainingView(date: string, plan: Plan, health: HealthFile | null, log: TrainingLog, now: Date, today = now.toISOString().slice(0, 10)): TrainingView {
  const healthBy = new Map((health?.days ?? []).map((d) => [d.day, d] as const));
  const week = weekOf(date), h = healthBy.get(date);
  const liftsLogged = log.between(week[0]!, week[6]!).flatMap((e) => (e.kind === "lift" ? [e.date] : []));
  const matched = matchDays(liveSessions(plan, log), health, log.activities(), liftsLogged, week[0]!, week[6]!, today);
  const twins = new Map(matched.workouts.flatMap((w) => (w.duplicate_of ? [[w.id, w.duplicate_of] as const] : [])));
  const planBy = new Map<string, SessionView[]>();
  for (const s of matched.sessions) planBy.set(s.day, [...(planBy.get(s.day) ?? []), s]);
  const pushed = health ? Date.parse(health.pushed_at) : NaN;
  const fetched = health?.fetched_at ? Date.parse(health.fetched_at) : NaN;
  const ageOf = (t: number): number | null => (Number.isFinite(t) ? Math.max(0, Math.round((now.getTime() - t) / 1000)) : null);
  return {
    date,
    race: raceOf(plan, today),
    sessions: planBy.get(date) ?? [],
    unplanned: matched.unplanned.filter((w) => w.day === date),
    call: morningCall(date, health, morningRules(plan)),
    last_night: h ? { sleep_h: h.sleep_h, sleep_score: h.sleep_score, hrv: h.hrv, hrv_week: h.hrv_week, hrv_status: h.hrv_status, hrv_low: h.hrv_low, hrv_high: h.hrv_high, rhr: h.rhr, bb_max: h.bb_max } : null,
    done: h?.activities ?? [],
    logged: log.between(date, date).map((e) => (twins.has(`h:${e.id}`) ? { ...e, duplicate_of: twins.get(`h:${e.id}`)! } : e)),
    week: { ...weekFacts(plan, week[0]!, matched.sessions), days: week.map((d) => ({ date: d, sessions: planBy.get(d) ?? [], done: healthBy.get(d)?.activities ?? [] })), sessions: matched.sessions, planned: plannedTotals(matched.sessions), actual: matched.done },
    weights: allWeights(health, log).slice(-30),
    health_age_s: ageOf(pushed),
    garmin_age_s: ageOf(fetched),
    has_plan: matched.sessions.length > 0 || plan.sessions.length > 0,
    plan_files: plan.files,
    plan_skipped: plan.skipped,
  };
}

// ── The season ──────────────────────────────────────────────────────────────
export interface SeasonRow {
  week: number | null; monday: string; block: string | null; recovery: boolean;
  /** The plan's own numbers for the week (its weeks[] row), beside what its sessions add up to. */
  plan: PlanWeek | null;
  planned: PlannedTotals;
  done: DoneTotals;
  sessions: Record<SessionState, number>;
  long_ride: { planned_min: number | null; done_min: number | null };
  long_run: { planned_mi: number | null; done_mi: number | null };
  weight: { target_lb: number | null; avg_lb: number | null; days: number };
}
export interface BlockRow { block: string; name: string; start: string; end: string; weeks: [number, number] | null; recovery_weeks: number[]; current: boolean; planned: PlannedTotals; done: DoneTotals }
export interface SeasonView { today: string; race: Race; plan: { id: string | null; status: string | null; written: string | null } | null; rows: SeasonRow[]; blocks: BlockRow[]; plan_files: string[]; plan_skipped: Plan["skipped"] }

/** The longest single bike (minutes) or run (miles) the sessions plan, a brick's part included. */
function longest(sessions: PlanSession[], sport: "bike" | "run"): number | null {
  const pick = (a: PlanAmounts) => (sport === "bike" ? a.minutes : a.miles) ?? 0;
  let m = 0;
  for (const s of sessions) {
    if (s.sport === sport) m = Math.max(m, pick(s.plan));
    else if (s.sport === "brick") for (const p of s.parts ?? []) if (p.sport === sport) m = Math.max(m, pick(p));
  }
  return m > 0 ? m : null;
}

/**
 * One row per plan week (the plan's weeks[] and every week a session falls in): block, recovery, planned and done
 * per sport with hours, the long ride and long run planned and done, and the weight target against the week's
 * average weight. Then one row per block. Matched once over the whole season, so a week is the same here as in
 * the day view.
 */
export function seasonView(plan: Plan, health: HealthFile | null, log: TrainingLog, today: string): SeasonView {
  const sessions = liveSessions(plan, log);
  const mondays = [...new Set([...plan.weeks.map((w) => w.monday), ...sessions.map((s) => weekOf(s.day)[0]!)])].sort();
  const base = { today, race: raceOf(plan, today), plan: plan.meta ? { id: plan.meta.id, status: plan.meta.status, written: plan.meta.written } : null, plan_files: plan.files, plan_skipped: plan.skipped };
  if (mondays.length === 0) return { ...base, rows: [], blocks: [] };
  const from = mondays[0]!, to = addDays(mondays.at(-1)!, 6);
  const liftsLogged = log.between(from, to).flatMap((e) => (e.kind === "lift" ? [e.date] : []));
  const m = matchDays(sessions, health, log.activities(), liftsLogged, from, to, today);
  const weights = allWeights(health, log);
  const tally = (a: string, b: string) => {
    const mine = m.sessions.filter((s) => s.day >= a && s.day <= b), workouts = m.workouts.filter((w) => w.day >= a && w.day <= b);
    const liftDays = [...liftsLogged.filter((d) => d >= a && d <= b), ...mine.filter((s) => s.sport === "lift" && s.state === "done").map((s) => s.day)];
    return { sessions: mine, workouts, done: doneTotals(workouts, liftDays) };
  };
  const rows = mondays.map((monday): SeasonRow => {
    const sunday = addDays(monday, 6), t = tally(monday, sunday), f = weekFacts(plan, monday, t.sessions);
    const counted = t.workouts.filter((w) => !w.duplicate_of);
    const most = (sport: "bike" | "run") => { const v = counted.filter((w) => w.sport === sport).map((w) => (sport === "bike" ? w.minutes : w.miles) ?? 0); return v.length ? round(Math.max(...v), 1) : null; };
    const ws = weights.filter((w) => w.date >= monday && w.date <= sunday);
    const states: Record<SessionState, number> = { done: 0, skipped: 0, missed: 0, planned: 0 };
    for (const s of t.sessions) states[s.state]++;
    return {
      week: f.number, monday, block: f.block, recovery: f.recovery, plan: f.plan, planned: plannedTotals(t.sessions), done: t.done, sessions: states,
      long_ride: { planned_min: f.plan?.long_ride_min ?? longest(t.sessions, "bike"), done_min: most("bike") },
      long_run: { planned_mi: f.plan?.long_run_mi ?? longest(t.sessions, "run"), done_mi: most("run") },
      weight: { target_lb: f.weight_target_lb, avg_lb: ws.length ? round(ws.reduce((n, w) => n + w.lb, 0) / ws.length, 1) : null, days: ws.length },
    };
  });
  // Blocks as the plan names them; a plan without them is grouped by the block its weeks carry.
  const named: Array<Omit<BlockRow, "current" | "planned" | "done">> = plan.meta?.blocks.length
    ? plan.meta.blocks.map((b) => ({ block: b.block, name: b.name, start: b.start, end: b.end, weeks: b.weeks, recovery_weeks: b.recovery_weeks }))
    : [...new Set(rows.flatMap((r) => (r.block ? [r.block] : [])))].map((b) => {
      const mine = rows.filter((r) => r.block === b), nums = mine.flatMap((r) => (r.week !== null ? [r.week] : []));
      return { block: b, name: b, start: mine[0]!.monday, end: addDays(mine.at(-1)!.monday, 6), weeks: nums.length ? [Math.min(...nums), Math.max(...nums)] as [number, number] : null, recovery_weeks: mine.filter((r) => r.recovery && r.week !== null).map((r) => r.week!) };
    });
  const blocks = named.map((b): BlockRow => { const t = tally(b.start, b.end); return { ...b, current: b.start <= today && today <= b.end, planned: plannedTotals(t.sessions), done: t.done }; });
  return { ...base, rows, blocks };
}

/** When the health file last changed on disk, for the health check. */
export function fileAge(file: string | undefined, now: number): number | null {
  if (!file) return null;
  try { return Math.max(0, Math.round((now - statSync(file).mtimeMs) / 1000)); } catch { return null; }
}
