/**
 * training.ts (app): the Training task's rules, without a browser.
 *
 * The door's `GET /training` view, checked field by field before app.ts trusts it, and every word and number
 * the Training task shows: the call, a session's state and its buttons, last night, what Garmin recorded, how
 * old the data is, the week planned against done, the board line in the feed, and the hand log's checks.
 * No browser API here, so test/client.test.ts runs it directly. Every string from the door stays a string:
 * app.ts puts it on screen with textContent only (ISC-123).
 */

export type Call = "go" | "ease" | "rest" | "nodata";
export type Mark = "planned" | "done" | "skipped";
export type SessionState = "done" | "planned" | "missed" | "skipped";

export interface TSession {
  source: string; rev: number; day: string; start: string | null; sport: string; title: string; detail: string; key: boolean;
  mark: Mark; state: SessionState; by: string | null; partial: boolean; note: string;
  /** The log id of the event that set the mark; Undo removes it. Null while the plan's own "planned" stands. */
  mark_id: number | null;
}
export interface TActivity { type: string; name: string; start: string; dist_m: number; dur_s: number; moving_s: number; avg_hr: number | null }
export type TEntry = { id: number; date: string; duplicate: boolean } & (
  | { kind: "weight"; lb: number }
  | { kind: "lift"; exercise: string; lb: number; reps: number; sets: number }
  | { kind: "note"; text: string }
  | { kind: "activity"; sport: "swim" | "bike" | "run"; minutes: number; miles: number | null; yards: number | null });
export interface THours { swim: number; bike: number; run: number; lift: number; total: number }
export interface TTotals { swim_yd: number; bike_min: number; run_mi: number; lifts: number; hours: THours }
export interface TNight { sleep_h: number | null; sleep_score: number | null; hrv: number | null; hrv_status: string | null; hrv_low: number | null; hrv_high: number | null; rhr: number | null; bb_max: number | null }
export interface TrainingVM {
  date: string;
  race: { name: string; day: string; days_to_go: number } | null;
  call: { call: Call; why: string; rule: string; from: string };
  sessions: TSession[];
  last_night: TNight | null;
  done: TActivity[];
  logged: TEntry[];
  week: { number: number | null; block: string | null; recovery: boolean; sessions: number; planned: TTotals; actual: TTotals };
  /** Seconds since the Mac last pushed. */
  health_age_s: number | null;
  /** Seconds since the Mac last fetched from Garmin: how old the readings are. Null when the hub does not know. */
  garmin_age_s: number | null;
  has_plan: boolean;
}

// ── Reading the door's answer ───────────────────────────────────────────────
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === "string";
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v);
const str = (v: unknown, fallback = ""): string => (isStr(v) ? v : fallback);
const num = (v: unknown): number | null => (isNum(v) ? v : null);
const CALLS: readonly string[] = ["go", "ease", "rest", "nodata"];
const MARKS: readonly string[] = ["planned", "done", "skipped"];
const STATES: readonly string[] = ["done", "planned", "missed", "skipped"];

function asTotals(v: unknown): TTotals {
  const t = isObj(v) ? v : {}, h = isObj(t.hours) ? t.hours : {};
  const n = (x: unknown) => num(x) ?? 0;
  return { swim_yd: n(t.swim_yd), bike_min: n(t.bike_min), run_mi: n(t.run_mi), lifts: n(t.lifts), hours: { swim: n(h.swim), bike: n(h.bike), run: n(h.run), lift: n(h.lift), total: n(h.total) } };
}
function asSession(v: unknown): TSession | null {
  if (!isObj(v) || !isStr(v.source) || !isInt(v.rev) || !isStr(v.day) || !isStr(v.title)) return null;
  return {
    source: v.source, rev: v.rev, day: v.day, start: isStr(v.start) ? v.start : null, sport: str(v.sport, "other"), title: v.title, detail: str(v.detail), key: v.key === true,
    mark: MARKS.includes(str(v.mark)) ? (v.mark as Mark) : "planned", state: STATES.includes(str(v.state)) ? (v.state as SessionState) : "planned",
    by: isStr(v.by) ? v.by : null, partial: v.partial === true, note: str(v.note),
    mark_id: isInt(v.mark_id) && v.mark_id >= 1 ? v.mark_id : null,
  };
}
function asActivity(v: unknown): TActivity | null {
  if (!isObj(v) || !isStr(v.type)) return null;
  return { type: v.type, name: str(v.name), start: str(v.start), dist_m: num(v.dist_m) ?? 0, dur_s: num(v.dur_s) ?? 0, moving_s: num(v.moving_s) ?? 0, avg_hr: num(v.avg_hr) };
}
function asEntry(v: unknown): TEntry | null {
  if (!isObj(v) || !isInt(v.id) || !isStr(v.date)) return null;
  const base = { id: v.id, date: v.date, duplicate: isStr(v.duplicate_of) };
  if (v.kind === "weight" && isNum(v.lb)) return { ...base, kind: "weight", lb: v.lb };
  if (v.kind === "lift" && isStr(v.exercise) && isNum(v.lb) && isInt(v.reps) && isInt(v.sets)) return { ...base, kind: "lift", exercise: v.exercise, lb: v.lb, reps: v.reps, sets: v.sets };
  if (v.kind === "note" && isStr(v.text)) return { ...base, kind: "note", text: v.text };
  if (v.kind === "activity" && (v.sport === "swim" || v.sport === "bike" || v.sport === "run") && isNum(v.minutes)) return { ...base, kind: "activity", sport: v.sport, minutes: v.minutes, miles: num(v.miles), yards: num(v.yards) };
  return null;
}
const list = <T>(v: unknown, f: (x: unknown) => T | null): T[] => (Array.isArray(v) ? v.map(f).filter((x): x is T => x !== null) : []);

