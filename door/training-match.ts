/**
 * training-match.ts: planned against done, and the lift numbers. Pure: no files, no clock.
 *
 * Ported from maxharar.com `lib/health/training/match.ts` and `lifts.ts` (origin/main, 2026-12-06), so the hub
 * answers "did he do it" the way the site did. The rule, in order:
 * 1. A session he linked by hand takes exactly the workouts he chose (an empty link means none).
 * 2. On each day, sessions take the same-sport workouts of that day: a brick takes one ride and one run, a lift
 *    takes a strength workout. Sessions go in start-time order; each takes the unused workout closest to it, by
 *    start time when both have one, else by how close the duration is to the plan.
 * 3. Added for race day: a Garmin multisport activity satisfies every swim, bike, run and brick session of its
 *    day that took nothing else. Garmin records a triathlon as one multisport activity; when its legs also
 *    arrive as their own activities, they match as usual and the multisport one is not counted again.
 * 4. A session is DONE when it has a workout, when he marked it done, or when a lift has a set ticked off.
 *    SKIPPED when he said so. MISSED when its day is over with none of those. Otherwise PLANNED. Workouts no
 *    session took are UNPLANNED.
 *
 * A workout is a Garmin activity or a swim, ride or run he logged by hand. A hand entry that Garmin also
 * recorded is marked duplicate and takes no part (both stay in the log).
 */
import type { Activity, HealthDay, PlanSport } from "./training";

export type WorkoutSport = "swim" | "bike" | "run" | "lift" | "multi" | "other";
export interface Workout {
  /** `g:<start>:<type>` for Garmin (the hub's own key: Garmin's id never leaves the Mac), `h:<entry id>` by hand. */
  id: string;
  day: string;
  start: string | null;
  sport: WorkoutSport;
  kind: string;
  name: string;
  minutes: number | null;
  miles: number | null;
  yards: number | null;
  avg_hr: number | null;
  load: number | null;
  by: "garmin" | "hand";
  /** On a hand entry Garmin also recorded (same day and sport, within 15 minutes of the same duration): Garmin's workout id. It then takes no part. */
  duplicate_of?: string;
}
export type SessionState = "done" | "planned" | "missed" | "skipped";
export type DoneBy = "garmin" | "hand" | "log" | "mark" | null;
/** `partial` when only part of it was carried out, e.g. the ride of a brick but not the run. */
export interface Matched { state: SessionState; by: DoneBy; workouts: Workout[]; partial: boolean }
/** What the matcher needs of a session. */
export interface MatchSession { source: string; day: string; start: string | null; sport: PlanSport; plan: { minutes: number | null }; mark: "planned" | "done" | "skipped"; link: string[] | null; sets: Array<{ done: boolean }> }

/** Garmin activity type key to a workout sport. Unknown keys are `other`, never dropped. */
export function sportOf(type: string): WorkoutSport {
  const k = type.toLowerCase();
  if (k.includes("multi") || k.includes("triathlon") || k.includes("duathlon")) return "multi";
  if (k.includes("swim")) return "swim";
  if (k.includes("run")) return "run";
  if (k.includes("cycl") || k.includes("bik") || k.includes("ride")) return "bike";
  if (k.includes("strength") || k.includes("weight")) return "lift";
  return "other";
}

const M_PER_MILE = 1609.344, M_PER_YARD = 0.9144;
const r = (v: number, places: number) => Math.round(v * 10 ** places) / 10 ** places;
const clockOf = (start: string): string | null => /[T ](\d{2}:\d{2})/.exec(start)?.[1] ?? null;

/** One compacted Garmin activity as a workout. Distance and time as the site reads them: moving time for runs and rides. */
export function garminWorkout(day: string, a: Activity, id: string): Workout {
  const sport = sportOf(a.type);
  const seconds = sport === "run" || sport === "bike" ? a.moving_s || a.dur_s : a.dur_s;
  return {
    id, day, start: clockOf(a.start), sport, kind: a.type, name: a.name,
    minutes: seconds > 0 ? r(seconds / 60, 1) : null,
    miles: a.dist_m > 0 && sport !== "swim" && sport !== "lift" ? r(a.dist_m / M_PER_MILE, 2) : null,
    yards: a.dist_m > 0 && sport === "swim" ? Math.round(a.dist_m / M_PER_YARD) : null,
    avg_hr: a.avg_hr ?? null, load: a.load ?? null, by: "garmin",
  };
}

/** A swim, ride or run he logged by hand, in the shape the matcher reads. */
export interface HandActivity { id: number; date: string; sport: "swim" | "bike" | "run"; minutes: number; miles?: number; yards?: number; start?: string; note?: string }
export function handWorkout(e: HandActivity): Workout {
  return { id: `h:${e.id}`, day: e.date, start: e.start ?? null, sport: e.sport, kind: "by hand", name: e.note ?? "", minutes: e.minutes,
    miles: e.sport === "swim" ? null : e.miles ?? null, yards: e.sport === "swim" ? e.yards ?? null : null, avg_hr: null, load: null, by: "hand" };
}

