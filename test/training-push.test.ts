/**
 * training-push.test.ts: the Mac's push of Garmin training readings to the door (ISA F10, build step 6).
 *
 * The privacy rule (ISC-122) is checked against a list written here, not the code's own list, so a field
 * added to the allow-list fails this test until it is named in it.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as App from "../app/training";
import { createDoor } from "../door/door";
import { compactDay, readHealth } from "../door/training";
import { describe as describeRead, garminDir, hubBase, newestDayFiles, parseArgs, payloadOf, plistFor, push, readDays } from "../tools/training-push";

/** ISC-122: everything that may travel. Sleep, HRV and Garmin's balanced HRV band, heart rate, body battery, weight, VO2 max, activity summaries. */
const DAY_FIELDS = ["day", "sleep_h", "sleep_score", "hrv", "hrv_week", "hrv_status", "hrv_low", "hrv_high", "rhr", "bb_max", "weight_kg", "vo2", "activities"];
const ACTIVITY_FIELDS = ["type", "name", "start", "dist_m", "dur_s", "moving_s", "avg_hr", "load"];
/** ISC-122: the payload's own top level. `fetched_at` is one timestamp, when the Mac last fetched from Garmin (V2): metadata, never a reading. */
const PAYLOAD_FIELDS = ["compact", "days", "fetched_at"];
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/** A Garmin day file as the Mac's pull writes it, with everything that must never leave: conditions, medications, notes, intraday, FIT paths, raw answers. */
function garminDay(d: string, over: Record<string, unknown> = {}) {
  return {
    schema: 1, source: "garmin", fetched_at: `${d}T11:02:00.000Z`,
    metrics: {
      sleep_duration_h: 7.43, garmin_sleep_score: 81, avg_sleep_hrv: 66, hrv_weekly_avg: 70, hrv_status: "BALANCED", hrv_balanced_low: 61, hrv_balanced_high: 84, hrv_5min_high: 120,
      resting_hr: 44, body_battery_max: 91, weight_kg: 106.6, vo2_max: 53, steps: 12000, spo2_avg: 96, stress_avg: 22, respiration_avg: 14, body_fat_pct: 21.5,
      conditions: ["private condition"], medications: ["private medication"], notes: "private note", intraday: { hr: [[1, 60]] }, fit: ["fit/19431484412.fit"],
      raw: { sleep: { secret: true }, hrv: { secret: true } },
      activities: [{ id: 19431484412, name: "Morning Run", type: "running", start_local: `${d} 06:10:00`, distance_m: 8046.7, duration_s: 2700, moving_s: 2650, avg_hr: 148, max_hr: 171, calories: 610, training_load: 81.4, avg_power: 300, lactate_threshold_bpm: 170, fit_file: "fit/19431484412.fit" }],
      ...over,
    },
  };
}
const folder = () => mkdtempSync(join(tmpdir(), "hub-push-"));
const put = (dir: string, d: string, body: unknown) => writeFileSync(join(dir, `${d}.json`), typeof body === "string" ? body : JSON.stringify(body));

function door() {
  const d = folder(), plans = join(d, "plan"); mkdirSync(plans);
  const HOST = "100.64.0.7:8787";
  const dr = createDoor({ stateDir: d, principalLogin: "max@example.com", allowedHosts: [HOST], allowedOrigins: [], identify: async () => "max@example.com", isLocal: () => false, run: async () => ({ ok: true, text: "x" }), log: () => {}, training: { planDir: plans, healthFile: join(d, "health.json"), tz: "America/New_York", briefHour: 5 } });
  /** fetch, as the Mac's would reach the door over the tailnet. */
  const f = (input: string, init?: RequestInit) => { const h = new Headers(init?.headers); h.set("host", HOST); return dr.handle(new Request(input, { ...init, headers: h }), "100.64.0.9"); };
  return { dr, d, f, hub: `http://${HOST}` };
}