/** The door's day view, checked. Throws when it is not one: the app then keeps what it last showed. */
export function asTraining(v: unknown): TrainingVM {
  if (!isObj(v) || !isStr(v.date) || !Array.isArray(v.sessions)) throw new Error("The hub's training answer is not a day.");
  const c = isObj(v.call) ? v.call : {};
  const r = isObj(v.race) && isStr(v.race.name) && isStr(v.race.day) && isInt(v.race.days_to_go) ? { name: v.race.name, day: v.race.day, days_to_go: v.race.days_to_go } : null;
  const n = isObj(v.last_night) ? v.last_night : null;
  const w = isObj(v.week) ? v.week : {};
  return {
    date: v.date,
    race: r,
    call: { call: CALLS.includes(str(c.call)) ? (c.call as Call) : "nodata", why: str(c.why), rule: str(c.rule), from: str(c.from) },
    sessions: list(v.sessions, asSession),
    last_night: n ? { sleep_h: num(n.sleep_h), sleep_score: num(n.sleep_score), hrv: num(n.hrv), hrv_status: isStr(n.hrv_status) ? n.hrv_status : null, hrv_low: num(n.hrv_low), hrv_high: num(n.hrv_high), rhr: num(n.rhr), bb_max: num(n.bb_max) } : null,
    done: list(v.done, asActivity),
    logged: list(v.logged, asEntry),
    week: { number: isInt(w.number) ? w.number : null, block: isStr(w.block) ? w.block : null, recovery: w.recovery === true, sessions: Array.isArray(w.sessions) ? w.sessions.length : 0, planned: asTotals(w.planned), actual: asTotals(w.actual) },
    health_age_s: isNum(v.health_age_s) ? v.health_age_s : null,
    garmin_age_s: isNum(v.garmin_age_s) ? v.garmin_age_s : null,
    has_plan: v.has_plan === true,
  };
}

// ── Words and numbers ───────────────────────────────────────────────────────
/** Whole numbers with thousands separators; other numbers to one decimal. */
export const fmt = (n: number): string => n.toLocaleString("en-US", { maximumFractionDigits: 1 });

/** A calendar day as he reads it: "Tue, Dec 8". The day is the door's, so no time zone moves it. */
export function dayText(day: string): string {
  const d = new Date(`${day}T12:00:00Z`);
  return Number.isNaN(d.getTime()) ? day : d.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" });
}

/** The door's four calls, word for word (door/training.ts briefText). */
export function callHead(call: Call): string {
  return call === "go" ? "Go as planned." : call === "ease" ? "Ease off today." : call === "rest" ? "Rest this morning." : "No reading yet.";
}

/**
 * The Today section's words for the call: the head, then the why and the rule as plain sentences. With no reading
 * there is neither: no rule was weighed, and the Garmin section below says there is no reading.
 */
export function callLines(c: TrainingVM["call"]): { head: string; why: string | null; rule: string | null } {
  const weighed = c.call !== "nodata";
  return { head: callHead(c.call), why: weighed && c.why ? c.why : null, rule: weighed && c.rule ? `Rule: ${c.rule}.` : null };
}

