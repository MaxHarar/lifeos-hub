/**
 * training.test.ts: the training log (ISA F10). Plan, Garmin and hand-logged entries, folded into one view.
 */
import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as App from "../app/training";
import { createDoor } from "../door/door";
import { actualTotals, briefText, checkEntry, checkHealthDay, compactDay, localDay, localHour, morningCall, morningRules, MORNING_DEFAULTS, PLAN_FILE_RE, plannedTotals, readHealth, readPlan, seasonView, sportOf, TrainingLog, trainingView, weekOf, type HealthFile } from "../door/training";

const dir = () => mkdtempSync(join(tmpdir(), "hub-train-"));
/** The checked entry, or the test fails with the reason it was refused. */
const entryOf = (c: ReturnType<typeof checkEntry>) => { if (!c.ok) throw new Error(c.why); return c.entry; };
const day = (d: string, m: Record<string, unknown>) => ({ day: d, metrics: m });
/** A plan session in the shape the Mac writes (the site's ImportSchema). */
const S = (source: string, d: string, start: string | null, sport: string, title: string, plan: { miles?: number; yards?: number; minutes?: number } = {}, extra: Record<string, unknown> = {}) =>
  ({ source, day: d, start, sport, title, plan: { miles: null, yards: null, minutes: null, ...plan }, detail: "", template: null, ...extra });
const writePlan = (folder: string, name: string, body: unknown) => writeFileSync(join(folder, name), JSON.stringify(body));
/** The first five weeks of the draft season file (tmp/im/plan-ironman-maryland.json, 2026-12-07), cut with jq. Week 1 is byte-identical to HEALTH/TRAINING/plan-2026-12-07.json. */
const season = () => JSON.parse(readFileSync(join(import.meta.dir, "fixtures", "season-wk1-5.json"), "utf8"));
const act = (type: string, distance_m: number, moving_s: number, name = type) => ({ type, name, start_local: "2026-12-08 06:20:00", distance_m, duration_s: moving_s + 60, moving_s, avg_hr: 140.4, training_load: 55.5, calories: 300, raw: { secret: 1 } });

