/**
 * training-match.test.ts: sessions with state (F10, build brief step 3).
 *
 * The matching and lift cases are ported from maxharar.com lib/health/training/training.test.ts (origin/main,
 * 2026-12-06), keyed by plan source instead of the site's session id. The rest is the hub's own: revs across
 * devices, multisport on race day, and removal that keeps both rows.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDoor } from "../door/door";
import { readPlan, TrainingLog } from "../door/training";
import { e1rm, exerciseHistory, lastPerformance, legsOf, matchSessions, prefill, sportOf, topSet, workoutsOf, type MatchSession, type Workout } from "../door/training-match";
import { checkCommand, decide, foldSessions } from "../door/training-sessions";

// All numbers here are invented. Nothing in this file is a real reading.
let seq = 0;
const id = () => `id${String(++seq).padStart(6, "0")}`;
function session(over: Partial<MatchSession> = {}): MatchSession {
  return { source: id(), day: "2026-12-07", start: null, sport: "run", plan: { minutes: null }, mark: "planned", link: null, sets: [], ...over };
}
function workout(over: Partial<Workout> = {}): Workout {
  return { id: id(), day: "2026-12-07", start: null, sport: "run", kind: "running", name: "", minutes: 30, miles: 3, yards: null, avg_hr: 140, load: 50, by: "garmin", ...over };
}
const set = (lb: number | null, reps: number | null, done = true, exercise = "Squat") => ({ id: ++seq, exercise, lb, reps, secs: null as number | null, done });
const lifting = (day: string, sets: Array<ReturnType<typeof set>>) => ({ source: id(), day, title: "Lift A", sets });
const S = (source: string, d: string, start: string | null, sport: string, title: string, plan: { miles?: number; yards?: number; minutes?: number } = {}) =>
  ({ source, day: d, start, sport, title, plan: { miles: null, yards: null, minutes: null, ...plan }, detail: "", template: null });
const tmp = () => mkdtempSync(join(tmpdir(), "hub-match-"));

describe("lift numbers: one-rep max estimate", () => {
  test("Epley for 2 to 12 reps, the load itself for a single", () => {
    expect(e1rm(200, 1)).toBe(200);
    expect(e1rm(200, 5)).toBe(233.3);
    expect(e1rm(100, 10)).toBe(133.3);
    expect(e1rm(100, 12)).toBe(140);
  });
  test("no estimate past 12 reps, without a load, or with nothing done", () => {
    expect(e1rm(100, 13)).toBeNull();
    expect(e1rm(null, 5)).toBeNull();
    expect(e1rm(0, 5)).toBeNull();
    expect(e1rm(100, 0)).toBeNull();
    expect(e1rm(100, null)).toBeNull();
  });
});

describe("lift numbers: top set and history", () => {
  test("heaviest performed set wins, more reps breaks a tie, undone sets do not count", () => {
    const top = topSet([set(100, 5), set(110, 3), set(110, 4), set(150, 5, false)]);
    expect(top?.lb).toBe(110);
    expect(top?.reps).toBe(4);
    expect(topSet([set(150, 5, false)])).toBeNull();
  });

  test("history is per exercise (case and spacing ignored), oldest first, with the best estimate of the day", () => {
    const a = lifting("2026-12-01", [set(100, 5), set(105, 5, true, "squat ")]);
    const b = lifting("2026-11-24", [set(95, 5, true, "SQUAT")]);
    const c = lifting("2026-12-03", [set(80, 5, true, "Bench press")]);
    const h = exerciseHistory([a, b, c], "Squat");
    expect(h.map((e) => e.day)).toEqual(["2026-11-24", "2026-12-01"]);
    expect(h[1]!.top.lb).toBe(105);
    expect(h[1]!.e1rm).toBe(122.5);
    expect(h[1]!.volume).toBe(1025);
    expect(lastPerformance([a, b, c], "Squat", { source: "other", day: "2026-12-08" })?.day).toBe("2026-12-01");
    expect(lastPerformance([a, b, c], "Squat", { source: a.source, day: a.day })?.day).toBe("2026-11-24");
  });

  test("a template pre-fills targets at the last top set, nothing ticked", () => {
    const done = [lifting("2026-12-01", [set(100, 5)])];
    const t = { items: [{ name: "Squat", measure: "reps", sets: 3, reps: 5, secs: null }, { name: "Plank", measure: "secs", sets: 2, reps: null, secs: 45 }] };
    const lifts = prefill(t, done, { source: "new", day: "2026-12-08" });
    expect(lifts).toHaveLength(2);
    expect(lifts[0]!.sets.map((s) => [s.reps, s.lb, s.done])).toEqual([[5, 100, false], [5, 100, false], [5, 100, false]]);
    expect(lifts[1]!.sets.map((s) => [s.secs, s.lb])).toEqual([[45, null], [45, null]]);
  });
});

describe("planned against done", () => {
  const today = "2026-12-08";

  test("a run matches the run that day; a ride does not", () => {
    const s = session();
    const run = workout();
    const ride = workout({ sport: "bike", kind: "cycling" });
    const { bySession, unplanned } = matchSessions([s], [ride, run], today);
    expect(bySession.get(s.source)).toMatchObject({ state: "done", by: "garmin", partial: false });
    expect(bySession.get(s.source)!.workouts.map((w) => w.id)).toEqual([run.id]);
    expect(unplanned.map((w) => w.id)).toEqual([ride.id]);
  });

  test("two runs on one day pair by start time", () => {
    const am = session({ start: "06:00" });
    const pm = session({ start: "18:30" });
    const wPm = workout({ start: "18:41" });
    const wAm = workout({ start: "06:12" });
    const { bySession } = matchSessions([pm, am], [wPm, wAm], today);
    expect(bySession.get(am.source)!.workouts[0]!.id).toBe(wAm.id);
    expect(bySession.get(pm.source)!.workouts[0]!.id).toBe(wPm.id);
  });

  test("without start times the closest duration to the plan wins", () => {
    const s = session({ plan: { minutes: 45 } });
    const short = workout({ minutes: 20 }), right = workout({ minutes: 47 });
    expect(matchSessions([s], [short, right], today).bySession.get(s.source)!.workouts[0]!.id).toBe(right.id);
  });

  test("a brick takes a ride and a run, and says when only one happened", () => {
    const brick = session({ sport: "brick" });
    const ride = workout({ sport: "bike", kind: "cycling", minutes: 90 });
    const run = workout({ minutes: 15 });
    expect(matchSessions([brick], [ride, run], today).bySession.get(brick.source)).toMatchObject({ state: "done", partial: false });
    expect(matchSessions([brick], [ride], today).bySession.get(brick.source)).toMatchObject({ state: "done", partial: true });
  });

  test("a hand link wins, and an empty link means none", () => {
    const s = session();
    const other = session({ day: "2026-12-06" });
    const a = workout();
    const b = workout({ day: "2026-12-06" });
    const r = matchSessions([{ ...s, link: [b.id] }, other], [a, b], today);
    expect(r.bySession.get(s.source)!.workouts.map((w) => w.id)).toEqual([b.id]);
    expect(r.bySession.get(other.source)!.state).toBe("missed");
    expect(r.unplanned.map((w) => w.id)).toEqual([a.id]);
    expect(matchSessions([{ ...s, link: [] }], [a], today).bySession.get(s.source)!.state).toBe("missed");
  });

  test("missed only once the day is over; skipped, marked and logged sessions say so", () => {
    const past = session({ day: "2026-12-07" });
    const now = session({ day: today });
    const skipped = session({ mark: "skipped" });
    const marked = session({ mark: "done" });
    const lifted = session({ sport: "lift", sets: [{ done: true }] });
    const r = matchSessions([past, now, skipped, marked, lifted], [], today).bySession;
    expect(r.get(past.source)!.state).toBe("missed");
    expect(r.get(now.source)!.state).toBe("planned");
    expect(r.get(skipped.source)!.state).toBe("skipped");
    expect(r.get(marked.source)).toMatchObject({ state: "done", by: "mark" });
    expect(r.get(lifted.source)).toMatchObject({ state: "done", by: "log" });
  });

  test("a skipped session leaves its workout unplanned", () => {
    const s = session({ mark: "skipped" });
    expect(matchSessions([s], [workout()], today).unplanned).toHaveLength(1);
  });

  test("a swim he logged by hand satisfies the swim, and says so", () => {
    const s = session({ sport: "swim" });
    const w = workout({ sport: "swim", kind: "by hand", by: "hand", miles: null, yards: 1200 });
    expect(matchSessions([s], [w], today).bySession.get(s.source)).toMatchObject({ state: "done", by: "hand" });
  });
});

describe("race day", () => {
  const RACE = "2027-09-18";
  const legs = () => [session({ day: RACE, start: "07:00", sport: "swim" }), session({ day: RACE, start: "08:45", sport: "bike" }), session({ day: RACE, start: "16:00", sport: "run" })];

  test("a multisport activity satisfies the race-day legs", () => {
    const [swim, bike, run] = legs();
    const tri = workout({ day: RACE, start: "06:55", sport: "multi", kind: "multi_sport", minutes: 780, miles: 140.6 });
    const r = matchSessions([swim!, bike!, run!], [tri], RACE);
    for (const s of [swim!, bike!, run!]) expect(r.bySession.get(s.source)).toMatchObject({ state: "done", by: "garmin", partial: false, workouts: [tri] });
    expect(r.unplanned).toEqual([]);
  });

  test("when the legs also arrive as their own activities, each leg takes its own and the multisport one is not counted again", () => {
    const [swim, bike, run] = legs();
    const at = (start: string, type: string, dist_m: number, minutes: number) => ({ type, name: type, start: `${RACE} ${start}:00`, dist_m, dur_s: minutes * 60, moving_s: minutes * 60 });
    const all = workoutsOf([{ day: RACE, activities: [at("06:55", "multi_sport", 226_000, 780), at("06:55", "open_water_swimming", 3_900, 80), at("08:30", "cycling", 180_000, 400), at("15:40", "running", 42_195, 290)] }], []);
    expect(all.map((w) => w.sport)).toEqual(["multi", "swim", "bike", "run"]);
    expect(sportOf("triathlon")).toBe("multi");
    const multi = all.find((w) => w.sport === "multi")!;
    expect(legsOf(multi, all).map((w) => w.sport)).toEqual(["swim", "bike", "run"]);
    const r = matchSessions([swim!, bike!, run!], all, RACE);
    expect([swim!, bike!, run!].map((s) => r.bySession.get(s.source)!.workouts[0]!.sport)).toEqual(["swim", "bike", "run"]);
    expect(r.unplanned).toEqual([]);
  });
});

describe("sessions across devices", () => {
  const plan = () => { const d = tmp(); writeFileSync(join(d, "plan-2026-12-07.json"), JSON.stringify({ sessions: [S("am", "2026-12-08", "06:15", "swim", "Swim: 1,200 yd", { yards: 1200 }), S("lift", "2026-12-08", "17:30", "lift", "Lift A", { minutes: 60 })] })); return readPlan(d).sessions; };

  test("a stale rev is refused with the current session", () => {
    const log = new TrainingLog(tmp());
    const one = checkCommand({ source: "am", rev: 1, op: "note", text: "Lane 4 was free" });
    expect(one.ok).toBe(true);
    if (!one.ok) return;
    const d1 = decide(foldSessions(plan(), log.sessionEvents()), one);
    expect(d1).toMatchObject({ ok: true, day: "2026-12-08" });
    if (d1.ok && d1.write) log.addEvent(d1.write.source, d1.write.cmd, "iphone");
    const now = foldSessions(plan(), log.sessionEvents()).get("am")!;
    expect(now).toMatchObject({ rev: 2, note: "Lane 4 was free", mark: "planned" });
    // A second device, still on rev 1, tries to skip it.
    const two = checkCommand({ source: "am", rev: 1, op: "mark", mark: "skipped" });
    if (!two.ok) throw new Error(two.why);
    const d2 = decide(foldSessions(plan(), log.sessionEvents()), two);
    expect(d2).toMatchObject({ ok: false, code: "conflict", session: { source: "am", rev: 2, note: "Lane 4 was free", mark: "planned" } });
    // On the current rev it lands.
    const three = checkCommand({ source: "am", rev: 2, op: "mark", mark: "skipped" });
    if (!three.ok) throw new Error(three.why);
    const d3 = decide(foldSessions(plan(), log.sessionEvents()), three);
    if (!d3.ok || !d3.write) throw new Error("refused");
    log.addEvent(d3.write.source, d3.write.cmd, "mac");
    expect(foldSessions(plan(), log.sessionEvents()).get("am")).toMatchObject({ rev: 3, mark: "skipped", note: "Lane 4 was free" });
    // The log is read back the same by a fresh reader (a restart).
    expect(foldSessions(plan(), new TrainingLog(log.dir).sessionEvents()).get("am")).toMatchObject({ rev: 3, mark: "skipped" });
  });

  test("the season's own fields survive the fold: a key session stays key after a note", () => {
    const d = tmp();
    writeFileSync(join(d, "plan-ironman-maryland.json"), readFileSync(join(import.meta.dir, "fixtures", "season-wk1-5.json"), "utf8"));
    const log = new TrainingLog(tmp());
    log.addEvent("im27:2026-12-19:brick", { op: "note", text: "Windy" }, "iphone");
    const s = foldSessions(readPlan(d).sessions, log.sessionEvents()).get("im27:2026-12-19:brick")!;
    expect(s).toMatchObject({ key: true, week: 2, block: "base1", intensity: "steady", note: "Windy", rev: 2, client_key: null });
  });

  test("a bad command is refused in words, and a session not in the plan is not found", () => {
    const why = (raw: unknown) => { const c = checkCommand(raw); return c.ok ? "" : c.why; };
    expect(why({ source: "am", rev: 1, op: "fly" })).toMatch(/mark, note, link, move, set or add/);
    expect(why({ source: "am", op: "note", text: "x" })).toMatch(/rev/);
    expect(why({ source: "am", rev: 1, op: "mark", mark: "maybe" })).toMatch(/planned, done or skipped/);
    expect(why({ source: "am", rev: 1, op: "note", text: "x".repeat(2_001) })).toMatch(/2,000/);
    expect(why({ source: "am", rev: 1, op: "link", link: ["a", "b", "c", "d", "e"] })).toMatch(/4/);
    expect(why({ source: "am", rev: 1, op: "move", day: "2026-02-30" })).toMatch(/calendar day/);
    expect(why({ source: "am", rev: 1, op: "move", day: "2026-12-09", start: "25:00" })).toMatch(/HH:MM/);
    expect(why({ source: "lift", rev: 1, op: "set", exercise: "Squat", lb: 185, reps: -1 })).toMatch(/reps/);
    expect(why({ source: "lift", rev: 1, op: "set", exercise: "", lb: 185, reps: 5 })).toMatch(/exercise/);
    expect(why({ op: "add", day: "2026-12-09", sport: "run", title: "x".repeat(81) })).toMatch(/80/);
    expect(why({ op: "add", day: "2026-12-09", sport: "yoga", title: "Flow" })).toMatch(/sport/);
    const c = checkCommand({ source: "gone", rev: 1, op: "mark", mark: "done" });
    if (!c.ok) throw new Error(c.why);
    expect(decide(foldSessions(plan(), []), c)).toMatchObject({ ok: false, code: "not_found" });
  });
});

describe("sessions through the door", () => {
  function door() {
    const d = tmp(), plans = join(d, "plan"); mkdirSync(plans);
    const HOST = "hub.test:8443", ORIGIN = "https://hub.test:8443";
    const dr = createDoor({ stateDir: d, principalLogin: "max@example.com", allowedHosts: [HOST], allowedOrigins: [ORIGIN], identify: async () => "max@example.com", isLocal: () => false, run: async () => ({ ok: true, text: "x" }), log: () => {}, training: { planDir: plans, healthFile: join(d, "health.json"), tz: "America/New_York", briefHour: 5 } });
    const call = (path: string, init: RequestInit = {}) => { const h = new Headers(init.headers); h.set("host", HOST); return dr.handle(new Request(`https://${HOST}${path}`, { ...init, headers: h }), "100.64.0.9"); };
    const post = (path: string, body: unknown) => call(path, { method: "POST", headers: { "content-type": "application/json", "x-hub-token": dr.thread.state.token, origin: ORIGIN }, body: JSON.stringify(body) });
    const planFile = join(plans, "plan-2026-12-07.json");
    writeFileSync(planFile, JSON.stringify({ sessions: [S("am", "2026-12-08", "06:15", "swim", "Swim: 1,200 yd", { yards: 1200 }), S("lift", "2026-12-08", "17:30", "lift", "Lift A", { minutes: 60 })] }));
    return { dr, d, call, post, planFile };
  }
  const find = (v: { sessions: Array<{ source: string }> }, source: string) => v.sessions.find((s) => s.source === source) as unknown as Record<string, unknown> & { rev: number; sets: Array<{ id: number }> };

  test("two devices: the second, on a stale rev, gets 409 and the session as it now stands; the plan file is never written", async () => {
    const t = door(), before = readFileSync(t.planFile, "utf8");
    const a = await t.post("/training/session", { source: "am", rev: 1, op: "note", text: "Lane 4 was free", device: "iphone" });
    expect(a.status).toBe(200);
    const va = await a.json();
    expect(va.date).toBe("2026-12-08");
    expect(find(va, "am")).toMatchObject({ rev: 2, note: "Lane 4 was free" });
    const b = await t.post("/training/session", { source: "am", rev: 1, op: "mark", mark: "skipped", device: "mac" });
    expect(b.status).toBe(409);
    const vb = await b.json();
    expect(vb.error.code).toBe("conflict");
    expect(vb.session).toMatchObject({ source: "am", rev: 2, note: "Lane 4 was free", mark: "planned" });
    const c = await (await t.post("/training/session", { source: "am", rev: 2, op: "mark", mark: "skipped", device: "mac" })).json();
    expect(find(c, "am")).toMatchObject({ rev: 3, mark: "skipped", state: "skipped" });
    expect((await t.post("/training/session", { source: "nope", rev: 1, op: "mark", mark: "done" })).status).toBe(404);
    expect((await t.post("/training/session", { source: "am", rev: 3, op: "mark", mark: "sometimes" })).status).toBe(400);
    expect((await t.call("/training/session", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ source: "am", rev: 3, op: "mark", mark: "done" }) })).status).toBe(403);
    expect(readFileSync(t.planFile, "utf8")).toBe(before);
    t.dr.close();
  });

  test("removing a set keeps both rows", async () => {
    const t = door();
    const v1 = await (await t.post("/training/session", { source: "lift", rev: 1, op: "set", exercise: "Squat", lb: 185, reps: 5, done: true, device: "iphone" })).json();
    const lift = find(v1, "lift");
    expect(lift).toMatchObject({ rev: 2, state: "done", by: "log", sets: [{ exercise: "Squat", lb: 185, reps: 5, secs: null, done: true }] });
    const setId = lift.sets[0]!.id;
    // Change it: the same set, now 190.
    const v2 = await (await t.post("/training/session", { source: "lift", rev: 2, op: "set", set: setId, exercise: "Squat", lb: 190, reps: 5, done: true })).json();
    expect(find(v2, "lift").sets).toEqual([{ id: setId, exercise: "Squat", lb: 190, reps: 5, secs: null, done: true }]);
    // Removing it names the rev too: a stale one is refused.
    expect((await t.post("/training/remove", { id: setId, rev: 2 })).status).toBe(409);
    const v3 = await (await t.post("/training/remove", { id: setId, rev: 3, date: "2026-12-08" })).json();
    expect(find(v3, "lift")).toMatchObject({ rev: 4, sets: [] });
    expect(find(v3, "lift").state).not.toBe("done");
    const rows = readFileSync(join(t.d, "training.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(rows.filter((r) => r.id === setId).map((r) => r.ev)).toEqual(["session", "remove"]);
    expect(rows.find((r) => r.ev === "session" && r.id === setId).cmd).toMatchObject({ op: "set", exercise: "Squat", lb: 185 });
    expect((await t.post("/training/remove", { id: setId, rev: 4 })).status).toBe(404);
    t.dr.close();
  });

  test("a session made on the hub, moved to another day, and a retried add that changes nothing", async () => {
    const t = door();
    const add = { op: "add", key: "lunch-run-1", day: "2026-12-09", start: "12:00", sport: "run", title: "Lunch run", plan: { miles: 3 }, device: "iphone" };
    const v1 = await (await t.post("/training/session", add)).json();
    expect(v1.date).toBe("2026-12-09");
    const made = v1.sessions.find((s: { title: string }) => s.title === "Lunch run");
    expect(made).toMatchObject({ rev: 1, hub: true, day: "2026-12-09", plan: { miles: 3, yards: null, minutes: null } });
    expect(made.source).toMatch(/^hub:\d+$/);
    const again = await (await t.post("/training/session", add)).json();
    expect(again.sessions.filter((s: { title: string }) => s.title === "Lunch run")).toHaveLength(1);
    // Move the plan's swim to the 10th: it leaves the 8th and shows on the 10th, the plan's own day kept.
    const moved = await (await t.post("/training/session", { source: "am", rev: 1, op: "move", day: "2026-12-10", start: "07:00" })).json();
    expect(moved.date).toBe("2026-12-10");
    expect(find(moved, "am")).toMatchObject({ day: "2026-12-10", start: "07:00", planned_at: { day: "2026-12-08", start: "06:15" } });
    const eighth = await (await t.call("/training?date=2026-12-08")).json();
    expect(eighth.sessions.map((s: { source: string }) => s.source)).toEqual(["lift"]);
    t.dr.close();
  });
});