/** What a session's state says, after its title. Nothing for one still planned. */
export function stateWords(s: Pick<TSession, "state" | "by" | "partial">): string {
  if (s.state === "done") {
    const how = s.by === "garmin" ? "Garmin" : s.by === "hand" ? "logged" : s.by === "log" ? "sets logged" : "";
    return `${s.partial ? "Part done" : "Done"}${how ? ` · ${how}` : ""}`;
  }
  return s.state === "skipped" ? "Skipped" : s.state === "missed" ? "Missed" : "";
}

export type SessionAct = { label: "Done"; mark: "done" } | { label: "Skip"; mark: "skipped" } | { label: "Undo"; remove: number };
/**
 * The buttons a session row carries. Done and Skip each set a mark. Undo takes back the mark that is there by
 * removing the event that set it (R7: a misclick leaves the mark and its removal in the log, nothing else), never by
 * setting a second mark on top. A session Garmin already did needs none. A marked session whose answer names no
 * mark event gets no Undo: the door that serves this app always names it, so that answer is not a whole one.
 */
export function sessionActs(s: Pick<TSession, "mark" | "state" | "mark_id">): SessionAct[] {
  if (s.mark !== "planned") return s.mark_id !== null ? [{ label: "Undo", remove: s.mark_id }] : [];
  if (s.state === "done") return [];
  return [{ label: "Done", mark: "done" }, { label: "Skip", mark: "skipped" }];
}
/** Undo's request to POST /training/remove: the mark event, at the session's rev so a change from another device is refused. */
export function undoBody(s: Pick<TSession, "rev">, id: number, date: string, device: string): { id: number; rev: number; date: string; device: string } {
  return { id, rev: s.rev, date, device };
}

/** A session's line: its start (or "Any time") and its title, with the plan's key flag. */
export function sessionLine(s: Pick<TSession, "start" | "title" | "key">): { time: string; title: string } {
  return { time: s.start ?? "Any time", title: `${s.title}${s.key ? " (key)" : ""}` };
}

/** Last night as label and value rows, units always shown. Null when there is no reading at all. */
export function nightRows(n: TNight | null): Array<[string, string]> | null {
  if (!n) return null;
  const rows: Array<[string, string]> = [];
  if (n.sleep_h !== null) rows.push(["Sleep", `${fmt(n.sleep_h)} h${n.sleep_score !== null ? ` · score ${fmt(n.sleep_score)}` : ""}`]);
  if (n.hrv !== null) rows.push(["HRV", `${fmt(n.hrv)} ms${n.hrv_low !== null && n.hrv_high !== null ? ` · balanced ${fmt(n.hrv_low)} to ${fmt(n.hrv_high)}` : n.hrv_status ? ` · ${n.hrv_status.toLowerCase()}` : ""}`]);
  else if (n.hrv_status) rows.push(["HRV", n.hrv_status.toLowerCase()]);
  if (n.rhr !== null) rows.push(["Resting HR", `${fmt(n.rhr)} bpm`]);
  if (n.bb_max !== null) rows.push(["Body Battery", `${fmt(n.bb_max)} at most`]);
  return rows.length ? rows : null;
}