describe("training", () => {
  test("only training readings: sleep, HRV with Garmin's balanced band (hrv_balanced_low, hrv_balanced_high), heart rate, body battery, weight, VO2 max and activity summaries travel; everything else in a Garmin day is dropped (ISC-122)", () => {
    const c = compactDay("2026-12-08", day("2026-12-08", { sleep_duration_h: 7.432, garmin_sleep_score: 81, avg_sleep_hrv: 77, hrv_weekly_avg: 74, hrv_status: "balanced", hrv_balanced_low: 61, hrv_balanced_high: 88.4, hrv_5min_high: 120, resting_hr: 43, body_battery_max: 90, weight_kg: 107.2, vo2_max: 53.34,
      conditions: ["x"], medications: ["y"], notes: "private", raw: { anything: true }, stress_avg: 30, spo2_avg: 97, intraday: [1, 2, 3], fit: ["fit/123.fit"], activities: [act("lap_swimming", 1097, 1500), "junk", { no: "type" }] }))!;
    expect(c).toEqual({ day: "2026-12-08", sleep_h: 7.43, sleep_score: 81, hrv: 77, hrv_week: 74, hrv_status: "BALANCED", hrv_low: 61, hrv_high: 88, rhr: 43, bb_max: 90, weight_kg: 107.2, vo2: 53.3,
      activities: [{ type: "lap_swimming", name: "lap_swimming", start: "2026-12-08 06:20:00", dist_m: 1097, dur_s: 1560, moving_s: 1500, avg_hr: 140, load: 56 }] });
    expect(JSON.stringify(c)).not.toMatch(/private|conditions|medications|intraday|secret|calories|spo2|stress|fit\/|5min/);
    expect(compactDay("not-a-day", {})).toBeNull();
    expect(compactDay("2026-12-08", "x")).toBeNull();
    // A stored day is checked as a stored day: the same short fields survive, anything else in the file is dropped.
    expect(checkHealthDay(c)).toEqual(c);
    const stored = checkHealthDay({ ...c, notes: "private", conditions: ["x"], sleep_h: "7", activities: [{ ...c.activities[0], raw: { secret: 1 }, calories: 9 }] })!;
    expect(JSON.stringify(stored)).not.toMatch(/private|conditions|secret|calories/);
    expect(stored.sleep_h).toBeUndefined();
    expect(checkHealthDay({ day: "nope", activities: [] })).toBeNull();
  });

  test("reads a week file and a season file without double counting week 1 (P2)", () => {
    const s = season(), week1 = { templates: s.templates, sessions: s.sessions.filter((x: { day: string }) => x.day < "2026-12-14") };
    const solo = dir(); writePlan(solo, "plan-2026-12-07.json", week1);
    const alone = readPlan(solo);
    expect(alone.sessions).toHaveLength(12);
    expect(alone.meta).toBeNull();
    // The week file's brick has no parts: its minutes count as bike, nothing as run, and the totals say so.
    expect(plannedTotals(alone.sessions)).toMatchObject({ swim_yd: 3500, bike_min: 255, run_mi: 15, lifts: 2, unsplit_bricks: 1 });
    const both = dir(); writePlan(both, "plan-2026-12-07.json", week1); writePlan(both, "plan-ironman-maryland.json", s);
    const p = readPlan(both);
    expect(p.files).toEqual(["plan-2026-12-07.json", "plan-ironman-maryland.json"]);
    expect(p.skipped).toEqual([]);
    expect(p.sessions).toHaveLength(s.sessions.length);
    expect(new Set(p.sessions.map((x) => x.source)).size).toBe(p.sessions.length);
    const wk1 = p.sessions.filter((x) => weekOf("2026-12-07").includes(x.day));
    expect(wk1).toHaveLength(12);
    expect(plannedTotals(wk1)).toEqual(plannedTotals(alone.sessions));
    // The season file is the later written, so it supplies the copy of a session both files hold, and the season data.
    expect(wk1.every((x) => x.file === "plan-ironman-maryland.json")).toBe(true);
    expect(p.meta).toMatchObject({ id: "im-maryland-2027", written: "2026-12-07", race: { name: "IRONMAN Maryland", day: "2027-09-18" } });
    expect(p.meta!.rules!.morning).toMatchObject({ rest_if_two_nights_under_h: 6.5, ease_if_hrv_status: ["LOW", "UNBALANCED"] });
    expect(p.meta!.blocks.map((b) => b.block)).toEqual(["base1", "base2", "build1", "build2", "peak", "taper", "race"]);
    expect(p.meta!.weight_targets_lb[0]).toEqual({ week: 1, monday: "2026-12-07", lb: 235 });
    expect(p.weeks.map((w) => w.monday)).toEqual(["2026-12-07", "2026-12-14", "2026-12-21", "2026-12-28", "2027-01-04"]);
    expect(p.templates.map((t) => t.name)).toEqual(["Lift A", "Lift B"]);
    expect(p.sessions.find((x) => x.source === "im27:2026-12-19:brick")).toMatchObject({ week: 2, block: "base1", key: true, intensity: "steady" });
    // Which copy wins: the later meta.written, then the later file name.
    const edited = { meta: { written: "2026-12-09" }, sessions: [{ ...s.sessions[1], title: "Run 3 mi easy, moved by the Mac" }] };
    const later = dir(); writePlan(later, "plan-ironman-maryland.json", s); writePlan(later, "plan-2026-12-07.json", edited);
    expect(readPlan(later).sessions.find((x) => x.source === s.sessions[1].source)!.title).toBe("Run 3 mi easy, moved by the Mac");
    const tie = dir(); writePlan(tie, "plan-ironman-maryland.json", s); writePlan(tie, "plan-2026-12-07.json", { ...edited, meta: { written: "2026-12-07" } });
    expect(readPlan(tie).sessions.find((x) => x.source === s.sessions[1].source)!.title).toBe(s.sessions[1].title);
  });

  test("a brick's parts split into bike and run (P3)", () => {
    const d = dir();
    writePlan(d, "plan-2026-12-14.json", { sessions: [
      S("b1", "2026-12-19", "08:00", "brick", "Long ride 90 min, then run 15 min off the bike", { minutes: 105 }, { parts: [{ sport: "bike", minutes: 90, miles: null, yards: null }, { sport: "run", minutes: 15, miles: 1.5, yards: null }] }),
      S("b2", "2026-12-20", "08:00", "brick", "First brick", { minutes: 105 })] });
    const p = readPlan(d);
    const [split, whole] = [p.sessions.filter((x) => x.source === "b1"), p.sessions.filter((x) => x.source === "b2")];
    expect(plannedTotals(split)).toMatchObject({ bike_min: 90, run_mi: 1.5, unsplit_bricks: 0, hours: { bike: 1.5, run: 0.3, total: 1.8 } });
    expect(plannedTotals(whole)).toMatchObject({ bike_min: 105, run_mi: 0, unsplit_bricks: 1, hours: { bike: 1.8, run: 0, total: 1.8 } });
    expect(split[0]!.parts).toEqual([{ sport: "bike", minutes: 90, miles: null, yards: null }, { sport: "run", minutes: 15, miles: 1.5, yards: null }]);
  });

  test("a malformed session is skipped and named, the rest still load", () => {
    const d = dir(), good = S("good-1", "2026-12-08", "06:15", "swim", "Swim: 1,200 yd", { yards: 1200 });
    writePlan(d, "plan-2026-12-07.json", { templates: [{ name: "Lift A", items: [{ name: "Squat", measure: "reps", sets: 3, reps: 5, secs: null }] }, { name: "", items: [] }], sessions: [
      good,
      { ...good, source: "bad-title", title: "x".repeat(81) },
      { ...good, source: "bad-day", day: "2026-02-30" },
      { ...good, source: "bad-yards", plan: { miles: null, yards: 20_001, minutes: null } },
      { ...good, source: "bad-minutes", plan: { miles: null, yards: null, minutes: 1441 } },
      { ...good, source: "bad-sport", sport: "rowing" },
      { ...good, source: "bad-start", start: "24:00" },
      { ...good, source: "bad-detail", detail: "x".repeat(2001) },
      { ...good, source: "bad-parts", sport: "brick", parts: [{ sport: "kayak", minutes: 10, miles: null, yards: null }] },
      { ...good, source: "" },
      "junk",
      { ...good, source: "good-2", day: "2026-12-09" }] });
    writeFileSync(join(d, "plan-broken.json"), "{not json");
    writeFileSync(join(d, "plan-2026-12.json"), JSON.stringify({ days: [{ date: "2026-12-08", am: "Swim" }] })); // the old month shape: no compatibility path
    const p = readPlan(d);
    expect(p.sessions.map((x) => x.source)).toEqual(["good-1", "good-2"]);
    expect(p.templates.map((t) => t.name)).toEqual(["Lift A"]);
    const why = Object.fromEntries(p.skipped.map((x) => [`${x.file} ${x.at}`, x.why]));
    for (const [at, word] of [["bad-title", /title/], ["bad-day", /day/], ["bad-yards", /yards/], ["bad-minutes", /minutes/], ["bad-sport", /sport/], ["bad-start", /start/], ["bad-detail", /detail/], ["bad-parts", /part/], ["#10", /source/], ["#11", /not a session/]] as const)
      expect(why[`plan-2026-12-07.json ${at}`]).toMatch(word);
    expect(why["plan-2026-12-07.json template #2"]).toMatch(/name/);
    expect(why["plan-broken.json file"]).toMatch(/JSON/);
    expect(why["plan-2026-12.json file"]).toMatch(/sessions/);
  });

  test("the deployed plan folder's file names match the reader", () => {
    for (const name of ["plan-2026-12-07.json", "plan-ironman-maryland.json"]) expect(PLAN_FILE_RE.test(name)).toBe(true);
    for (const name of ["notes.json", "plan-.json", "plan-x.json.tmp", ".plan-x.json", "plan-../x.json", "plan-x/y.json", "Plan-x.json"]) expect(PLAN_FILE_RE.test(name)).toBe(false);
    expect(readPlan(undefined)).toMatchObject({ sessions: [], files: [], meta: null });
    expect(readPlan(join(dir(), "missing"))).toMatchObject({ sessions: [], files: [] });
  });

  test("week: planned and actual totals per sport, with actual swim, bike and run taken from Garmin (ISC-118)", () => {
    const d = dir(), plans = join(d, "plan"); mkdirSync(plans);
    writePlan(plans, "plan-2026-12-07.json", { templates: [], sessions: [
      S("a", "2026-12-07", "06:15", "lift", "Lift A", { minutes: 75 }), S("b", "2026-12-07", "18:30", "run", "Run 3 mi easy", { miles: 3, minutes: 30 }),
      S("c", "2026-12-08", "06:15", "swim", "Swim: 1,200 yd", { yards: 1200 }), S("d", "2026-12-08", "18:30", "bike", "Ride 45 min easy", { minutes: 45 }),
      S("e", "2026-12-12", "08:00", "brick", "Ride 90 min, then run 15 min off the bike", { minutes: 105 }, { parts: [{ sport: "bike", minutes: 90, miles: null, yards: null }, { sport: "run", minutes: 15, miles: 1.5, yards: null }] })] });
    writePlan(plans, "plan-2026-12-14.json", { sessions: [S("f", "2026-12-14", "06:15", "lift", "Lift A", { minutes: 75 }), S("g", "2026-12-14", "18:30", "run", "Run 3 mi easy", { miles: 3, minutes: 30 })] });
    writeFileSync(join(plans, "notes.json"), "{}");
    const plan = readPlan(plans);
    expect(plan.sessions.map((p) => p.day)).toEqual(["2026-12-07", "2026-12-07", "2026-12-08", "2026-12-08", "2026-12-12", "2026-12-14", "2026-12-14"]);
    expect(weekOf("2026-12-10")).toEqual(["2026-12-07", "2026-12-08", "2026-12-09", "2026-12-10", "2026-12-11", "2026-12-12", "2026-12-13"]);
    // Swim time is estimated at 2:00 per 100 yd when the plan gives yards only, and the totals count it as estimated.
    expect(plannedTotals(plan.sessions.slice(0, 5))).toEqual({ swim_yd: 1200, bike_min: 135, run_mi: 4.5, lifts: 1, unsplit_bricks: 0, estimated: 1, hours: { swim: 0.4, bike: 2.3, run: 0.8, lift: 1.3, other: 0, total: 4.7 } });
    const health: HealthFile = { pushed_at: "2026-12-10T12:00:00Z", days: [
      compactDay("2026-12-07", day("2026-12-07", { activities: [act("strength_training", 0, 2400), act("running", 4828, 1500)] }))!,
      compactDay("2026-12-08", day("2026-12-08", { sleep_duration_h: 7.5, hrv_status: "BALANCED", activities: [act("lap_swimming", 1097.28, 1500), act("indoor_cycling", 20000, 2700)] }))!,
      compactDay("2026-12-14", day("2026-12-14", { activities: [act("running", 9000, 3000)] }))!] };
    const log = new TrainingLog(d);
    const v = trainingView("2026-12-08", plan, health, log, new Date("2026-12-10T13:00:00Z"));
    expect(v.week.planned).toMatchObject({ swim_yd: 1200, bike_min: 135, run_mi: 4.5, lifts: 1 });
    expect(v.week.actual).toMatchObject({ swim_yd: 1200, bike_min: 45, run_mi: 3, lifts: 1 });
    expect(v.sessions.map((s) => s.title)).toEqual(["Swim: 1,200 yd", "Ride 45 min easy"]);
    expect(v.done.map((a) => a.type)).toEqual(["lap_swimming", "indoor_cycling"]);
    expect(v.last_night).toMatchObject({ sleep_h: 7.5, hrv_status: "BALANCED" });
    expect(v.health_age_s).toBe(3600);
    expect(v.week.days).toHaveLength(7);
    expect(["lap_swimming", "open_water_swimming", "indoor_cycling", "road_biking", "virtual_ride", "treadmill_running", "strength_training", "yoga"].map(sportOf)).toEqual(["swim", "swim", "bike", "bike", "bike", "run", "lift", "other"]);
  });

  const poolWeek = () => { const d = dir(), plans = join(d, "plan"); mkdirSync(plans); writePlan(plans, "plan-2026-12-07.json", { sessions: [S("c", "2026-12-08", "06:15", "swim", "Swim: 1,200 yd", { yards: 1200 }), S("r", "2026-12-09", "18:30", "run", "Run 3 mi easy", { miles: 3 })] }); return { d, plans }; };
  const NOW = new Date("2026-12-10T13:00:00Z");

  test("a hand-logged pool swim counts in the week's swim yards and marks the session done", () => {
    const { d, plans } = poolWeek(), log = new TrainingLog(d);
    const c = checkEntry({ kind: "activity", sport: "swim", minutes: 30, yards: 1200, start: "06:20", note: " Pool, 25 yd lanes ", date: "2026-12-08" }, "2026-12-10");
    expect(c).toEqual({ ok: true, entry: { kind: "activity", date: "2026-12-08", sport: "swim", minutes: 30, yards: 1200, start: "06:20", note: "Pool, 25 yd lanes" } });
    const e = log.add(entryOf(c), "iphone");
    const v = trainingView("2026-12-08", readPlan(plans), null, log, NOW, "2026-12-10");
    expect(v.week.actual).toMatchObject({ swim_yd: 1200, bike_min: 0, run_mi: 0, lifts: 0, hours: { swim: 0.5, total: 0.5 } });
    expect(v.sessions[0]).toMatchObject({ source: "c", state: "done", by: "hand", partial: false });
    expect(v.sessions[0]!.workouts.map((w) => w.id)).toEqual([`h:${e.id}`]);
    expect(v.logged).toMatchObject([{ id: e.id, kind: "activity", sport: "swim", yards: 1200 }]);
    // A run by hand, in miles, does the same for the run.
    const r = checkEntry({ kind: "activity", sport: "run", minutes: 31.5, miles: 3.1, date: "2026-12-09" }, "2026-12-10");
    log.add(entryOf(r), "mac");
    const v2 = trainingView("2026-12-09", readPlan(plans), null, log, NOW, "2026-12-10");
    expect(v2.week.actual).toMatchObject({ swim_yd: 1200, run_mi: 3.1 });
    expect(v2.sessions[0]).toMatchObject({ source: "r", state: "done", by: "hand" });
    for (const bad of [{ kind: "activity", sport: "swim", minutes: 30, miles: 1 }, { kind: "activity", sport: "run", minutes: 30, yards: 100 }, { kind: "activity", sport: "run", minutes: 0 }, { kind: "activity", sport: "yoga", minutes: 30 },
      { kind: "activity", sport: "run", minutes: 30, date: "2027-01-01" }, { kind: "activity", sport: "run", minutes: 30, start: "7am" }, { kind: "activity", sport: "run", minutes: 30, miles: 201 }, { kind: "activity", sport: "run", minutes: 30, note: "x".repeat(501) }])
      expect(checkEntry(bad, "2026-12-10")).toMatchObject({ ok: false, why: expect.any(String) });
    expect(checkEntry({ kind: "activity", sport: "swim", minutes: 30, miles: 1 }, "2026-12-10")).toMatchObject({ why: expect.stringMatching(/yards/) });
  });

  test("a later Garmin swim of the same session does not double the yards", () => {
    const { d, plans } = poolWeek(), log = new TrainingLog(d);
    const e = log.add(entryOf(checkEntry({ kind: "activity", sport: "swim", minutes: 30, yards: 1200, date: "2026-12-08" }, "2026-12-10")), "iphone");
    // Garmin's copy arrives later: 1,097 m (1,200 yd), 26 minutes. Within 15 minutes of the hand entry's 30, so it is the same swim.
    const health: HealthFile = { pushed_at: "2026-12-10T12:00:00Z", days: [compactDay("2026-12-08", day("2026-12-08", { activities: [act("lap_swimming", 1097.28, 1500)] }))!] };
    const v = trainingView("2026-12-08", readPlan(plans), health, log, NOW, "2026-12-10");
    expect(v.week.actual).toMatchObject({ swim_yd: 1200, hours: { swim: 0.4 } });
    expect(v.sessions[0]).toMatchObject({ source: "c", state: "done", by: "garmin" });
    const garmin = v.sessions[0]!.workouts[0]!.id;
    expect(garmin).toMatch(/^g:/);
    // The hand entry stays in the log, marked as the duplicate of Garmin's.
    expect(v.logged).toMatchObject([{ id: e.id, kind: "activity", duplicate_of: garmin }]);
    expect(readFileSync(join(d, "training.jsonl"), "utf8").trim().split("\n")).toHaveLength(1);
    // A second hand swim that day, an hour long, is not that swim: it counts.
    log.add(entryOf(checkEntry({ kind: "activity", sport: "swim", minutes: 60, yards: 2000, date: "2026-12-08" }, "2026-12-10")), "iphone");
    expect(trainingView("2026-12-08", readPlan(plans), health, log, NOW, "2026-12-10").week.actual.swim_yd).toBe(3200);
  });

  /** A Garmin activity in the Mac's push shape, at a real start time on its own day. */
  const at = (d: string, start: string, type: string, distance_m: number, moving_s: number) => ({ type, name: type, start_local: `${d} ${start}:00`, distance_m, duration_s: moving_s + 60, moving_s });
  const seasonDir = () => { const d = dir(), plans = join(d, "plan"); mkdirSync(plans); writePlan(plans, "plan-ironman-maryland.json", season()); return { d, plans }; };
  const hard = (t: { swim_yd: number | null; bike_min: number | null; run_mi: number | null; lifts: number | null }) => ({ swim_yd: t.swim_yd, bike_min: t.bike_min, run_mi: t.run_mi, lifts: t.lifts });

  test("season rows equal the plan's weeks[] for planned totals", () => {
    const { d, plans } = seasonDir(), log = new TrainingLog(d), weeks = season().weeks as Array<{ week: number; monday: string; block: string; recovery: boolean; swim_yd: number; bike_min: number; run_mi: number; lifts: number; endurance_h: number; lift_h: number; long_ride_min: number; long_run_mi: number }>;
    log.add(entryOf(checkEntry({ kind: "weight", lb: 236, date: "2026-12-08" }, "2026-12-14")), "iphone");
    const health: HealthFile = { pushed_at: "2026-12-14T12:00:00Z", days: [compactDay("2026-12-09", day("2026-12-09", { weight_kg: 106.6 }))!] };
    const s = seasonView(readPlan(plans), health, log, "2026-12-07");
    expect(s.rows.map((r) => [r.week, r.monday, r.block, r.recovery])).toEqual(weeks.map((w) => [w.week, w.monday, w.block, w.recovery]));
    // Weeks 2 to 5: the sessions add up to the plan's own numbers exactly.
    for (const i of [1, 2, 3, 4]) expect(hard(s.rows[i]!.planned)).toEqual(hard(weeks[i]!));
    // Week 1's brick has no bike and run parts in the plan: its 105 minutes count as bike, and the row says so beside the plan's own numbers.
    expect(s.rows[0]!.planned).toMatchObject({ swim_yd: 3500, bike_min: 255, run_mi: 15, lifts: 2, unsplit_bricks: 1 });
    expect(s.rows[0]!.plan).toMatchObject({ swim_yd: 3500, bike_min: 240, run_mi: 16.5, lifts: 2, endurance_h: 7.9, lift_h: 2.5 });
    expect(s.rows.map((r) => r.planned.hours.total)).toEqual(weeks.map((w) => Math.round((w.endurance_h + w.lift_h) * 10) / 10));
    expect(s.rows.map((r) => [r.long_ride.planned_min, r.long_run.planned_mi])).toEqual(weeks.map((w) => [w.long_ride_min, w.long_run_mi]));
    // The weight target against the week's average: one typed (236), one from Garmin (106.6 kg = 235.0 lb).
    expect(s.rows[0]!.weight).toEqual({ target_lb: 235, avg_lb: 235.5, days: 2 });
    expect(s.rows[1]!.weight).toEqual({ target_lb: 234.5, avg_lb: null, days: 0 });
    // Blocks come from the plan's meta: base1 is weeks 1 to 4, and its planned totals are those four weeks.
    expect(s.blocks.map((b) => b.block)).toEqual(["base1", "base2", "build1", "build2", "peak", "taper", "race"]);
    expect(s.blocks[0]).toMatchObject({ weeks: [1, 4], current: true, planned: { swim_yd: 3500 + 3800 + 3000 + 2400, lifts: 8 } });
    expect(s.blocks[1]).toMatchObject({ current: false, planned: { swim_yd: 4300 } });
    expect(s.plan_skipped).toEqual([]);
  });

  test("done totals come from matched and unplanned activities", () => {
    const { d, plans } = seasonDir(), log = new TrainingLog(d);
    const health: HealthFile = { pushed_at: "2026-12-14T12:00:00Z", days: [
      compactDay("2026-12-07", day("2026-12-07", { activities: [at("2026-12-07", "06:10", "strength_training", 0, 2400), at("2026-12-07", "18:35", "running", 4828.032, 1800)] }))!,
      compactDay("2026-12-09", day("2026-12-09", { activities: [at("2026-12-09", "06:20", "lap_swimming", 1280.16, 1980)] }))!,
      // A run on a day with no run planned: unplanned, and it still counts.
      compactDay("2026-12-11", day("2026-12-11", { activities: [at("2026-12-11", "12:00", "running", 3218.688, 1200)] }))!] };
    // His own: a ride Garmin never saw (it does the 8th's ride), and the 9th's swim again (Garmin's copy wins).
    log.add(entryOf(checkEntry({ kind: "activity", sport: "bike", minutes: 45, date: "2026-12-08" }, "2026-12-14")), "iphone");
    log.add(entryOf(checkEntry({ kind: "activity", sport: "swim", minutes: 40, yards: 1400, date: "2026-12-09" }, "2026-12-14")), "iphone");
    const s = seasonView(readPlan(plans), health, log, "2026-12-14");
    const w1 = s.rows[0]!;
    expect(w1.done).toMatchObject({ swim_yd: 1400, bike_min: 45, run_mi: 5, lifts: 1, multi_min: 0, hours: { swim: 0.6, bike: 0.8, run: 0.8, lift: 0.7, total: 2.8 } });
    expect(w1.sessions).toEqual({ done: 4, skipped: 0, missed: 8, planned: 0 });
    expect(w1.long_run).toMatchObject({ done_mi: 3 });
    expect(w1.long_ride).toMatchObject({ done_min: 45 });
    // The week view says the same, and names the unplanned run on its day.
    const v = trainingView("2026-12-11", readPlan(plans), health, log, NOW, "2026-12-14");
    expect(v.week.actual).toEqual(w1.done);
    expect(v.unplanned.map((w) => [w.sport, w.miles])).toEqual([["run", 2]]);
    expect(v.week.sessions.map((x) => x.state)).toEqual(["done", "done", "missed", "done", "done", "missed", "missed", "missed", "missed", "missed", "missed", "missed"]);
    expect(v.week.sessions.find((x) => x.sport === "bike" && x.day === "2026-12-08")).toMatchObject({ by: "hand" });
    expect(s.rows[1]!.done).toMatchObject({ swim_yd: 0, bike_min: 0, run_mi: 0, lifts: 0 });
  });

  test("days to go on 2026-12-07 is 285", () => {
    const { d, plans } = seasonDir();
    const v = trainingView("2026-12-09", readPlan(plans), null, new TrainingLog(d), NOW, "2026-12-07");
    expect(v.race).toEqual({ name: "IRONMAN Maryland", day: "2027-09-18", days_to_go: 285 });
    expect(v.week).toMatchObject({ monday: "2026-12-07", number: 1, block: "base1", recovery: false, weight_target_lb: 235, plan: { week: 1, long_ride_min: 90 } });
    expect(v.week.sessions).toHaveLength(12);
    // Week 1's sessions came from the calendar and carry no week or block of their own; the week's facts above supply them.
    expect(v.week.sessions[10]).toMatchObject({ sport: "brick", key: false, intensity: null, week: null, block: null, state: "planned" });
    const later = trainingView("2026-12-19", readPlan(plans), null, new TrainingLog(d), NOW, "2026-12-07");
    expect(later.week.sessions.find((s) => s.source === "im27:2026-12-19:brick")).toMatchObject({ key: true, intensity: "steady", week: 2, block: "base1" });
    // With no plan on the hub at all, the race day still stands (TELOS G5).
    const none = dir();
    expect(trainingView("2026-12-07", readPlan(join(none, "missing")), null, new TrainingLog(none), NOW, "2026-12-07").race).toEqual({ name: "IRONMAN Maryland", day: "2027-09-18", days_to_go: 285 });
    expect(seasonView(readPlan(plans), null, new TrainingLog(d), "2027-09-18").race.days_to_go).toBe(0);
  });

  test("log and remove: a weight and a lift are kept, a removed entry leaves the day and stays in the file (ISC-119, ISC-120)", () => {
    const d = dir(); let log = new TrainingLog(d);
    const w = checkEntry({ kind: "weight", lb: 236.44 }, "2026-12-08"), l = checkEntry({ kind: "lift", exercise: "  Bench   press ", lb: 225, reps: 5, sets: 3, date: "2026-12-07" }, "2026-12-08");
    expect(w).toEqual({ ok: true, entry: { kind: "weight", date: "2026-12-08", lb: 236.4 } });
    expect(l).toEqual({ ok: true, entry: { kind: "lift", date: "2026-12-07", exercise: "Bench press", lb: 225, reps: 5, sets: 3 } });
    const a = log.add(entryOf(w), "iphone"), b = log.add(entryOf(l), "iphone");
    expect(log.between("2026-12-07", "2026-12-08").map((e) => e.id)).toEqual([a.id, b.id]);
    expect(actualTotals([], log.between("2026-12-07", "2026-12-13")).lifts).toBe(1);
    expect(log.remove(b.id, "mac")).toBe(true);
    expect(log.remove(b.id, "mac")).toBe(false);
    log = new TrainingLog(d); // a restart reads the same file
    expect(log.between("2026-12-01", "2026-12-31").map((e) => e.id)).toEqual([a.id]);
    expect(log.weights()).toEqual([{ date: "2026-12-08", lb: 236.4 }]);
    const rows = readFileSync(join(d, "training.jsonl"), "utf8").trim().split("\n").map((r) => JSON.parse(r).ev);
    expect(rows).toEqual(["add", "add", "remove"]);
    for (const bad of [{ kind: "weight", lb: 20 }, { kind: "weight", lb: "236" }, { kind: "lift", exercise: "", lb: 1, reps: 1, sets: 1 }, { kind: "lift", exercise: "x", lb: 100, reps: 2.5, sets: 1 }, { kind: "weight", lb: 230, date: "2027-01-01" }, { kind: "run" }, {}]) expect(checkEntry(bad, "2026-12-08").ok).toBe(false);
  });

  test("morning: go, ease and rest follow the plan's stop rules, and the card says what is planned (ISC-125)", () => {
    const h = (rows: Array<[string, number | undefined, string | undefined]>): HealthFile => ({ pushed_at: "x", days: rows.map(([d, s, st]) => compactDay(d, day(d, { ...(s !== undefined ? { sleep_duration_h: s } : {}), ...(st ? { hrv_status: st, avg_sleep_hrv: 58 } : {}) }))!) });
    expect(morningCall("2026-12-08", h([["2026-12-07", 7.5, "BALANCED"], ["2026-12-08", 7.2, "BALANCED"]])).call).toBe("go");
    // D4: one LOW or UNBALANCED night, with no balanced band to compare against, is not enough to ease.
    expect(morningCall("2026-12-08", h([["2026-12-07", 7.5, "BALANCED"], ["2026-12-08", 7.2, "LOW"]]))).toMatchObject({ call: "go" });
    expect(morningCall("2026-12-08", h([["2026-12-07", 7.5, "BALANCED"], ["2026-12-08", 6.0, "UNBALANCED"]])).call).toBe("go");
    expect(morningCall("2026-12-08", h([["2026-12-07", 5.0, "LOW"], ["2026-12-08", 6.4, "LOW"]])).call).toBe("rest");
    expect(morningCall("2026-12-08", h([["2026-12-07", 5.0, "LOW"]])).call).toBe("nodata");
    expect(morningCall("2026-12-08", null).call).toBe("nodata");
    const p = (source: string, start: string | null, sport: string, title: string) => ({ ...S(source, "2026-12-08", start, sport, title), file: "plan-2026-12-07.json" }) as never;
    const text = briefText("2026-12-08", [p("pm", "18:30", "bike", "Ride 45 min easy"), p("am", "06:15", "swim", "Swim: 1,200 yd")], { call: "ease", why: "HRV is low.", rule: "x", from: "plan" });
    expect(text).toContain("Ease off today."); expect(text).toContain("06:15 Swim: 1,200 yd\n18:30 Ride 45 min easy");
    expect(briefText("2026-12-08", [], { call: "go", why: "x", rule: "x", from: "plan" })).toContain("Nothing is planned for today.");
    expect(localDay(new Date("2026-12-08T03:30:00Z"), "America/New_York")).toBe("2026-12-07");
    expect(localHour(new Date("2026-12-08T10:30:00Z"), "America/New_York")).toBe(5);
  });

  test("never markup: hostile text in a plan, an activity or a lift stays plain data (ISC-123)", async () => {
    const evil = `<img src=x onerror=alert(1)>`;
    const c = compactDay("2026-12-08", day("2026-12-08", { activities: [act("running", 1000, 300, evil)] }))!;
    expect(c.activities[0]!.name).toBe(evil);
    expect((checkEntry({ kind: "lift", exercise: evil, lb: 1, reps: 1, sets: 1 }, "2026-12-08") as { entry: { exercise: string } }).entry.exercise).toBe(evil);
    const d = dir(); writePlan(d, "plan-2026-12-07.json", { sessions: [{ ...S("x", "2026-12-08", null, "run", evil), detail: evil }] });
    expect(readPlan(d).sessions[0]).toMatchObject({ title: evil, detail: evil });
    const app = readFileSync(join(import.meta.dir, "..", "app", "app.ts"), "utf8");
    expect(app).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
  });

  // ── Step 7: the morning call (ISC-125, D4, P11, P12) ─────────────────────────
  /** Garmin days as the push stores them: sleep, HRV, its balanced band for that night, and the status. */
  const nights = (rows: Array<[string, number, number, number, number, string]>): HealthFile =>
    ({ pushed_at: "2026-12-08T11:00:00Z", days: rows.map(([d, sleep, hrv, low, high, status]) => compactDay(d, day(d, { sleep_duration_h: sleep, avg_sleep_hrv: hrv, hrv_balanced_low: low, hrv_balanced_high: high, hrv_status: status }))!) });
  const planWith = (morning: Record<string, unknown> | null) => {
    const d = dir();
    writePlan(d, "plan-2026-12-07.json", { meta: morning ? { id: "t", rules: { morning } } : { id: "t" }, sessions: [S("am", "2026-12-08", "06:15", "swim", "Swim: 1,200 yd", { yards: 1200 }, { key: true }), S("pm", "2026-12-08", "18:30", "bike", "Ride 45 min steady", { minutes: 45 })] });
    return readPlan(d);
  };

  test("rules come from the plan file: its sleep line fires and is named on the card; with no rules the defaults stand and the card says so (P12)", () => {
    const h = nights([["2026-12-07", 6.8, 70, 60, 85, "BALANCED"], ["2026-12-08", 6.9, 70, 60, 85, "BALANCED"]]);
    const own = morningRules(planWith({ rest_if_two_nights_under_h: 7.0, ease_if_hrv_status: ["LOW"], ease_means: "Quality becomes easy; long sessions lose a third." }));
    expect(own).toEqual({ rest_under_h: 7, ease_means: "Quality becomes easy; long sessions lose a third.", from: "plan" });
    const c = morningCall("2026-12-08", h, own);
    expect(c).toMatchObject({ call: "rest", from: "plan" });
    expect(c.rule).toBe("two nights under 7 h (the plan's rule)");
    expect(c.why).toBe("Two short nights (6.8 h, then 6.9 h, both under 7 h). Skip the morning session and sleep.");
    // No rules in the plan: 6.5 h stands, so 6.8 and 6.9 are fine, and the card says the defaults were used.
    const none = morningRules(planWith(null));
    expect(none).toEqual({ rest_under_h: 6.5, ease_means: MORNING_DEFAULTS.ease_means, from: "default" });
    expect(morningCall("2026-12-08", h, none)).toMatchObject({ call: "go", from: "default" });
    const card = briefText("2026-12-08", [], morningCall("2026-12-08", h, none));
    expect(card).toContain("The plan sets no morning rules, so the defaults stand (6.5 h of sleep).");
    expect(briefText("2026-12-08", [], c)).toContain("Rule: two nights under 7 h (the plan's rule).");
    expect(morningRules(null).from).toBe("default");
  });

  test("eight post-marathon nights of UNBALANCED with HRV inside the balanced band give go, not ease (P11, D4)", () => {
    // The shape of 2026-11-28 to 12-06: Garmin says UNBALANCED night after night while each night's HRV sits inside its own band.
    const rows: Array<[string, number, number, number, number, string]> = ["11-29", "11-30", "12-01", "12-02", "12-03", "12-04", "12-05", "12-06"].map((md, i) => [`2026-${md}`, 7.2, 64 + i, 60, 84, "UNBALANCED"]);
    const h = nights(rows);
    for (const [d] of rows) {
      const c = morningCall(d, h, morningRules(null));
      expect([d, c.call, c.rule]).toEqual([d, "go", "none fired"]);
    }
    expect(morningCall("2026-12-06", h).why).toBe("Sleep 7.2 h, HRV 71 inside its balanced range (60 to 84). Train as planned.");
  });

  test("a LOW night following a LOW night gives ease; one LOW night inside the band does not; HRV under the band eases on its own (D4)", () => {
    const two = morningCall("2026-12-08", nights([["2026-12-07", 7.4, 62, 60, 84, "LOW"], ["2026-12-08", 7.3, 61, 60, 84, "LOW"]]));
    expect(two).toMatchObject({ call: "ease", rule: "HRV status LOW two nights running (D4)" });
    expect(two.why).toBe("HRV status LOW two nights running (HRV 61). Ease off today.");
    expect(morningCall("2026-12-08", nights([["2026-12-07", 7.4, 70, 60, 84, "BALANCED"], ["2026-12-08", 7.3, 61, 60, 84, "LOW"]])).call).toBe("go");
    const under = morningCall("2026-12-08", nights([["2026-12-07", 7.4, 70, 60, 84, "BALANCED"], ["2026-12-08", 7.3, 55, 60, 84, "BALANCED"]]));
    expect(under).toMatchObject({ call: "ease", rule: "HRV below its balanced band (D4)" });
    expect(under.why).toBe("HRV 55 is under its balanced range (60 to 84) for last night. Ease off today.");
    // Rest outranks ease: two short nights with HRV under the band is still rest.
    expect(morningCall("2026-12-08", nights([["2026-12-07", 5.5, 50, 60, 84, "LOW"], ["2026-12-08", 6.0, 50, 60, 84, "LOW"]])).call).toBe("rest");
  });

  test("the card names the key sessions, what ease means for them, the week so far and the days to race (ISC-125)", () => {
    const plan = planWith({ rest_if_two_nights_under_h: 6.5, ease_if_hrv_status: ["LOW", "UNBALANCED"], ease_means: "any quality session becomes easy at the same duration; a long session is cut by a third" });
    const rules = morningRules(plan);
    const c = morningCall("2026-12-08", nights([["2026-12-07", 7.4, 70, 60, 84, "BALANCED"], ["2026-12-08", 7.3, 55, 60, 84, "BALANCED"]]), rules);
    const card = briefText("2026-12-08", plan.sessions, c, { ease_means: rules.ease_means, week: { planned_h: 10.4, done_h: 3.2 }, race: { name: "IRONMAN Maryland", day: "2027-09-18", days_to_go: 284 } });
    expect(card).toBe([
      "**Today, 2026-12-08.** Ease off today.",
      "",
      "06:15 Swim: 1,200 yd (key)\n18:30 Ride 45 min steady",
      "",
      "HRV 55 is under its balanced range (60 to 84) for last night. Ease off today.",
      "",
      "For today's sessions, ease means: any quality session becomes easy at the same duration; a long session is cut by a third.",
      "",
      "This week: 3.2 h done of 10.4 h planned. 284 days to IRONMAN Maryland.",
      "",
      "Rule: HRV below its balanced band (D4).",
    ].join("\n"));
    // Go says nothing about easing, and race day says so.
    const go = briefText("2026-12-08", plan.sessions, morningCall("2026-12-08", nights([["2026-12-08", 7.3, 70, 60, 84, "BALANCED"]]), rules), { ease_means: rules.ease_means, race: { name: "IRONMAN Maryland", day: "2026-12-08", days_to_go: 0 } });
    expect(go).not.toContain("ease means");
    expect(go).toContain("Race day: IRONMAN Maryland.");
  });
});