/** Minutes within which a Garmin workout of the same day and sport is taken to be the session he also logged by hand. */
export const DUPLICATE_WITHIN_MIN = 15;

/**
 * Every workout of the days given: Garmin's, then his hand entries, each hand entry marked duplicate when Garmin
 * recorded the same thing (same day, same sport, durations within 15 minutes). A Garmin workout's id is its day,
 * start and type (`g:2026-12-08 06:20:lap_swimming`), with `#2` on a second one alike: unique across every
 * day given, and the same on every read, so a hand link keeps pointing at it.
 */
export function workoutsOf(days: HealthDay[], hand: HandActivity[]): Workout[] {
  const out: Workout[] = [], seen = new Map<string, number>();
  for (const d of days) {
    for (const a of d.activities) {
      const clock = clockOf(a.start);
      const base = `g:${d.day}${clock ? ` ${clock}` : ""}:${a.type}`.slice(0, 76);
      const n = (seen.get(base) ?? 0) + 1;
      seen.set(base, n);
      out.push(garminWorkout(d.day, a, n === 1 ? base : `${base}#${n}`));
    }
  }
  for (const e of hand) {
    const w = handWorkout(e);
    const twin = out.find((g) => g.by === "garmin" && g.day === w.day && g.sport === w.sport && g.minutes !== null && w.minutes !== null && Math.abs(g.minutes - w.minutes) <= DUPLICATE_WITHIN_MIN);
    out.push(twin ? { ...w, duplicate_of: twin.id } : w);
  }
  return out.sort((a, b) => a.day.localeCompare(b.day) || (a.start ?? "99:99").localeCompare(b.start ?? "99:99") || a.id.localeCompare(b.id));
}

const NEEDS: Record<PlanSport, WorkoutSport[]> = { swim: ["swim"], bike: ["bike"], run: ["run"], brick: ["bike", "run"], lift: ["lift"], other: ["other"] };
const LEGS = new Set<PlanSport>(["swim", "bike", "run", "brick"]);
const minutesOf = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

function cost(s: MatchSession, w: Workout): number {
  if (s.start && w.start) return Math.abs(minutesOf(s.start) - minutesOf(w.start));
  const planned = s.plan.minutes;
  if (planned && w.minutes) return 2_000 + Math.abs(planned - w.minutes);
  return 4_000;
}
const order = (a: MatchSession, b: MatchSession) => (a.start ?? "99:99").localeCompare(b.start ?? "99:99") || a.source.localeCompare(b.source);

/** The legs a multisport activity also arrived as: same day, swim, bike or run, starting inside its span. */
export function legsOf(m: Workout, workouts: Workout[]): Workout[] {
  if (m.sport !== "multi" || !m.start) return [];
  const from = minutesOf(m.start), to = from + (m.minutes ?? 0);
  return workouts.filter((w) => w !== m && w.day === m.day && !w.duplicate_of && (w.sport === "swim" || w.sport === "bike" || w.sport === "run") && w.start !== null && minutesOf(w.start) >= from && minutesOf(w.start) <= to);
}

export function matchSessions(sessions: MatchSession[], all: Workout[], today: string): { bySession: Map<string, Matched>; unplanned: Workout[] } {
  const workouts = all.filter((w) => !w.duplicate_of);
  const byId = new Map(workouts.map((w) => [w.id, w] as const));
  const used = new Set<string>();
  const got = new Map<string, Workout[]>();

  for (const s of sessions) {
    if (s.link === null) continue;
    const mine = s.link.map((id) => byId.get(id)).filter((w): w is Workout => w !== undefined && !used.has(w.id));
    mine.forEach((w) => used.add(w.id));
    got.set(s.source, mine);
  }

  const byDay = new Map<string, MatchSession[]>();
  for (const s of sessions) {
    if (s.link !== null || s.mark === "skipped") continue;
    byDay.set(s.day, [...(byDay.get(s.day) ?? []), s]);
  }
  for (const [day, list] of byDay) {
    const pool = workouts.filter((w) => w.day === day && !used.has(w.id));
    for (const s of [...list].sort(order)) {
      const mine: Workout[] = [];
      for (const sport of NEEDS[s.sport]) {
        const pick = pool.filter((w) => w.sport === sport && !used.has(w.id)).sort((a, b) => cost(s, a) - cost(s, b) || (a.start ?? "").localeCompare(b.start ?? ""))[0];
        if (pick) { used.add(pick.id); mine.push(pick); }
      }
      got.set(s.source, mine);
    }
    // Race day: one multisport activity carries every leg that found nothing of its own.
    for (const m of pool.filter((w) => w.sport === "multi" && !used.has(w.id))) {
      const legs = list.filter((s) => LEGS.has(s.sport));
      if (legs.length === 0) continue;
      used.add(m.id);
      for (const s of legs) if ((got.get(s.source) ?? []).length === 0) got.set(s.source, [m]);
    }
  }

  const bySession = new Map<string, Matched>();
  for (const s of sessions) {
    const mine = got.get(s.source) ?? [];
    const logged = s.sets.some((x) => x.done);
    let m: Matched;
    if (s.mark === "skipped") m = { state: "skipped", by: null, workouts: [], partial: false };
    else if (mine.length > 0) {
      const whole = mine.some((w) => w.sport === "multi") || mine.length >= NEEDS[s.sport].length;
      m = { state: "done", by: mine.every((w) => w.by === "hand") ? "hand" : "garmin", workouts: mine, partial: !whole };
    } else if (s.mark === "done") m = { state: "done", by: "mark", workouts: [], partial: false };
    else if (logged) m = { state: "done", by: "log", workouts: [], partial: false };
    else m = { state: s.day < today ? "missed" : "planned", by: null, workouts: [], partial: false };
    bySession.set(s.source, m);
  }
  return { bySession, unplanned: workouts.filter((w) => !used.has(w.id)) };
}

