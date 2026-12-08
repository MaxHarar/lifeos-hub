/**
 * training-sessions.ts: the plan's sessions as he lives them. Pure: no files, no clock.
 *
 * The plan file is the Mac's and the hub never writes it (D3). What he does with a session on the hub is an
 * event in his own log, keyed by the session's `source`: mark it done, skipped or planned again, note it, link
 * it to the workouts that were it, move it, log a set, or add a session the plan does not have. Folding the
 * plan with those events, in order, gives the sessions as they stand.
 *
 * Two devices cannot silently overwrite each other (the site's rule, docs/health-hud/TRAINING.md § Two
 * devices): every session carries a `rev`, every command names the rev it was made against, and a stale rev
 * is refused with the session as it now stands. The rev is counted from the log alone: one for the plan's
 * copy, one per event on the session, one per removal of one. It only ever goes up.
 *
 * NOTE: this module uses training.ts values only inside functions; training.ts imports it back (a cycle that
 * is safe only while neither reads the other at load time).
 */
import { exerciseKey, isDay, PLAN_LIMITS, PLAN_SPORTS, type PlanAmounts, type PlanSession, type PlanSport } from "./training";

export const MARKS = ["planned", "done", "skipped"] as const;
export type Mark = (typeof MARKS)[number];
/** The site's limits for what is logged inside a session (lib/health/training/model.ts). */
export const SESSION_LIMITS = { note: 2_000, link: 4, linkId: 80, exercises: 30, setsPerExercise: 30, lb: 2_000, reps: 1_000, secs: 36_000, key: 40 } as const;

export interface LiftSet { id: number; exercise: string; lb: number | null; reps: number | null; secs: number | null; done: boolean }
export interface Session extends PlanSession {
  rev: number;
  mark: Mark;
  /**
   * The log id of the live event that set `mark`, or null while the plan's own "planned" stands. Undo removes
   * this event (POST /training/remove at the session's rev), so a mark taken back leaves only the mark and its
   * removal in his log, never a second mark on top.
   */
  mark_id: number | null;
  note: string;
  /** Workout ids he chose by hand; null lets the matcher decide, [] means none. */
  link: string[] | null;
  sets: LiftSet[];
  /** Made on the hub, not in any plan file. */
  hub: boolean;
  /** The id the device gave a session it made, so a retried add lands once. (Not `key`: that is the plan's key-session flag.) */
  client_key: string | null;
  /** The plan's own day and start, when he moved the session. */
  planned_at: { day: string; start: string | null } | null;
  /** When it last changed on the hub. */
  updated: string | null;
}
export type NewHubSession = Pick<PlanSession, "day" | "start" | "sport" | "title" | "plan" | "detail" | "template">;
export type Command =
  | { op: "mark"; mark: Mark }
  | { op: "note"; text: string }
  | { op: "link"; link: string[] | null }
  | { op: "move"; day: string; start: string | null }
  /** `set` null logs a new set; a number changes that set. */
  | { op: "set"; set: number | null; exercise: string; lb: number | null; reps: number | null; secs: number | null; done: boolean }
  | { op: "add"; key: string | null; session: NewHubSession };
export interface SessionEvent { id: number; ts: string; device: string; source: string; cmd: Command }
export interface StoredEvent extends SessionEvent { removed: boolean }
export type Checked = { ok: true; source: string | null; rev: number | null; cmd: Command };

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const absent = (v: unknown) => v === undefined || v === null;
const CLOCK_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const KEY_RE = /^[A-Za-z0-9_-]{1,40}$/;
const bad = (why: string) => ({ ok: false as const, why });
const num = (v: unknown, lo: number, hi: number, whole = false): number | null | undefined =>
  absent(v) ? null : typeof v === "number" && Number.isFinite(v) && v >= lo && v <= hi && (!whole || Number.isInteger(v)) ? v : undefined;
const clock = (v: unknown): string | null | undefined => (absent(v) ? null : typeof v === "string" && CLOCK_RE.test(v) ? v : undefined);