describe("training through the door", () => {
  function door() {
    const d = dir(), plans = join(d, "plan"); mkdirSync(plans);
    const HOST = "hub.test:8443", ORIGIN = "https://hub.test:8443";
    const dr = createDoor({ stateDir: d, principalLogin: "max@example.com", allowedHosts: [HOST], allowedOrigins: [ORIGIN], identify: async () => "max@example.com", isLocal: () => false, run: async () => ({ ok: true, text: "x" }), log: () => {}, training: { planDir: plans, healthFile: join(d, "health.json"), tz: "America/New_York", briefHour: 5 } });
    const call = (path: string, init: RequestInit = {}) => { const h = new Headers(init.headers); h.set("host", HOST); return dr.handle(new Request(`https://${HOST}${path}`, { ...init, headers: h }), "100.64.0.9"); };
    const post = (path: string, body: unknown) => call(path, { method: "POST", headers: { "content-type": "application/json", "x-hub-token": dr.thread.state.token, origin: ORIGIN }, body: JSON.stringify(body) });
    return { dr, d, plans, call, post };
  }
  test("log from one device, read from another; a bad entry is refused in words; no plan and no Garmin still answers (ISC-119, ISC-124)", async () => {
    const t = door();
    const empty = await (await t.call("/training?date=2026-12-08")).json();
    expect(empty).toMatchObject({ date: "2026-12-08", sessions: [], last_night: null, has_plan: false, health_age_s: null, call: { call: "nodata" }, plan_files: [], plan_skipped: [] });
    expect((await t.post("/training/log", { kind: "weight", lb: 236, date: "2026-11-20", device: "iphone" })).status).toBe(200);
    const after = await (await t.post("/training/log", { kind: "lift", exercise: "Squat", lb: 185, reps: 5, sets: 3, date: "2026-11-20", device: "iphone" })).json();
    expect(after.logged.map((e: { kind: string }) => e.kind)).toEqual(["weight", "lift"]);
    const other = await (await t.call("/training?date=2026-11-20")).json();
    expect(other.logged).toEqual(after.logged);
    const bad = await t.post("/training/log", { kind: "weight", lb: 9000 });
    expect(bad.status).toBe(400); expect((await bad.json()).error.message).toMatch(/between 80 and 500/);
    const gone = await (await t.post("/training/remove", { id: after.logged[1].id, date: "2026-11-20", device: "mac" })).json();
    expect(gone.logged).toHaveLength(1);
    expect((await t.post("/training/remove", { id: 999 })).status).toBe(404);
    expect((await t.call("/training/log", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).status).toBe(403);
  });
  test("V1 Undo after Done or Skip, as the app sends it, removes the mark: the log holds each mark and its removal and nothing else (R7)", async () => {
    const t = door();
    writePlan(t.plans, "plan-2026-12-07.json", { sessions: [S("am", "2026-12-08", "06:15", "swim", "Swim: 1,200 yd", { yards: 1200 }), S("pm", "2026-12-08", "18:30", "bike", "Ride 45 min easy", { minutes: 45 })] });
    const view = async () => App.asTraining(await (await t.call("/training?date=2026-12-08")).json());
    const session = async (src: string) => (await view()).sessions.find((s) => s.source === src)!;
    for (const [src, label] of [["am", "Done"], ["pm", "Skip"]] as const) {
      const before = await session(src);
      expect(before).toMatchObject({ mark: "planned", mark_id: null, rev: 1 });
      // The app's own button: Done or Skip sets the mark.
      const act = App.sessionActs(before).find((a) => a.label === label)!;
      expect("mark" in act).toBe(true);
      if (!("mark" in act)) return;
      expect((await t.post("/training/session", { source: src, rev: before.rev, op: "mark", mark: act.mark, device: "mac-x" })).status).toBe(200);
      const marked = await session(src);
      expect(marked.mark).toBe(act.mark);
      expect(marked.mark_id).toBeGreaterThan(0);
      // Then Undo, which names the event that set the mark and the session's rev.
      const undo = App.sessionActs(marked);
      expect(undo).toEqual([{ label: "Undo", remove: marked.mark_id! }]);
      const u = undo[0]!;
      if (!("remove" in u)) return;
      const res = await t.post("/training/remove", App.undoBody(marked, u.remove, "2026-12-08", "mac-x"));
      expect(res.status).toBe(200);
      const back = App.asTraining(await res.json()).sessions.find((s) => s.source === src)!;
      expect(back).toMatchObject({ mark: "planned", mark_id: null, state: "planned" });
      expect(App.sessionActs(back).map((a) => a.label)).toEqual(["Done", "Skip"]);
    }
    const rows = readFileSync(join(t.d, "training.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { ev: string; id: number; cmd?: { mark?: string } });
    expect(rows.map((r) => r.ev)).toEqual(["session", "remove", "session", "remove"]);
    expect(rows.map((r) => r.cmd?.mark ?? null)).toEqual(["done", null, "skipped", null]);
    expect(rows[1]!.id).toBe(rows[0]!.id);
    expect(rows[3]!.id).toBe(rows[2]!.id);
    // An Undo made against an old rev (another device changed the session since) is refused with the session as it stands.
    const fresh = await session("am");
    await t.post("/training/session", { source: "am", rev: fresh.rev, op: "mark", mark: "done" });
    const done = await session("am");
    await t.post("/training/session", { source: "am", rev: done.rev, op: "note", text: "Lane 4" });
    const stale = await t.post("/training/remove", App.undoBody(done, done.mark_id!, "2026-12-08", "mac-x"));
    expect(stale.status).toBe(409);
    expect((await session("am")).mark).toBe("done");
    t.dr.close();
  });
  test("the hub never writes the plan: every training route against a read-only plan folder, every change a row in his log (P13)", async () => {
    const t = door();
    writePlan(t.plans, "plan-2026-12-07.json", { sessions: [S("am", "2026-12-08", "06:15", "swim", "Swim: 1,200 yd", { yards: 1200 }), S("lift", "2026-12-08", "17:30", "lift", "Lift A", { minutes: 60 })] });
    writePlan(t.plans, "plan-ironman-maryland.json", season());
    const snap = () => readdirSync(t.plans).sort().map((n) => { const p = join(t.plans, n), s = statSync(p); return `${n}:${s.size}:${s.mtimeMs}:${readFileSync(p, "utf8").length}`; });
    const before = snap();
    for (const n of readdirSync(t.plans)) chmodSync(join(t.plans, n), 0o444);
    chmodSync(t.plans, 0o555);
    try {
      const ok = async (r: Promise<Response>) => { const res = await r; expect(res.status).toBe(200); return res.json(); };
      await ok(t.call("/training?date=2026-12-08"));
      await ok(t.call("/training/season"));
      await ok(t.post("/training/health", { days: [day("2026-12-08", { sleep_duration_h: 7, activities: [act("lap_swimming", 1097.28, 1500)] })] }));
      const w = await ok(t.post("/training/log", { kind: "weight", lb: 236, date: "2026-12-08" }));
      await ok(t.post("/training/log", { kind: "activity", sport: "run", minutes: 30, miles: 3, date: "2026-12-08" }));
      await ok(t.post("/training/session", { source: "am", rev: 1, op: "mark", mark: "done" }));
      await ok(t.post("/training/session", { source: "am", rev: 2, op: "note", text: "Lane 4" }));
      await ok(t.post("/training/session", { source: "am", rev: 3, op: "link", link: [] }));
      await ok(t.post("/training/session", { source: "am", rev: 4, op: "move", day: "2026-12-09", start: "06:30" }));
      const s = await ok(t.post("/training/session", { source: "lift", rev: 1, op: "set", exercise: "Squat", lb: 185, reps: 5, done: true }));
      await ok(t.post("/training/session", { op: "add", key: "extra-1", day: "2026-12-10", sport: "other", title: "Yoga 30 min" }));
      await ok(t.post("/training/remove", { id: s.sessions.find((x: { source: string }) => x.source === "lift").sets[0].id, rev: 2 }));
      await ok(t.post("/training/remove", { id: w.logged[0].id }));
      expect(t.dr.tickBrief(new Date("2026-12-08T11:00:00Z"))).toBe(true);
    } finally {
      chmodSync(t.plans, 0o755);
      for (const n of readdirSync(t.plans)) chmodSync(join(t.plans, n), 0o644);
    }
    expect(snap()).toEqual(before);
    // Every change is a row in his log: 2 entries, 7 session events, 2 removals.
    const rows = readFileSync(join(t.d, "training.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l).ev);
    expect(rows).toEqual(["add", "add", "session", "session", "session", "session", "session", "session", "remove", "remove"]);
    t.dr.close();
  });
  test("the season through the door: one row per plan week, the blocks and the race", async () => {
    const t = door();
    writePlan(t.plans, "plan-ironman-maryland.json", season());
    const r = await t.call("/training/season");
    expect(r.status).toBe(200);
    const s = await r.json();
    expect(s.rows.map((x: { week: number }) => x.week)).toEqual([1, 2, 3, 4, 5]);
    expect(s.race).toMatchObject({ name: "IRONMAN Maryland", day: "2027-09-18" });
    expect(s.blocks[0]).toMatchObject({ block: "base1", weeks: [1, 4] });
    expect(s.plan).toMatchObject({ id: "im-maryland-2027", written: "2026-12-07" });
    const off = createDoor({ stateDir: dir(), principalLogin: "max@example.com", allowedHosts: ["hub.test:8443"], allowedOrigins: [], identify: async () => "max@example.com", isLocal: () => false, run: async () => ({ ok: true, text: "x" }), log: () => {} });
    expect((await off.handle(new Request("https://hub.test:8443/training/season", { headers: { host: "hub.test:8443" } }), "100.64.0.9")).status).toBe(503);
    off.close(); t.dr.close();
  });
  test("stored readings survive a read: sleep, HRV, resting HR, VO2 max and each activity's start, distance, duration and load (P1)", async () => {
    const t = door();
    const raw = { day: "2026-12-08", metrics: { sleep_duration_h: 7.4, garmin_sleep_score: 82, avg_sleep_hrv: 70, hrv_weekly_avg: 72, hrv_status: "BALANCED", resting_hr: 50, body_battery_max: 88, weight_kg: 104, vo2_max: 50,
      activities: [{ type: "running", name: "Morning run", start_local: "2026-12-08 06:00:00", distance_m: 8000, duration_s: 2700, moving_s: 2650, avg_hr: 150, training_load: 80 }] } };
    expect(await (await t.post("/training/health", { days: [raw] })).json()).toEqual({ days: 1, kept: 1 });
    const back = readHealth(join(t.d, "health.json"))!.days[0]!;
    expect(back).toEqual(compactDay("2026-12-08", raw)!);
    expect(back).toMatchObject({ sleep_h: 7.4, sleep_score: 82, hrv: 70, hrv_week: 72, rhr: 50, bb_max: 88, vo2: 50, weight_kg: 104 });
    expect(back.activities[0]).toMatchObject({ start: "2026-12-08 06:00:00", dist_m: 8000, dur_s: 2700, moving_s: 2650, avg_hr: 150, load: 80 });
    // And through the view: last night's numbers show, and the run counts in the week.
    const v = await (await t.call("/training?date=2026-12-08")).json();
    expect(v.last_night).toMatchObject({ sleep_h: 7.4, hrv: 70, rhr: 50 });
    t.dr.close();
  });
  test("a push merges by day and keeps older days: a pushed day replaces its day, the newest 400 days are kept (step 6)", async () => {
    const t = door();
    const raw = (d: string, sleep: number) => day(d, { sleep_duration_h: sleep, avg_sleep_hrv: 70 });
    const plus = (d: string, n: number) => { const x = new Date(`${d}T12:00:00Z`); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
    expect(await (await t.post("/training/health", { days: [raw("2026-12-01", 7), raw("2026-12-02", 7.1), raw("2026-12-03", 7.2)] })).json()).toEqual({ days: 3, kept: 3 });
    // The next push carries 12-03 again (newer numbers) and a new day: 12-01 and 12-02 stay.
    expect(await (await t.post("/training/health", { days: [raw("2026-12-03", 6), raw("2026-12-04", 8)] })).json()).toEqual({ days: 2, kept: 4 });
    const file = join(t.d, "health.json");
    expect(readHealth(file)!.days.map((d) => [d.day, d.sleep_h])).toEqual([["2026-12-01", 7], ["2026-12-02", 7.1], ["2026-12-03", 6], ["2026-12-04", 8]]);
    // 400 days ending 2026-12-05 overlap the four stored ones: 400 kept. One more day pushes the oldest out.
    await t.post("/training/health", { days: Array.from({ length: 400 }, (_, i) => raw(plus("2025-11-01", i), 6.5)) });
    expect(await (await t.post("/training/health", { days: [raw("2026-12-06", 7.7)] })).json()).toEqual({ days: 1, kept: 400 });
    const kept = readHealth(file)!.days;
    expect([kept.length, kept[0]!.day, kept.at(-1)!.day, kept.at(-1)!.sleep_h]).toEqual([400, "2025-11-02", "2026-12-06", 7.7]);
    t.dr.close();
  });
  test("the Mac's compacted days are checked as compacted days at the door: readings survive, anything else is dropped (step 6, ISC-122)", async () => {
    const t = door();
    const c = compactDay("2026-12-08", day("2026-12-08", { sleep_duration_h: 7.4, avg_sleep_hrv: 66, hrv_balanced_low: 60, hrv_balanced_high: 84, hrv_status: "BALANCED", resting_hr: 45, activities: [act("running", 8046.72, 2700)] }))!;
    const smuggled = { ...c, notes: "private", conditions: ["x"], activities: [{ ...c.activities[0], raw: { secret: 1 } }] };
    expect(await (await t.post("/training/health", { compact: true, days: [smuggled, { day: "nope" }] })).json()).toEqual({ days: 1, kept: 1 });
    const back = readHealth(join(t.d, "health.json"))!.days;
    expect(back).toEqual([c]);
    expect(readFileSync(join(t.d, "health.json"), "utf8")).not.toMatch(/private|conditions|secret/);
    t.dr.close();
  });
  test("the Mac's Garmin push is cut down again at the door, and the morning card appears once a day after the hour", async () => {
    const t = door();
    writePlan(t.plans, "plan-2026-12-07.json", { sessions: [S("am", "2026-12-08", "06:15", "swim", "Swim: 1,200 yd", { yards: 1200 }), S("pm", "2026-12-08", "18:30", "bike", "Ride 45 min easy", { minutes: 45 })] });
    const pushed = await (await t.post("/training/health", { days: [day("2026-12-07", { sleep_duration_h: 7.5, hrv_status: "BALANCED", notes: "private" }), { day: "2026-12-08", metrics: { sleep_duration_h: 7.1, hrv_status: "LOW", avg_sleep_hrv: 58, medications: ["m"], activities: [act("running", 1609.344, 540)] } }, { nonsense: true }] })).json();
    expect(pushed).toEqual({ days: 2, kept: 2 });
    const file = readFileSync(join(t.d, "health.json"), "utf8");
    expect(file).not.toMatch(/private|medications/);
    // The readings come back as they were stored, not just the right number of days.
    expect(readHealth(join(t.d, "health.json"))!.days).toEqual([
      { day: "2026-12-07", sleep_h: 7.5, hrv_status: "BALANCED", activities: [] },
      { day: "2026-12-08", sleep_h: 7.1, hrv: 58, hrv_status: "LOW", activities: [{ type: "running", name: "running", start: "2026-12-08 06:20:00", dist_m: 1609, dur_s: 600, moving_s: 540, avg_hr: 140, load: 56 }] }]);
    expect(t.dr.tickBrief(new Date("2026-12-08T09:30:00Z"))).toBe(false); // 4:30 in New York: too early
    expect(t.dr.tickBrief(new Date("2026-12-08T10:05:00Z"))).toBe(true);
    expect(t.dr.tickBrief(new Date("2026-12-08T15:00:00Z"))).toBe(false); // once a day
    const items = t.dr.feed.list();
    expect(items).toHaveLength(1); expect(items[0]!.kind).toBe("brief");
    const row = t.dr.thread.rows.find((r) => r.id === items[0]!.row_id)!;
    // One LOW night with no balanced band to measure it against is not enough to ease (D4).
    expect(row.text).toContain("Go as planned."); expect(row.text).toContain("06:15 Swim: 1,200 yd");
    expect(t.dr.tickBrief(new Date("2026-12-09T10:05:00Z"))).toBe(false); // no plan and no reading for the 9th: nothing to say
    t.dr.close();
  });
  test("no Garmin reading still posts today's sessions with 'No reading yet', with the week, the race and the plan's own rules (step 7)", async () => {
    const t = door();
    const s = season();
    writePlan(t.plans, "plan-ironman-maryland.json", s);
    const today = s.sessions.filter((x: { day: string }) => x.day === "2026-12-08");
    expect(today.length).toBeGreaterThan(0);
    expect(t.dr.tickBrief(new Date("2026-12-08T10:05:00Z"))).toBe(true);
    const text = t.dr.thread.rows.find((r) => r.id === t.dr.feed.list()[0]!.row_id)!.text;
    expect(text).toContain("**Today, 2026-12-08.** No reading yet.");
    for (const x of today) expect(text).toContain(x.title);
    expect(text).toContain("No sleep or HRV reading for last night yet.");
    expect(text).toMatch(/This week: 0 h done of [\d.]+ h planned\. 284 days to IRONMAN Maryland\./);
    // V4: no rule was weighed, so the card has no rule line and nothing reads "none:".
    expect(text).not.toContain("Rule:");
    expect(text).not.toContain("none:");
    // The view's call says the same, from the same rules.
    const v = await (await t.call("/training?date=2026-12-08")).json();
    expect(v.call).toMatchObject({ call: "nodata", from: "plan" });
    t.dr.close();
  });
});