const SPORT_NAMES: Record<string, string> = { swim: "Swim", bike: "Ride", run: "Run", lift: "Lift", other: "Workout" };
/** Garmin's activity type to a sport word. */
export function sportOfType(type: string): "swim" | "bike" | "run" | "lift" | "other" {
  const t = type.toLowerCase();
  if (t.includes("swim")) return "swim";
  if (t.includes("cycl") || t.includes("bik") || t.includes("ride")) return "bike";
  if (t.includes("run")) return "run";
  if (t.includes("strength") || t.includes("weight")) return "lift";
  return "other";
}
/** Minutes as "25 min" or "1 h 05 min". */
export function minutesText(min: number): string {
  const m = Math.round(min);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, "0")} min`;
}
/** A Garmin activity as a name and a value line: distance in his units, time moving, average heart rate. */
export function activityLine(a: TActivity): { name: string; value: string } {
  const sport = sportOfType(a.type), parts: string[] = [];
  if (a.dist_m > 0 && sport === "swim") parts.push(`${fmt(Math.round(a.dist_m / 0.9144))} yd`);
  else if (a.dist_m > 0 && (sport === "bike" || sport === "run" || sport === "other")) parts.push(`${fmt(Math.round((a.dist_m / 1609.344) * 10) / 10)} mi`);
  const secs = a.moving_s > 0 ? a.moving_s : a.dur_s;
  if (secs > 0) parts.push(minutesText(secs / 60));
  if (a.avg_hr !== null) parts.push(`${fmt(a.avg_hr)} bpm`);
  return { name: a.name.trim() || SPORT_NAMES[sport]!, value: parts.join(" · ") };
}

/**
 * ISC-121: how old the hub's Garmin data is, counted from when the Mac last read Garmin, not from when it last
 * pushed (a push keeps running while the Garmin pull fails, and its age would read fresh). The one relative time in
 * the app, because age is the point. Stale past 90 minutes. When the read time is not known it says so in words.
 */
export const STALE_S = 90 * 60;
export function ageLine(vm: Pick<TrainingVM, "garmin_age_s" | "health_age_s">): { text: string; stale: boolean } {
  const s = vm.garmin_age_s;
  if (s === null) return { text: vm.health_age_s === null ? "No Garmin data on the hub yet." : "When Garmin was last read is not known.", stale: true };
  const text = s < 60 ? "Garmin read just now" : s < 3600 ? `Garmin read ${Math.floor(s / 60)} min ago` : s < 86_400 ? `Garmin read ${Math.floor(s / 3600)} h ago` : `Garmin read ${Math.floor(s / 86_400)} d ago`;
  return { text, stale: s > STALE_S };
}

/** How often Training is read while it is not open (for the board line), and while the door has no training log. */
export const TRAINING_IDLE_MS = 60_000;
/**
 * Whether the beat should read GET /training now: always when forced or while Training is open, else once a
 * minute. A door that answered without the training log (503, or 404) is asked again on that same minute, so one
 * failed read (a door restarting) never hides Training until the app reloads.
 */
export function trainingDue(o: { force: boolean; open: boolean; lastAt: number; now: number }): boolean {
  return o.force || o.open || o.now - o.lastAt >= TRAINING_IDLE_MS;
}

/** ISC-118: the week planned against done, per sport and in hours. */
export function weekRows(w: TrainingVM["week"]): Array<{ label: string; planned: string; done: string }> {
  const p = w.planned, a = w.actual;
  return [
    { label: "Swim", planned: `${fmt(p.swim_yd)} yd`, done: `${fmt(a.swim_yd)} yd` },
    { label: "Bike", planned: `${fmt(p.bike_min)} min`, done: `${fmt(a.bike_min)} min` },
    { label: "Run", planned: `${fmt(p.run_mi)} mi`, done: `${fmt(a.run_mi)} mi` },
    { label: "Lifts", planned: fmt(p.lifts), done: fmt(a.lifts) },
    { label: "Hours", planned: `${fmt(p.hours.total)} h`, done: `${fmt(a.hours.total)} h` },
  ];
}

/** How far the race is: "284 days to IRONMAN Maryland", "Race day: IRONMAN Maryland". Nothing once it is past. */
export function raceText(r: TrainingVM["race"]): string | null {
  if (!r) return null;
  return r.days_to_go > 1 ? `${fmt(r.days_to_go)} days to ${r.name}` : r.days_to_go === 1 ? `1 day to ${r.name}` : r.days_to_go === 0 ? `Race day: ${r.name}` : null;
}
/** Where the week sits in the season: "Week 3 · Base · recovery". */
export function weekHead(w: Pick<TrainingVM["week"], "number" | "block" | "recovery">): string | null {
  const bits = [w.number !== null ? `Week ${w.number}` : null, w.block, w.recovery ? "recovery" : null].filter((x): x is string => Boolean(x));
  return bits.length ? bits.join(" · ") : null;
}

/** The feed's board line for Training: the next session still to do, and how many of today's are done. */
export function boardLine(vm: Pick<TrainingVM, "sessions" | "race" | "call">): { head: string; text: string } {
  const head = ["Training", raceText(vm.race)].filter(Boolean).join(" · ");
  const n = vm.sessions.length;
  if (n === 0) return { head, text: "No plan for today." };
  const done = vm.sessions.filter((s) => s.state === "done").length;
  const next = vm.sessions.find((s) => s.state === "planned");
  const call = vm.call.call === "ease" || vm.call.call === "rest" ? `${callHead(vm.call.call)} ` : "";
  if (!next) return { head, text: `${call}${done} of ${n} done today.`.trim() };
  const at = sessionLine(next);
  return { head, text: `${call}${next.start ? `${at.time} ` : ""}${at.title} · ${done} of ${n} done` };
}

// ── The hand log ────────────────────────────────────────────────────────────
export type LogKind = "swim" | "bike" | "run" | "lift" | "weight";
export const LOG_KINDS: ReadonlyArray<{ kind: LogKind; label: string }> = [
  { kind: "swim", label: "Swim" }, { kind: "bike", label: "Bike" }, { kind: "run", label: "Run" }, { kind: "lift", label: "Lift" }, { kind: "weight", label: "Weight" },
];
export interface LogField { name: string; label: string; unit: string; numeric: boolean }
/** The fields each kind of entry asks for, in order. */
export function logFields(kind: LogKind): LogField[] {
  const minutes: LogField = { name: "minutes", label: "Time", unit: "min", numeric: true };
  if (kind === "swim") return [{ name: "yards", label: "Distance", unit: "yd", numeric: true }, minutes];
  if (kind === "bike" || kind === "run") return [{ name: "miles", label: "Distance", unit: "mi", numeric: true }, minutes];
  if (kind === "lift") return [{ name: "exercise", label: "Exercise", unit: "", numeric: false }, { name: "lb", label: "Weight", unit: "lb", numeric: true }, { name: "reps", label: "Reps", unit: "", numeric: true }, { name: "sets", label: "Sets", unit: "", numeric: true }];
  return [{ name: "lb", label: "Body weight", unit: "lb", numeric: true }];
}

/**
 * What he typed, checked as the door checks it (door/training.ts checkEntry), so a mistake is named before
 * anything is sent. The door checks again: this only saves a round trip.
 */
export function logBody(kind: LogKind, raw: Record<string, string>): { ok: true; body: Record<string, unknown> } | { ok: false; why: string } {
  const val = (k: string): number | null => { const s = (raw[k] ?? "").trim().replace(/,/g, ""); if (!s) return null; const n = Number(s); return Number.isFinite(n) ? n : NaN; };
  const whole = (n: number | null) => n !== null && Number.isInteger(n);
  if (kind === "weight") {
    const lb = val("lb");
    return lb === null || Number.isNaN(lb) || lb < 80 || lb > 500 ? { ok: false, why: "Body weight must be between 80 and 500 lb." } : { ok: true, body: { kind: "weight", lb } };
  }
  if (kind === "lift") {
    const exercise = (raw.exercise ?? "").replace(/\s+/g, " ").trim();
    if (!exercise) return { ok: false, why: "Name the lift." };
    if (exercise.length > 40) return { ok: false, why: "A lift's name is at most 40 characters." };
    const lb = val("lb"), reps = val("reps"), sets = val("sets");
    if (lb === null || Number.isNaN(lb) || lb < 0 || lb > 1500) return { ok: false, why: "The weight is 0 to 1,500 lb." };
    if (!whole(reps) || reps! < 1 || reps! > 500) return { ok: false, why: "Reps are a whole number from 1 to 500." };
    if (!whole(sets) || sets! < 1 || sets! > 50) return { ok: false, why: "Sets are a whole number from 1 to 50." };
    return { ok: true, body: { kind: "lift", exercise, lb, reps, sets } };
  }
  const minutes = val("minutes");
  if (minutes === null || Number.isNaN(minutes) || minutes < 1 || minutes > 1440) return { ok: false, why: "Give the minutes, 1 to 1,440." };
  if (kind === "swim") {
    const yards = val("yards");
    if (Number.isNaN(yards) || (yards !== null && (yards < 0 || yards > 20_000))) return { ok: false, why: "Yards go from 0 to 20,000." };
    return { ok: true, body: { kind: "activity", sport: "swim", minutes, ...(yards !== null ? { yards } : {}) } };
  }
  const miles = val("miles");
  if (Number.isNaN(miles) || (miles !== null && (miles < 0 || miles > 200))) return { ok: false, why: "Miles go from 0 to 200." };
  return { ok: true, body: { kind: "activity", sport: kind, minutes, ...(miles !== null ? { miles } : {}) } };
}

/** A logged entry as one line, and whether Garmin recorded the same thing (then it is not counted twice). */
export function entryLine(e: TEntry): string {
  const tail = e.duplicate ? " · Garmin has it" : "";
  if (e.kind === "weight") return `Weight · ${fmt(e.lb)} lb${tail}`;
  if (e.kind === "lift") return `${e.exercise} · ${fmt(e.lb)} lb × ${e.reps} × ${e.sets}${tail}`;
  if (e.kind === "note") return `Note · ${e.text}${tail}`;
  const dist = e.sport === "swim" ? (e.yards !== null ? `${fmt(e.yards)} yd · ` : "") : e.miles !== null ? `${fmt(e.miles)} mi · ` : "";
  return `${SPORT_NAMES[e.sport]} · ${dist}${minutesText(e.minutes)}${tail}`;
}