/** One command from a device, checked. Returns the reason it cannot be done, as words for him. */
export function checkCommand(raw: unknown): Checked | { ok: false; why: string } {
  if (!isObj(raw)) return bad("Send one command.");
  if (raw.op === "add") {
    if (!isDay(raw.day)) return bad("Give the session a calendar day.");
    const start = clock(raw.start);
    if (start === undefined) return bad("Start must be HH:MM, 00:00 to 23:59.");
    if (!(PLAN_SPORTS as readonly unknown[]).includes(raw.sport)) return bad("The sport must be swim, bike, run, brick, lift or other.");
    const title = typeof raw.title === "string" ? raw.title.trim() : "";
    if (!title || title.length > PLAN_LIMITS.title) return bad("Give it a title of 1 to 80 characters.");
    const p = isObj(raw.plan) ? raw.plan : {};
    const plan: PlanAmounts = { miles: num(p.miles, 0, PLAN_LIMITS.miles) as number | null, yards: num(p.yards, 0, PLAN_LIMITS.yards) as number | null, minutes: num(p.minutes, 0, PLAN_LIMITS.minutes) as number | null };
    if (plan.miles === undefined || plan.yards === undefined || plan.minutes === undefined) return bad("Miles go to 200, yards to 20,000 and minutes to 1,440.");
    const detail = absent(raw.detail) ? "" : typeof raw.detail === "string" && raw.detail.length <= PLAN_LIMITS.detail ? raw.detail : null;
    if (detail === null) return bad("The detail is at most 2,000 characters.");
    const template = absent(raw.template) ? null : typeof raw.template === "string" && raw.template.trim().length <= PLAN_LIMITS.name ? raw.template.trim() || null : undefined;
    if (template === undefined) return bad("A template name is at most 60 characters.");
    const key = absent(raw.key) ? null : typeof raw.key === "string" && KEY_RE.test(raw.key) ? raw.key : undefined;
    if (key === undefined) return bad("The key is 1 to 40 letters, digits, dashes or underscores.");
    return { ok: true, source: null, rev: null, cmd: { op: "add", key, session: { day: raw.day, start, sport: raw.sport as PlanSport, title, plan, detail, template } } };
  }
  const source = typeof raw.source === "string" && raw.source.length >= 1 && raw.source.length <= PLAN_LIMITS.source ? raw.source : null;
  if (source === null) return bad("Name the session by its source.");
  const rev = typeof raw.rev === "number" && Number.isInteger(raw.rev) && raw.rev >= 1 ? raw.rev : null;
  if (rev === null) return bad("Name the rev the change was made against.");
  const ok = (cmd: Command): Checked => ({ ok: true, source, rev, cmd });
  switch (raw.op) {
    case "mark":
      return (MARKS as readonly unknown[]).includes(raw.mark) ? ok({ op: "mark", mark: raw.mark as Mark }) : bad("Mark it planned, done or skipped.");
    case "note": {
      const text = typeof raw.text === "string" ? raw.text.trim() : absent(raw.text) ? "" : null;
      return text === null || text.length > SESSION_LIMITS.note ? bad("A note is at most 2,000 characters.") : ok({ op: "note", text });
    }
    case "link": {
      if (raw.link === null) return ok({ op: "link", link: null });
      const ids = Array.isArray(raw.link) ? raw.link : null;
      if (!ids || ids.length > SESSION_LIMITS.link || !ids.every((x) => typeof x === "string" && /^[\x20-\x7e]{1,80}$/.test(x)) || new Set(ids).size !== ids.length)
        return bad("Link at most 4 different workouts by id, an empty list for none, or null to let the hub match it.");
      return ok({ op: "link", link: ids as string[] });
    }
    case "move": {
      if (!isDay(raw.day)) return bad("Move it to a calendar day.");
      const start = clock(raw.start);
      return start === undefined ? bad("Start must be HH:MM, 00:00 to 23:59.") : ok({ op: "move", day: raw.day, start });
    }
    case "set": {
      const set = absent(raw.set) ? null : typeof raw.set === "number" && Number.isInteger(raw.set) && raw.set >= 1 ? raw.set : undefined;
      if (set === undefined) return bad("Name the set to change by its id, or none to log a new one.");
      const exercise = typeof raw.exercise === "string" ? raw.exercise.trim().replace(/\s+/g, " ") : "";
      if (!exercise || exercise.length > PLAN_LIMITS.name) return bad("Name the exercise, 1 to 60 characters.");
      const lb = num(raw.lb, 0, SESSION_LIMITS.lb), reps = num(raw.reps, 0, SESSION_LIMITS.reps, true), secs = num(raw.secs, 0, SESSION_LIMITS.secs, true);
      if (lb === undefined) return bad("The load is 0 to 2,000 lb, or none for bodyweight.");
      if (reps === undefined) return bad("The reps are a whole number from 0 to 1,000.");
      if (secs === undefined) return bad("The seconds are a whole number from 0 to 36,000.");
      if (reps === null && secs === null) return bad("A set needs reps or seconds.");
      if (!absent(raw.done) && typeof raw.done !== "boolean") return bad("Done is true or false.");
      return ok({ op: "set", set, exercise, lb, reps, secs, done: raw.done === true });
    }
    default:
      return bad("Send mark, note, link, move, set or add.");
  }
}