// ── Lift numbers (the site's lifts.ts) ───────────────────────────────────────
export interface SetLike { lb: number | null; reps: number | null; secs: number | null; done: boolean }

/** Estimated one-rep max by Epley: lb x (1 + reps / 30), the load itself for a single. None past 12 reps or without a load. */
export function e1rm(lb: number | null, reps: number | null): number | null {
  if (lb === null || reps === null || lb <= 0 || reps <= 0 || reps > 12) return null;
  if (reps === 1) return lb;
  return Math.round(lb * (1 + reps / 30) * 10) / 10;
}

/** Heaviest set ticked done; more reps (or seconds) wins a tie. A set not ticked is a target, not a lift. */
export function topSet<T extends SetLike>(sets: T[]): T | null {
  let best: T | null = null;
  for (const s of sets) {
    if (!s.done) continue;
    if (!best) { best = s; continue; }
    const a = s.lb ?? -1, b = best.lb ?? -1;
    if (a > b || (a === b && (s.reps ?? s.secs ?? 0) > (best.reps ?? best.secs ?? 0))) best = s;
  }
  return best;
}

export interface LiftHistoryEntry<T extends SetLike> { day: string; source: string; title: string; sets: T[]; top: T; e1rm: number | null; volume: number }
/** Every session that performed the exercise (matched by name, case and spacing ignored), oldest first. */
export function exerciseHistory<T extends SetLike & { exercise: string }>(sessions: Array<{ source: string; day: string; title: string; sets: T[] }>, exercise: string): Array<LiftHistoryEntry<T>> {
  const key = exercise.trim().replace(/\s+/g, " ").toLowerCase();
  const out: Array<LiftHistoryEntry<T>> = [];
  for (const s of sessions) {
    const mine = s.sets.filter((x) => x.exercise.trim().replace(/\s+/g, " ").toLowerCase() === key);
    const done = mine.filter((x) => x.done);
    const top = topSet(mine);
    if (!top) continue;
    const best = Math.max(...done.map((x) => e1rm(x.lb, x.reps) ?? -1));
    out.push({ day: s.day, source: s.source, title: s.title, sets: done, top, e1rm: best > 0 ? best : null, volume: done.reduce((n, x) => n + (x.lb ?? 0) * (x.reps ?? 0), 0) });
  }
  return out.sort((a, b) => a.day.localeCompare(b.day) || a.source.localeCompare(b.source));
}

/** The last time the exercise was done before or on this session's day, not counting this session. */
export function lastPerformance<T extends SetLike & { exercise: string }>(sessions: Array<{ source: string; day: string; title: string; sets: T[] }>, exercise: string, session: { source: string; day: string }): LiftHistoryEntry<T> | null {
  return exerciseHistory(sessions.filter((s) => s.source !== session.source && s.day <= session.day), exercise).at(-1) ?? null;
}

/**
 * A lifting template's targets for a session: each exercise's sets at the reps or seconds the template asks,
 * at the load of the last top set, none ticked. The hub has no exercise catalog: the template names the exercises.
 */
export function prefill<T extends SetLike & { exercise: string }>(template: { items: Array<{ name: string; sets: number; reps: number | null; secs: number | null }> }, sessions: Array<{ source: string; day: string; title: string; sets: T[] }>, session: { source: string; day: string }): Array<{ exercise: string; sets: Array<{ reps: number | null; secs: number | null; lb: number | null; done: false }> }> {
  return template.items.map((i) => {
    const lb = lastPerformance(sessions, i.name, session)?.top.lb ?? null;
    return { exercise: i.name, sets: Array.from({ length: i.sets }, () => ({ reps: i.reps, secs: i.secs, lb, done: false as const })) };
  });
}