describe("training push (step 6)", () => {
  test("the payload holds only allow-listed fields: conditions, medications, notes, intraday, FIT paths and raw answers never leave the Mac (ISC-122)", () => {
    const dir = folder();
    put(dir, "2026-12-06", garminDay("2026-12-06"));
    put(dir, "2026-12-07", garminDay("2026-12-07", { activities: [] }));
    const r = readDays(dir, newestDayFiles(dir, 14));
    expect(r.skipped).toEqual([]);
    const body = payloadOf(r);
    expect(body.compact).toBe(true);
    expect(Object.keys(body).sort()).toEqual(PAYLOAD_FIELDS);
    // The one timestamp: the newest of the two files' fetch times, as ISO UTC, and nothing else in it.
    expect(body.fetched_at).toBe("2026-12-07T11:02:00.000Z");
    expect(body.fetched_at).toMatch(ISO_UTC);
    for (const d of body.days) {
      expect(Object.keys(d).filter((k) => !DAY_FIELDS.includes(k))).toEqual([]);
      for (const a of d.activities) expect(Object.keys(a).filter((k) => !ACTIVITY_FIELDS.includes(k))).toEqual([]);
    }
    // Inside the days nothing else travels: not a per-day fetch time either.
    const text = JSON.stringify(body.days);
    expect(text).not.toMatch(/private|condition|medication|intraday|secret|fit\/|\.fit|calories|spo2|stress|steps|body_fat|lactate|power|fetched_at|schema|source|19431484412/);
    // A folder whose files carry no fetch time sends none: the top level is then compact and days alone.
    const bare = folder();
    put(bare, "2026-12-07", { metrics: garminDay("2026-12-07").metrics });
    const none = readDays(bare, newestDayFiles(bare, 14));
    expect(none.fetched_at).toBeNull();
    expect(Object.keys(payloadOf(none)).sort()).toEqual(["compact", "days"]);
    // The readings themselves arrive whole: the same cut the door makes.
    expect(body.days[0]).toEqual(compactDay("2026-12-06", garminDay("2026-12-06"))!);
    expect(body.days[0]).toMatchObject({ sleep_h: 7.43, hrv: 66, hrv_low: 61, hrv_high: 84, rhr: 44, vo2: 53, activities: [{ type: "running", dist_m: 8047, load: 81 }] });
  });

  test("an unreadable day is skipped and named; the rest still go", () => {
    const dir = folder();
    put(dir, "2026-12-01", garminDay("2026-12-01"));
    put(dir, "2026-12-02", "{not json");
    put(dir, "2026-12-03", "[1,2,3]");
    put(dir, "2026-12-04", "\"just a string\"");
    symlinkSync(join(dir, "2026-12-01.json"), join(dir, "2026-12-05.json"));
    mkdirSync(join(dir, "2026-12-06.json"));
    put(dir, "2026-12-07", garminDay("2026-12-07"));
    const r = readDays(dir, newestDayFiles(dir, 14));
    expect(r.days.map((d) => d.day)).toEqual(["2026-12-01", "2026-12-03", "2026-12-07"]);
    expect(r.skipped).toEqual([
      { day: "2026-12-02", why: "is not valid JSON" },
      { day: "2026-12-04", why: "holds no Garmin day" },
      { day: "2026-12-05", why: "is not a plain file" },
      { day: "2026-12-06", why: "is not a plain file" },
    ]);
    // An array is an object to JSON: it compacts to a day with no readings, which says nothing and harms nothing.
    expect(r.days[1]).toEqual({ day: "2026-12-03", activities: [] });
  });

  test("only the newest N day files are read: profile, intraday and FIT folders are never opened", () => {
    const dir = folder();
    for (const d of ["2026-11-30", "2026-12-01", "2026-12-02", "2026-12-03"]) put(dir, d, garminDay(d));
    writeFileSync(join(dir, "profile.json"), JSON.stringify({ hr_zones: [1] }));
    mkdirSync(join(dir, "intraday")); mkdirSync(join(dir, "fit"));
    writeFileSync(join(dir, "2026-12-03.json.tmp"), "x");
    expect(newestDayFiles(dir, 2)).toEqual(["2026-12-02.json", "2026-12-03.json"]);
    expect(newestDayFiles(dir, 14)).toEqual(["2026-11-30.json", "2026-12-01.json", "2026-12-02.json", "2026-12-03.json"]);
    expect(garminDir({ HOME: "/h", LIFEOS_DIR: "/x/LIFEOS" })).toBe("/x/LIFEOS/USER/HEALTH/DATA/garmin");
    expect(garminDir({ HUB_GARMIN_DIR: "/g" })).toBe("/g");
  });

  test("the dry run prints field names and counts only, never a reading's value", () => {
    const dir = folder();
    put(dir, "2026-12-06", garminDay("2026-12-06"));
    put(dir, "2026-12-07", "{bad");
    const p = Bun.spawnSync([process.execPath, join(import.meta.dir, "..", "tools", "training-push.ts"), "--dry-run"], { env: { ...process.env, HUB_GARMIN_DIR: dir, HUB_URL: "http://127.0.0.1:9" }, stdout: "pipe", stderr: "pipe" });
    expect(p.exitCode).toBe(0);
    const out = p.stdout.toString();
    expect(JSON.parse(out)).toEqual({ ok: true, dry_run: true, days: 1, activities: 1, payload_fields: PAYLOAD_FIELDS, fields: ["bb_max", "day", "hrv", "hrv_high", "hrv_low", "hrv_status", "hrv_week", "rhr", "sleep_h", "sleep_score", "vo2", "weight_kg"],
      activity_fields: ["avg_hr", "dist_m", "dur_s", "load", "moving_s", "name", "start", "type"], skipped: [{ day: "2026-12-07", why: "is not valid JSON" }] });
    // No value from the day: not the sleep, the HRV, the weight, the activity's name, distance or start.
    // No value from the day: not the sleep, the HRV, the weight, the activity's name, distance or start, nor the fetch time.
    expect(out).not.toMatch(/7\.43|\b66\b|106\.6|Morning Run|8047|06:10|BALANCED|11:02|2026-12-06/);
    expect(p.stderr.toString()).toContain("skipped 2026-12-07: is not valid JSON");
    expect(describeRead({ days: [], skipped: [], fetched_at: null })).toEqual({ days: 0, activities: 0, payload_fields: ["compact", "days"], fields: [], activity_fields: [], skipped: [] });
  });

  test("a push reaches the door with the session token, merges by day, and is cut again at the door", async () => {
    const dir = folder();
    for (const d of ["2026-12-05", "2026-12-06"]) put(dir, d, garminDay(d));
    const t = door();
    expect(await push(t.hub, readDays(dir, newestDayFiles(dir, 14)), t.f)).toEqual({ days: 2, kept: 2 });
    // The next hour's push carries the newest day again and a new one: nothing older is lost.
    put(dir, "2026-12-06", garminDay("2026-12-06", { sleep_duration_h: 6.1 }));
    put(dir, "2026-12-07", garminDay("2026-12-07"));
    expect(await push(t.hub, readDays(dir, newestDayFiles(dir, 2)), t.f)).toEqual({ days: 2, kept: 3 });
    const stored = readHealth(join(t.d, "health.json"))!.days;
    expect(stored.map((d) => [d.day, d.sleep_h])).toEqual([["2026-12-05", 7.43], ["2026-12-06", 6.1], ["2026-12-07", 7.43]]);
    expect(readFileSync(join(t.d, "health.json"), "utf8")).not.toMatch(/private|secret|fit\//);
    // The view reads them back: last night and the age of the data (ISC-121).
    const v = await (await t.f(`${t.hub}/training?date=2026-12-07`)).json();
    expect(v.last_night).toMatchObject({ sleep_h: 7.43, hrv: 66, rhr: 44 });
    expect(v.health_age_s).toBeLessThan(60);
    t.dr.close();
  });

  test("V2 the hub ages Garmin's data from the Mac's last Garmin fetch, not from the push: a fresh push of a stale pull reads stale", async () => {
    const dir = folder(), t = door();
    // The Mac's Garmin pull last ran 258 minutes ago (it has been failing since); the hourly push runs now.
    const pulled = new Date(Date.now() - 258 * 60_000).toISOString();
    put(dir, "2026-12-06", { ...garminDay("2026-12-06"), fetched_at: new Date(Date.now() - 26 * 3600_000).toISOString() });
    put(dir, "2026-12-07", { ...garminDay("2026-12-07"), fetched_at: pulled });
    expect(await push(t.hub, readDays(dir, newestDayFiles(dir, 14)), t.f)).toEqual({ days: 2, kept: 2 });
    const file = JSON.parse(readFileSync(join(t.d, "health.json"), "utf8"));
    expect(Object.keys(file).sort()).toEqual(["days", "fetched_at", "pushed_at"]);
    expect(file.fetched_at).toBe(pulled);
    expect(readHealth(join(t.d, "health.json"))!.fetched_at).toBe(pulled);
    const v = await (await t.f(`${t.hub}/training?date=2026-12-07`)).json();
    expect(v.health_age_s).toBeLessThan(60);
    expect(v.garmin_age_s).toBeGreaterThanOrEqual(258 * 60);
    expect(v.garmin_age_s).toBeLessThan(259 * 60);
    expect(App.ageLine(App.asTraining(v))).toEqual({ text: "Garmin read 4 h ago", stale: true });
    // A push that sends no fetch time, or one that is not a time (junk, or hours in the future), leaves it unknown:
    // never an older claim kept, never the push's own age passed off as Garmin's.
    const post = (body: unknown) => t.f(`${t.hub}/training/health`, { method: "POST", headers: { "content-type": "application/json", "x-hub-token": t.dr.thread.state.token }, body: JSON.stringify(body) });
    for (const fetched_at of [undefined, "yesterday-ish", 1733600000, new Date(Date.now() + 3 * 3600_000).toISOString(), "x".repeat(41)]) {
      expect((await post({ compact: true, days: [], ...(fetched_at !== undefined ? { fetched_at } : {}) })).status).toBe(200);
      expect(Object.keys(JSON.parse(readFileSync(join(t.d, "health.json"), "utf8"))).sort()).toEqual(["days", "pushed_at"]);
      const w = await (await t.f(`${t.hub}/training?date=2026-12-07`)).json();
      expect(w.garmin_age_s).toBeNull();
      expect(App.ageLine(App.asTraining(w))).toEqual({ text: "When Garmin was last read is not known.", stale: true });
    }
    t.dr.close();
  });

  test("a refused or old door is said in words, and nothing is claimed sent", async () => {
    const r = { days: [compactDay("2026-12-07", garminDay("2026-12-07"))!], fetched_at: null };
    const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    await expect(push("http://hub", r, async () => answer(403, { error: { code: "not_principal" } }))).rejects.toThrow("the hub answered 403 to /session");
    await expect(push("http://hub", r, async (u) => (u.endsWith("/session") ? answer(200, {}) : answer(200, {})))).rejects.toThrow("the hub gave no session token");
    // The door before step 6 answered { days } alone and replaced its file: the push says to deploy the door first.
    await expect(push("http://hub", r, async (u) => (u.endsWith("/session") ? answer(200, { token: "t" }) : answer(200, { days: 1 })))).rejects.toThrow(/older than this push.*deploy the door first/);
    await expect(push("http://hub", r, async (u) => (u.endsWith("/session") ? answer(200, { token: "t" }) : answer(413, {})))).rejects.toThrow("the hub answered 413 to /training/health");
  });

  test("arguments: --days is 1 to 400, anything unknown is refused in words", () => {
    expect(parseArgs([])).toEqual({ dry: false, plist: false, days: 14 });
    expect(parseArgs(["--dry-run", "--days", "400"])).toEqual({ dry: true, plist: false, days: 400 });
    expect(parseArgs(["--days", "0"])).toEqual({ error: "--days takes a whole number from 1 to 400." });
    expect(parseArgs(["--days"])).toEqual({ error: "--days takes a whole number from 1 to 400." });
    expect(parseArgs(["--days", "2.5"])).toEqual({ error: "--days takes a whole number from 1 to 400." });
    expect(parseArgs(["--send-everything"])).toEqual({ error: "Unknown argument: --send-everything. Use --dry-run, --days N or --plist." });
  });

  test("the launchd job is built from this Mac's paths, runs hourly at :20, logs outside the repo, and the tool names no home folder", () => {
    const p = plistFor({ bun: "/opt/homebrew/bin/bun", script: "/home/x/.claude/LIFEOS/USER/HUB/tools/training-push.ts", home: "/home/x" });
    expect(p).toContain("<key>Label</key><string>com.lifeos.hubtrainingpush</string>");
    expect(p).toContain("<string>/opt/homebrew/bin/bun</string>\n    <string>/home/x/.claude/LIFEOS/USER/HUB/tools/training-push.ts</string>");
    expect(p).toContain("<key>StartCalendarInterval</key><dict><key>Minute</key><integer>20</integer></dict>");
    expect(p).toContain("<key>StandardOutPath</key><string>/home/x/.local/state/lifeos/hubtrainingpush.log</string>");
    expect(p).not.toContain("--dry-run");
    expect(plistFor({ bun: "/b", script: "/a&b<c>.ts", home: "/h" })).toContain("<string>/a&amp;b&lt;c&gt;.ts</string>");
    // No literal home path in the tool's source: every path comes from HOME, LIFEOS_DIR or the arguments.
    expect(readFileSync(join(import.meta.dir, "..", "tools", "training-push.ts"), "utf8")).not.toMatch(/\/Users\//);
  });
});

describe("where the readings may go", () => {
  const hub = { ip: "100.101.102.103", dns: "hub.tail-x.ts.net", online: true };
  const up = () => ({ running: true, state: "Running", hub }) as never;
  const down = () => ({ running: false, state: "Stopped", hub: null }) as never;
  const noHub = () => ({ running: true, state: "Running", hub: null }) as never;

  test("with no HUB_URL the hub is the verified tailnet device, and nothing else", () => {
    expect(hubBase({}, up)).toEqual({ base: "http://100.101.102.103:8787" });
    for (const t of [down, noHub, () => null]) expect("problem" in hubBase({}, t)).toBe(true);
  });
  test("plain http is refused unless it is this machine or that same verified hub", () => {
    expect(hubBase({ HUB_URL: "http://100.101.102.103:8787/" }, up)).toEqual({ base: "http://100.101.102.103:8787" });
    expect(hubBase({ HUB_URL: "http://127.0.0.1:9" }, () => null)).toEqual({ base: "http://127.0.0.1:9" });
    for (const url of ["http://100.64.0.7:8787", "http://100.101.102.104:8787", "http://example.test:8787", "http://hub:8787"]) expect([url, "problem" in hubBase({ HUB_URL: url }, up)]).toEqual([url, true]);
    // The right address with Tailscale off, or with no verified hub, is still refused: the address alone proves nothing.
    expect("problem" in hubBase({ HUB_URL: "http://100.101.102.103:8787" }, down)).toBe(true);
    expect("problem" in hubBase({ HUB_URL: "http://100.101.102.103:8787" }, noHub)).toBe(true);
  });
  test("https is accepted; other schemes and credentials in the URL are not", () => {
    expect(hubBase({ HUB_URL: "https://hub.tail-x.ts.net:8443" }, () => null)).toEqual({ base: "https://hub.tail-x.ts.net:8443" });
    for (const url of ["ftp://hub/x", "not a url", "https://user:pw@hub.tail-x.ts.net"]) expect([url, "problem" in hubBase({ HUB_URL: url }, up)]).toEqual([url, true]);
  });
  test("the tool carries no fixed address, and a refused address sends nothing", () => {
    const src = readFileSync(join(import.meta.dir, "..", "tools", "training-push.ts"), "utf8");
    expect(src).not.toMatch(/\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}:\d{2,5}/);
    const dir = mkdtempSync(join(tmpdir(), "tp-refuse-"));
    writeFileSync(join(dir, "2026-12-01.json"), JSON.stringify({ date: "2026-12-01", sleep: { total_seconds: 25200 } }));
    const p = Bun.spawnSync([process.execPath, join(import.meta.dir, "..", "tools", "training-push.ts")], { env: { ...process.env, HUB_GARMIN_DIR: dir, HUB_URL: "http://192.0.2.1:8787", HUB_TAILSCALE_BIN: "/nonexistent/tailscale" }, stdout: "pipe", stderr: "pipe", timeout: 20_000 });
    expect(p.exitCode).toBe(1);
    expect(p.stderr.toString()).toMatch(/not this Mac's verified hub|no Garmin day/);
  });
  test("the printed job names the tailscale command in full when one is found", () => {
    const withTs = plistFor({ bun: "/x/bun", script: "/x/t.ts", home: "/x/home", tailscale: "/opt/x/tailscale" });
    expect(withTs).toContain("<key>HUB_TAILSCALE_BIN</key><string>/opt/x/tailscale</string>");
    expect(plistFor({ bun: "/x/bun", script: "/x/t.ts", home: "/x/home" })).not.toContain("EnvironmentVariables");
  });
});