/** The plan's sessions with every live event applied, in log order. Events on a session the plan no longer has are kept in the log and ignored. */
export function foldSessions(plan: PlanSession[], events: StoredEvent[]): Map<string, Session> {
  const out = new Map<string, Session>();
  for (const p of plan) out.set(p.source, { ...p, rev: 1, mark: "planned", mark_id: null, note: "", link: null, sets: [], hub: false, client_key: null, planned_at: null, updated: null });
  const touched = new Map<string, number>();
  for (const e of [...events].sort((a, b) => a.id - b.id)) {
    touched.set(e.source, (touched.get(e.source) ?? 0) + (e.removed ? 2 : 1));
    if (e.removed) continue;
    const c = e.cmd;
    if (c.op === "add") {
      if (!out.has(e.source)) out.set(e.source, { ...c.session, source: e.source, week: null, block: null, key: false, client_key: c.key, intensity: null, parts: null, file: "", rev: 0, mark: "planned", mark_id: null, note: "", link: null, sets: [], hub: true, planned_at: null, updated: e.ts });
      continue;
    }
    const s = out.get(e.source);
    if (!s) continue;
    if (c.op === "mark") { s.mark = c.mark; s.mark_id = e.id; }
    else if (c.op === "note") s.note = c.text;
    else if (c.op === "link") s.link = c.link;
    else if (c.op === "move") {
      if (!s.hub && !s.planned_at) s.planned_at = { day: s.day, start: s.start };
      s.day = c.day; s.start = c.start;
      if (s.planned_at && s.planned_at.day === s.day && s.planned_at.start === s.start) s.planned_at = null;
    } else if (c.op === "set") {
      const row = { exercise: c.exercise, lb: c.lb, reps: c.reps, secs: c.secs, done: c.done };
      if (c.set === null) s.sets = [...s.sets, { id: e.id, ...row }];
      else s.sets = s.sets.map((x) => (x.id === c.set ? { id: x.id, ...row } : x));
    }
    s.updated = e.ts;
  }
  for (const [src, n] of touched) { const s = out.get(src); if (s) s.rev = (s.hub ? 0 : 1) + n; }
  return out;
}

export type Decision =
  | { ok: true; write: { source: string | null; cmd: Command } | null; session: Session | null; day: string }
  | { ok: false; code: "conflict"; why: string; session: Session }
  | { ok: false; code: "not_found" | "invalid"; why: string };

/** Whether a checked command may be written against the sessions as they stand, and the day whose view answers it. */
export function decide(sessions: Map<string, Session>, c: Checked): Decision {
  const cmd = c.cmd;
  if (cmd.op === "add") {
    const held = cmd.key ? [...sessions.values()].find((s) => s.hub && s.client_key === cmd.key) : undefined;
    if (held) {
      // A retried add that already landed is answered with what landed; a different session under the same key is refused.
      const same = held.day === cmd.session.day && held.sport === cmd.session.sport && held.title === cmd.session.title;
      return same ? { ok: true, write: null, session: held, day: held.day } : { ok: false, code: "invalid", why: "That key is already used by another session." };
    }
    if (sessions.size >= PLAN_LIMITS.sessions) return { ok: false, code: "invalid", why: "The training log is full." };
    return { ok: true, write: { source: null, cmd }, session: null, day: cmd.session.day };
  }
  const s = c.source === null ? undefined : sessions.get(c.source);
  if (!s) return { ok: false, code: "not_found", why: "That session is not in the plan or the log." };
  if (s.rev !== c.rev) return { ok: false, code: "conflict", why: "Changed on another device. Here is the session as it now stands.", session: s };
  if (cmd.op === "set") {
    if (cmd.set !== null && !s.sets.some((x) => x.id === cmd.set)) return { ok: false, code: "invalid", why: "That set is not in this session." };
    if (cmd.set === null) {
      const key = exerciseKey(cmd.exercise), names = new Set(s.sets.map((x) => exerciseKey(x.exercise)));
      if (!names.has(key) && names.size >= SESSION_LIMITS.exercises) return { ok: false, code: "invalid", why: "A session holds at most 30 exercises." };
      if (s.sets.filter((x) => exerciseKey(x.exercise) === key).length >= SESSION_LIMITS.setsPerExercise) return { ok: false, code: "invalid", why: "An exercise holds at most 30 sets." };
    }
  }
  return { ok: true, write: { source: s.source, cmd }, session: s, day: cmd.op === "move" ? cmd.day : s.day };
}
