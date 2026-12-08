#!/usr/bin/env bun
/**
 * browser.ts: real-browser checks of the app, run against the local door (deploy/dev.ts) in a headless
 * Chrome whose rendering lifecycle is live (the Interceptor skill's VerifyViewport tool).
 *
 *   bun test/browser.ts            every check
 *   bun test/browser.ts ISC-106    one check by id
 *
 * Each check starts a fresh local door, loads the app at the stated width, drives the app's own controls
 * from inside the page, and returns what it saw. The local door is the real door and the real app with a
 * scripted model, so these prove what the app does on screen, not what the model says.
 * EXIT: 0 all selected checks passed · 1 any failed
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { localDay } from "../door/training";

const ROOT = join(dirname(import.meta.path), "..");
const PORT = Number(process.env.HUB_DEV_PORT ?? "8787");
const URL_ = `http://localhost:${PORT}/`;
const VV = join(process.env.CLAUDE_CONFIG_DIR ?? join(process.env.HOME!, ".claude"), "skills", "Interceptor", "Tools", "VerifyViewport.ts");
const tmp = mkdtempSync(join(tmpdir(), "hub-browser-"));
const run = (args: string[], env: Record<string, string> = {}) => { const r = spawnSync(process.execPath, args, { encoding: "utf8", timeout: 120_000, env: { ...process.env, ...env } }); return { ok: r.status === 0, out: (r.stdout ?? "") + (r.stderr ?? ""), stdout: r.stdout ?? "" }; };
const dev = (...a: string[]) => run([join(ROOT, "deploy", "dev.ts"), ...a, "--port", String(PORT)], { HUB_DEV_WINDOW_S: "60" });
const devWithPasskey = (...a: string[]) => run([join(ROOT, "deploy", "dev.ts"), ...a, "--port", String(PORT)], { HUB_DEV_WINDOW_S: "60", HUB_DEV_PASSKEY: "1", HUB_DEV_ENROLL: "open" });
const CDP_PORT = Number(process.env.INTERCEPTOR_VERIFY_CDP_PORT ?? 9333);

/** Helpers every probe gets, inside the page. */
const PRELUDE = `
const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (f, ms = 8000) => { const t = Date.now(); while (Date.now() - t < ms) { const v = await f(); if (v) return v; await sleep(50); } return null; };
const type = (text) => { const b = $("message"); b.value = text; b.dispatchEvent(new Event("input", { bubbles: true })); };
const sendUI = (text) => { type(text); $("composer").requestSubmit(); };
const token = async () => (await (await fetch("/session")).json()).token;
/** A message from another device. read: "all" watches the reply arrive, "none" leaves at once (so the reply is unseen). */
const other = async (text, read = "none") => {
  const ac = new AbortController();
  const res = await fetch("/ask", { method: "POST", signal: ac.signal, headers: { "content-type": "application/json", "x-hub-token": await token() }, body: JSON.stringify({ text, device: "macbook-test" }) });
  if (read === "all") { await res.text(); return; }
  const rd = res.body.getReader(); await rd.read(); if (read === "none") { await rd.cancel(); ac.abort(); } else return rd;
};
const feedItems = async () => (await (await fetch("/feed")).json()).items;
const booted = () => until(() => $("mark").getAttribute("data-state") !== "connecting");
`;
type Check = { id: string; widths: number[]; probe: string; pass: (r: any, width: number) => string | null; setup?: () => Record<string, string>; made?: boolean };

// ── Training (F10 step 8) ───────────────────────────────────────────────────
// The local door reads its plan from a folder of its own (HUB_DEV_PLAN_DIR); each probe posts Garmin's day for
// his today the way the Mac does, then drives the app's own controls.
const EVIL = "<img src=x onerror=alert(1)>";
const TODAY = localDay(new Date(), "America/New_York");
const planDir = (title: string | null): Record<string, string> => {
  const d = mkdtempSync(join(tmpdir(), "hub-browser-plan-"));
  const S = (source: string, start: string, sport: string, t: string, plan: Record<string, number>) => ({ source, day: TODAY, start, sport, title: t, plan: { miles: null, yards: null, minutes: null, ...plan }, detail: "", template: null });
  if (title !== null) writeFileSync(join(d, "plan-probe.json"), JSON.stringify({ meta: { id: "probe", race: { name: "IRONMAN Maryland", day: "2027-09-18" } }, sessions: [S("probe-am", "06:15", "swim", title, { yards: 1200 }), S("probe-pm", "18:30", "bike", "Ride 45 min easy", { minutes: 45 })] }));
  return { HUB_DEV_PLAN_DIR: d };
};
/** In the page: post a Garmin day for today, as the Mac's push does (raw, cut at the door). */
const garminDay = (activityName: string) => `await fetch("/training/health", { method: "POST", headers: { "content-type": "application/json", "x-hub-token": await token() }, body: JSON.stringify({ fetched_at: new Date().toISOString(), days: [{ day: ${JSON.stringify(TODAY)}, metrics: { sleep_duration_h: 7.2, garmin_sleep_score: 81, avg_sleep_hrv: 64, hrv_balanced_low: 60, hrv_balanced_high: 84, hrv_status: "BALANCED", resting_hr: 48, activities: [{ type: "lap_swimming", name: ${JSON.stringify(activityName)}, start_local: ${JSON.stringify(`${TODAY} 06:20:00`)}, distance_m: 1097.28, duration_s: 1560, moving_s: 1500, avg_hr: 132 }] } }] }) });`;
const TRAINING_PRELUDE = `
const vis = (e) => { if (!e) return false; const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
const openTraining = async () => { const board = await until(() => document.querySelector("#feed .board"), 8000); if (!board) return null; const text = board.textContent; board.click(); return text; };
const view = async () => (await fetch("/training")).json();
const layout = () => { const pane = $("training-pane"); return { view: $("app").dataset.view, training: vis(pane), feed: vis($("feed-pane")), thread: vis($("thread-pane")),
  scrollX: document.documentElement.scrollWidth > innerWidth + 1 || pane.scrollWidth > pane.clientWidth + 1,
  // Hit targets: every button, and every field's box (its label wraps it, so a tap anywhere on the box lands in the field).
  small: [...pane.querySelectorAll("button, .t-box")].filter((b) => vis(b) && b.getBoundingClientRect().height < 43.5).map((b) => b.textContent || b.className) }; };
const logWeight = async (lb) => { [...document.querySelectorAll("#training .t-kind")].find((b) => b.textContent === "Weight").click();
  document.querySelector('#training input[name="lb"]').value = lb; document.querySelector("#training .t-form").requestSubmit();
  return until(() => [...document.querySelectorAll("#training .t-entry-text")].find((e) => e.textContent === "Weight · " + lb + " lb"), 5000); };
`;
const trainingChecks: Check[] = [
  { id: "ISC-117", widths: [390, 1440], setup: () => planDir("Swim: 1,200 yd easy"), probe: `async () => { ${TRAINING_PRELUDE} await booted(); ${garminDay("Pool swim")}
      const boardText = await openTraining(); if (boardText === null) return { board: false };
      await until(() => document.querySelector("#training .t-session") && document.querySelector("#training .t-kv"), 6000);
      const sessions = [...document.querySelectorAll("#training .t-session .t-name")].map((e) => e.textContent);
      const rows = [...document.querySelectorAll("#training .t-kv")].map((r) => r.querySelector("dt").textContent + "=" + r.querySelector("dd").textContent);
      const weekRows = [...document.querySelectorAll("#training .t-table tbody tr")].map((r) => r.textContent);
      const age = document.querySelector("#training .t-age")?.textContent ?? "", call = document.querySelector("#training .t-call")?.textContent ?? "", sub = document.querySelector("#training .t-sub")?.textContent ?? "";
      const shape = layout();
      // The swim was matched to Garmin's pool swim, so it shows done with no buttons; the ride is marked by hand.
      const swimState = document.querySelector('#training [data-tsession="probe-am"] .t-state')?.textContent ?? "", swimButtons = document.querySelectorAll('#training [data-tsession="probe-am"] button').length;
      // One door serves both widths: the second run finds the ride already done and takes it back with Undo.
      const src = "probe-pm", btns = [...document.querySelectorAll('#training [data-tsession="probe-pm"] button')];
      const want = btns.some((b) => b.textContent === "Done") ? "done" : "planned";
      btns.find((b) => b.textContent === (want === "done" ? "Done" : "Undo"))?.click();
      const marked = await until(async () => (await view()).sessions.find((s) => s.source === src)?.mark === want, 5000);
      const shownDone = await until(() => { const t = document.querySelector('#training [data-tsession="' + src + '"] .t-state')?.textContent ?? ""; return want === "done" ? /^Done/.test(t) : t === ""; }, 4000);
      const entry = await logWeight("236.4");
      entry?.parentElement.querySelector(".t-remove").click();
      const removed = await until(async () => !(await view()).logged.some((e) => e.kind === "weight"), 5000);
      const goneFromScreen = await until(() => ![...document.querySelectorAll("#training .t-entry-text")].some((e) => /^Weight/.test(e.textContent)), 4000);
      $("back").click(); await sleep(300);
      return { board: true, boardText, sessions, rows, weekRows: weekRows.length, age, call, sub, swimState, swimButtons, shape, marked: Boolean(marked), shownDone: Boolean(shownDone), logged: Boolean(entry), removed: Boolean(removed && goneFromScreen), after: $("app").dataset.view }; }`,
    pass: (r, w) => {
      if (!r.board) return "no Training line in the feed";
      const need = ["Sleep=7.2 h · score 81", "HRV=64 ms · balanced 60 to 84", "Resting HR=48 bpm", "Pool swim=1,200 yd · 25 min · 132 bpm"].filter((x) => !r.rows.includes(x));
      if (need.length) return `missing rows: ${need.join(", ")}`;
      if (r.sessions.length !== 2 || r.weekRows !== 5 || !/^Garmin read (just now|\d+ min ago)$/.test(r.age) || !/days to IRONMAN Maryland/.test(r.sub)) return "today's sessions, the week, the data's age or the race is missing";
      if (r.shape.view !== "training" || !r.shape.training || r.shape.thread || r.shape.scrollX || r.shape.small.length) return `layout: ${JSON.stringify(r.shape)}`;
      if (w >= 1100 ? !r.shape.feed || r.after !== "thread" : r.shape.feed || r.after !== "feed") return "the feed is not beside Training when wide, or back went to the wrong place";
      if (r.swimState !== "Done · Garmin" || r.swimButtons !== 0) return "the swim Garmin recorded is not shown as done by Garmin";
      return r.marked && r.shownDone && r.logged && r.removed ? null : "Done, the weight log or its removal did not go through";
    } },

  { id: "ISC-124", widths: [390], setup: () => planDir(null), probe: `async () => { ${TRAINING_PRELUDE} await booted();
      const boardText = await openTraining(); if (boardText === null) return { board: false };
      await until(() => document.querySelector("#training .t-empty"), 6000);
      const empties = [...document.querySelectorAll("#training .t-empty")].filter(vis).map((e) => e.textContent);
      const age = document.querySelector("#training .t-age")?.textContent ?? "";
      const entry = await logWeight("236");
      return { board: true, boardText, empties, age, logged: Boolean(entry), shape: layout() }; }`,
    pass: (r) => (r.board && /No plan for today\./.test(r.boardText) && r.empties.includes("No plan for today.") && r.empties.includes("No Garmin data yet today.") && r.age === "No Garmin data on the hub yet." && r.logged && !r.shape.scrollX && r.shape.small.length === 0
      ? null : "with no plan and no Garmin data the surface did not say so, or logging did not work") },

  { id: "ISC-123", widths: [390], setup: () => planDir(EVIL), probe: `async () => { ${TRAINING_PRELUDE} window.__hit = 0; window.alert = () => { window.__hit++; };
      await booted(); ${garminDay(EVIL)}
      await fetch("/training/log", { method: "POST", headers: { "content-type": "application/json", "x-hub-token": await token() }, body: JSON.stringify({ kind: "lift", exercise: ${JSON.stringify(EVIL)}, lb: 185, reps: 5, sets: 3 }) });
      const boardText = await openTraining(); if (boardText === null) return { board: false };
      await until(() => document.querySelector("#training .t-entry-text") && document.querySelector("#training .t-kv"), 6000); await sleep(600);
      const evil = ${JSON.stringify(EVIL)};
      const session = [...document.querySelectorAll("#training .t-session .t-name")].some((e) => e.textContent === evil);
      const activity = [...document.querySelectorAll("#training .t-kv dt")].some((e) => e.textContent === evil);
      const lift = [...document.querySelectorAll("#training .t-entry-text")].some((e) => e.textContent.startsWith(evil));
      const board = boardText.includes(evil);
      return { board: true, session, activity, lift, boardShows: board, imgs: document.querySelectorAll("img").length, hit: window.__hit }; }`,
    pass: (r) => (r.board && r.session && r.activity && r.lift && r.boardShows && r.imgs === 0 && r.hit === 0 ? null : "hostile text became markup, or did not show as its characters") },
];

// ── Made things (F13, build steps 3.1a and 3.1b) ────────────────────────────
// The local door does not run hub-made, so these load the app through test/made-stub.ts: the made routes from
// fixtures held to the contract, a real 8-second HLS film ffmpeg makes, and everything else from the local door.
// The stub keeps every request path, so a check can see that the feed never asked for /media or /hls.
const P1 = "01JF8Z0000000000000000P1EC", P3 = "01JF8Z0000000000000000P3EC";
const MADE_PRELUDE = `
const vis = (e) => { if (!e) return false; const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
const evil = ${JSON.stringify(EVIL)};
const asked = async () => (await (await fetch("/__stub/log")).json()).map((x) => x.path);
const isMedia = (p) => /^\\/(media|hls)\\//.test(p);
const madeLine = () => until(() => document.querySelector("#feed .made-line"), 10000);
const openPiece = async (piece) => { const line = await madeLine(); if (!line) return false;
  if (line.getAttribute("aria-expanded") !== "true") line.click();
  const row = await until(() => document.querySelector('[data-mkey="row:' + piece + '"]'), 4000); if (!row) return false;
  row.click(); return Boolean(await until(() => $("app").dataset.view === "made" && document.querySelector("#made .t-title")?.textContent !== "Opening…", 6000)); };
const leave = async () => { if ($("app").dataset.view !== "made") return; $("back").click(); await until(() => $("app").dataset.view !== "made", 4000); await sleep(100); };
const madeLayout = () => { const pane = $("made-pane"); return { view: $("app").dataset.view, made: vis(pane), feed: vis($("feed-pane")), thread: vis($("thread-pane")),
  scrollX: document.documentElement.scrollWidth > innerWidth + 1 || pane.scrollWidth > pane.clientWidth + 1,
  small: [...pane.querySelectorAll("button"), ...document.querySelectorAll("#feed .made-host button")].filter((b) => vis(b) && b.getBoundingClientRect().height < 43.5).map((b) => b.textContent || b.className) }; };
`;
const madeChecks: Check[] = [
  // Today's door names no "made" in /health: no line, and no request to any made route (ISC-164).
  { id: "made-off", widths: [390], probe: `async () => { await booted(); await sleep(3500);
      const paths = performance.getEntriesByType("resource").map((e) => new URL(e.name).pathname);
      return { line: Boolean(document.querySelector(".made-line")), made: paths.filter((p) => /^\\/(made|media|hls)(\\/|$)/.test(p)), health: paths.includes("/health") }; }`,
    pass: (r) => (!r.line && r.made.length === 0 && r.health ? null : "a door without made things still showed a made line or asked a made route") },

  { id: "made-task-view", made: true, widths: [390, 1440], probe: `async () => { ${MADE_PRELUDE} window.__hit = 0; window.alert = () => { window.__hit++; };
      await booted(); await leave();
      const line = await madeLine(); if (!line) return { line: false };
      // The log from here on: the same page runs every width, and an earlier width opened a piece.
      const madeAsked = (await asked()).includes("/made/active");
      await fetch("/__stub/reset", { method: "POST" }); await sleep(3500);
      // The feed and the folded line, before any piece is opened: no /media and no /hls, ever.
      const lineText = line.querySelector(".last-title")?.textContent ?? "";
      if (line.getAttribute("aria-expanded") !== "true") line.click();
      await until(() => document.querySelector("#feed .made-row"), 3000);
      const rows = [...document.querySelectorAll("#feed .made-row-words")].map((e) => e.textContent);
      const feedImgs = document.querySelectorAll("#feed img").length;
      const feedAsked = await asked(), mediaBeforeOpen = feedAsked.filter(isMedia);
      // Open: a task with one history entry; wide, it takes the conversation's column and the feed stays.
      const h0 = history.length;
      const opened = await openPiece(${JSON.stringify(P1)});
      const title = document.querySelector("#made .t-title")?.textContent ?? "";
      await until(() => document.querySelector("#made video"), 4000);
      const shape = madeLayout(), pushed = history.length > h0 || history.length === 50, stateMade = history.state?.hub === "made";
      const strayImgs = [...document.querySelectorAll("img")].filter((i) => !/^\\/media\\/[0-9a-f]{64}$/.test(i.getAttribute("src") ?? "")).length;
      // Back by the button, then by the browser, then forward again: the one way out, and back in.
      $("back").click(); await until(() => $("app").dataset.view !== "made", 4000); await sleep(100);
      const afterButton = $("app").dataset.view, stateAfterButton = history.state?.hub ?? null;
      await openPiece(${JSON.stringify(P1)});
      history.back(); await until(() => $("app").dataset.view !== "made", 4000); await sleep(100);
      const afterBrowser = $("app").dataset.view, playingAfter = [...document.querySelectorAll("video")].length;
      history.forward(); const forward = Boolean(await until(() => $("app").dataset.view === "made", 4000));
      await leave();
      return { line: true, lineText, rows, feedImgs, mediaBeforeOpen, madeAsked, feedAsked: feedAsked.length, opened, title, shape, pushed, stateMade, strayImgs,
        afterButton, stateAfterButton, afterBrowser, playingAfter, forward, hit: window.__hit }; }`,
    pass: (r, w) => {
      if (!r.line) return "no made line at the end of the feed";
      if (r.lineText !== "1 in flight, 2 waiting on you" || r.rows[0] !== `Waiting for you: ${EVIL}` || r.rows.length !== 3) return "the line or its rows say the wrong thing";
      if (!r.madeAsked || r.mediaBeforeOpen.length || r.feedImgs) return `the feed asked for media or drew an image: ${JSON.stringify(r.mediaBeforeOpen)}`;
      if (!r.opened || r.title !== EVIL || r.hit || r.strayImgs) return "the hostile title did not show as its characters, or became markup";
      if (r.shape.view !== "made" || !r.shape.made || r.shape.thread || r.shape.scrollX || r.shape.small.length) return `layout: ${JSON.stringify(r.shape)}`;
      if (w >= 1100 ? !r.shape.feed : r.shape.feed) return "the feed is not beside the task when wide, or not hidden when narrow";
      if (!r.pushed || !r.stateMade) return "opening a piece did not make its own history entry";
      const home = w >= 1100 ? "thread" : "feed";
      if (r.afterButton !== home || r.stateAfterButton === "made" || r.afterBrowser !== home || r.playingAfter !== 0) return "back by the button or the browser went to the wrong place, or left the film";
      return r.forward ? null : "forward did not reopen the piece";
    } },

  { id: "made-watch", made: true, widths: [390], probe: `async () => { ${MADE_PRELUDE} window.__hit = 0; window.alert = () => { window.__hit++; };
      await booted();
      if (!(await openPiece(${JSON.stringify(P1)}))) return { opened: false };
      const v = await until(() => document.querySelector("#made video"), 4000); if (!v) return { opened: true, video: false };
      const attrs = { src: v.getAttribute("src"), poster: v.getAttribute("poster"), preload: v.getAttribute("preload") ?? v.preload, controls: v.controls,
        pip: v.hasAttribute("disablepictureinpicture"), remote: v.hasAttribute("disableremoteplayback"), airplay: v.getAttribute("x-webkit-airplay"), inline: v.hasAttribute("playsinline"), tracks: v.querySelectorAll("track").length + v.textTracks.length };
      const from = document.querySelector("#made .m-from")?.textContent ?? "";
      const notes = [...document.querySelectorAll("#made .m-note-text")].map((e) => e.textContent);
      const answers = [...document.querySelectorAll("#made .m-answer")].map((e) => e.textContent);
      const changes = [...document.querySelectorAll("#made .m-row")].map((e) => (e.querySelector("button") ? "button:" : "text:") + e.textContent);
      const facts = [...document.querySelectorAll("#made .t-h")].map((e) => e.textContent);
      // Play: it opens where he left off on his iPhone (3 s in), and plays.
      v.muted = true; await v.play().catch(() => {});
      const playing = Boolean(await until(() => v.dataset.state === "playing" && v.currentTime > 3.2, 12000));
      const startedAt = v.currentTime;
      // A note's moment seeks to two seconds before it.
      document.querySelector("#made button.m-when")?.click(); await sleep(400);
      const afterSeek = v.currentTime;
      // Leaving the page: paused, and the source taken away; back: the source returns, still paused.
      window.dispatchEvent(new Event("pagehide")); await sleep(100);
      const away = { paused: v.paused, src: v.getAttribute("src") };
      window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })); await sleep(100);
      const back = { paused: v.paused, src: v.getAttribute("src") };
      const shape = madeLayout(), log = await asked();
      // A cut retention removed: its playlist and bytes answer 404, and the words say so.
      await leave(); await openPiece(${JSON.stringify(P3)});
      const gone = await until(() => document.querySelector("#made video"), 4000);
      if (gone) { gone.muted = true; await gone.play().catch(() => {}); }
      const purged = await until(() => { const w = document.querySelector("#made .m-play-words"); return w && !w.hidden && w.textContent !== "Loading the cut…" ? w.textContent : null; }, 10000);
      // A browser without HLS gets the design's words and no player, never a library.
      await leave();
      const real = HTMLMediaElement.prototype.canPlayType; HTMLMediaElement.prototype.canPlayType = () => "";
      await openPiece(${JSON.stringify(P1)});
      const noHls = { words: (await until(() => document.querySelector("#made .m-noplay"), 4000))?.textContent ?? "", video: document.querySelectorAll("#made video").length };
      HTMLMediaElement.prototype.canPlayType = real;
      await leave();
      return { opened: true, video: true, attrs, from, notes, answers, changes, facts, playing, startedAt, afterSeek, away, back, shape, purged, noHls, hit: window.__hit,
        hls: log.filter((p) => p.startsWith("/hls/")), media: log.filter((p) => p.startsWith("/media/")) }; }`,
    pass: (r) => {
      if (!r.opened || !r.video) return "the piece did not open with a player";
      const a = r.attrs;
      if (!/^\/hls\/[0-9a-f]{64}\.m3u8$/.test(a.src) || !/^\/media\/[0-9a-f]{64}$/.test(a.poster) || a.preload !== "none" || !a.controls || !a.pip || !a.remote || a.airplay !== "deny" || !a.inline || a.tracks !== 0) return `the player is not the system's own, kept in the window: ${JSON.stringify(a)}`;
      if (r.from !== "From 0:03 (iPhone)") return "the resume line is wrong";
      if (r.notes[0] !== EVIL || r.answers[0] !== "Sentinel: Mix lowered 6 dB under speech." || r.hit) return "notes did not show as their characters";
      if (!r.changes.includes("button:0:02 to 0:04 · Shot 2 changed") || !r.changes.includes("text:Words changed") || !r.facts.includes("Facts · 1 claim · 1 softened")) return "what changed or the facts are wrong";
      if (!r.playing || r.startedAt < 3) return "the film did not play from where he left off";
      if (Math.abs(r.afterSeek - 2) > 0.9) return "the note's moment did not seek two seconds before it";
      if (!r.away.paused || r.away.src !== null || !r.back.paused || r.back.src !== a.src) return "leaving the page did not pause and take the source away, or it did not come back paused";
      if (r.shape.scrollX || r.shape.small.length) return `layout: ${JSON.stringify(r.shape)}`;
      if (r.purged !== "This cut is no longer on the hub.") return "a removed cut did not say so";
      if (r.noHls.video !== 0 || !/Safari/.test(r.noHls.words)) return "a browser without HLS did not get the fallback words";
      return r.hls.length && r.media.length ? null : "the film's playlist or bytes were never asked for";
    } },
];

const checks: Check[] = [
  { id: "ISC-83", widths: [390], probe: `async () => { await booted(); await other("approve tall", "hold");
      const card = await until(() => document.querySelector(".card.approval")); if (!card) return { card: false };
      const yes = card.querySelector(".act.primary"), detail = card.querySelector(".approval-detail"), gate = card.querySelector(".approval-gate");
      await sleep(1800);
      const before = { disabled: yes.disabled, gate: gate.textContent, gateShown: !gate.classList.contains("met") };
      detail.scrollTop = detail.scrollHeight; detail.dispatchEvent(new Event("scroll"));
      card.scrollIntoView({ block: "end" });
      const enabled = await until(() => !yes.disabled, 4000);
      card.querySelector(".act:not(.primary)").click();
      const gone = await until(async () => !(await feedItems()).some((i) => i.approval), 5000);
      return { card: true, before, enabledAfterScroll: Boolean(enabled), deniedClosed: Boolean(gone) }; }`,
    pass: (r) => (r.card && r.before.disabled && /Scroll to the end/.test(r.before.gate) && r.before.gateShown && r.enabledAfterScroll && r.deniedClosed ? null : "Approve was not held until the end of the action was on screen") },

  { id: "ISC-94", widths: [390], probe: `async () => { await booted(); await other("long", "all"); $("view").click(); await sleep(1500);
      const thread = $("thread"); let heldAt = -1;
      for (let i = 0; i < 6 && Math.abs(heldAt - 300) > 2; i++) { thread.scrollTop = 300; thread.dispatchEvent(new Event("scroll")); await sleep(800); heldAt = thread.scrollTop; }
      await other("slow 1", "none");
      const card = await until(async () => (await feedItems()).find((i) => i.kind === "reply"), 8000); if (!card) return { card: false };
      const row = await until(() => document.querySelector('[data-row="' + card.row_id + '"]'), 5000); if (!row) return { card: true, row: false };
      const vh = thread.clientHeight, top = row.offsetTop, h = row.offsetHeight;
      const place = (frac) => { thread.scrollTop = top - vh + h * frac; };
      const keptBeforePlace = (await feedItems()).some((i) => i.id === card.id), atArrival = { heldAt, scrollTop: thread.scrollTop, rowTop: top, vh, h };
      place(0.2); await sleep(1500);
      const r1 = row.getBoundingClientRect(), t1 = thread.getBoundingClientRect();
      const shown20 = Math.max(0, Math.min(r1.bottom, t1.bottom) - Math.max(r1.top, t1.top)) / h;
      const keptAt20 = (await feedItems()).some((i) => i.id === card.id);
      thread.scrollTop = thread.scrollHeight; 
      const cleared = await until(async () => !(await feedItems()).some((i) => i.id === card.id), 6000);
      return { card: true, row: true, keptBeforePlace, atArrival, shown20: Math.round(shown20 * 100) / 100, keptAt20, clearedWhenFull: Boolean(cleared) }; }`,
    pass: (r) => (r.card && r.row && r.shown20 > 0.05 && r.shown20 < 0.6 && r.keptAt20 && r.clearedWhenFull ? null : "the card was not kept at a partial view and cleared at a full one") },

  { id: "ISC-98", widths: [390], probe: `async () => { await booted(); await other("approve-late 2", "hold"); await sleep(300);
      $("view").click(); sendUI("hello from the waiting device");
      const t0 = Date.now(); let raised = 0;
      const seen = await until(async () => { if (!raised && (await feedItems()).some((i) => i.approval)) raised = Date.now(); return raised && document.querySelector(".card.approval .countdown") ? Date.now() : 0; }, 12000);
      if (!seen) return { card: false, raised: Boolean(raised) };
      const c = () => document.querySelector(".card.approval .countdown").textContent;
      const a = c(); await sleep(2100); const b = c();
      for (const i of (await feedItems()).filter((i) => i.approval)) await fetch("/approve", { method: "POST", headers: { "content-type": "application/json", "x-hub-token": await token() }, body: JSON.stringify({ id: i.approval.id, decision: "denied", hash: i.approval.hash, device: "macbook-test" }) });
      return { card: true, msToShow: seen - raised, first: a, later: b, waitedMs: raised - t0 }; }`,
    pass: (r) => (r.card && r.msToShow <= 5000 && r.first !== r.later ? null : "the card was late on the waiting device, or its countdown stood still") },

  { id: "ISC-102", widths: [390, 1440], probe: `async () => { await booted();
      const st = $("status"), seen = []; const rec = () => { const w = st.hidden ? "" : st.textContent; if (w && seen.at(-1) !== w) seen.push(w); };
      new MutationObserver(rec).observe(st, { childList: true, characterData: true, subtree: true, attributes: true }); rec();
      const page = await (await fetch("/")).text();
      // A synthetic microphone: a real MediaStream of noise, so the app's own recorder runs and has bytes to send.
      const ac = new AudioContext(), dest = ac.createMediaStreamDestination(), buf = ac.createBuffer(1, ac.sampleRate * 2, ac.sampleRate);
      const ch = buf.getChannelData(0); for (let i = 0; i < ch.length; i++) ch[i] = Math.random() * 2 - 1;
      const src = ac.createBufferSource(); src.buffer = buf; src.loop = true; src.connect(dest); src.start();
      await Promise.race([ac.resume(), sleep(500)]);
      // A browser with no person at it keeps an audio context asleep, so the recorder would get no sound.
      // Then the recorder itself is stood in for; the app's press, release and status code still run.
      const mic = ac.state === "running" ? "noise" : "stand-in recorder";
      if (mic !== "noise") window.MediaRecorder = class { static isTypeSupported() { return true; } constructor() { this.mimeType = "audio/webm"; this.state = "inactive"; } start() { this.state = "recording"; } stop() { this.state = "inactive"; this.ondataavailable?.({ data: new Blob([new Uint8Array(4000)], { type: "audio/webm" }) }); this.onstop?.(); } };
      navigator.mediaDevices.getUserMedia = async () => dest.stream;
      sendUI("think 2"); await until(() => seen.includes("Thinking"), 4000); await until(() => st.hidden, 8000);
      sendUI("tool 2"); await until(() => seen.some((w) => /command|tool|Running|Working/i.test(w)), 6000);
      const during = st.getBoundingClientRect();
      await until(() => st.hidden, 8000);
      const talk = $("talk"); await until(() => !talk.hidden, 3000);
      const down = (t) => talk.dispatchEvent(new PointerEvent(t, { bubbles: true, pointerId: 7, isPrimary: true, button: 0, pointerType: "touch" }));
      down("pointerdown"); await until(() => seen.includes("Listening"), 4000); await sleep(3000); down("pointerup");
      await until(() => seen.includes("Transcribing"), 4000); await until(() => st.hidden || $("message").value, 5000);
      $("speak").click(); await sleep(200); sendUI("say it"); await until(() => seen.includes("Speaking"), 8000);
      return { seen, mic, heard: $("message").value, notice: $("notice").hidden ? "" : $("notice").textContent, hint: $("hint").hidden ? "" : $("hint").textContent, staticConnecting: /id="status">Connecting</.test(page), statusWidth: Math.round(during.width), inView: during.left >= 0 && during.right <= innerWidth }; }`,
    pass: (r) => { const need = ["Listening", "Transcribing", "Speaking"]; const missing = need.filter((w) => !r.seen.includes(w));
      if (!r.staticConnecting) missing.push("Connecting"); if (!r.seen.some((w: string) => /Thinking|Writing/i.test(w))) missing.push("Thinking"); if (!r.seen.some((w: string) => /command|tool|Running/i.test(w))) missing.push("a named tool");
      return missing.length === 0 && r.statusWidth > 0 && r.inView ? null : `status words missing or off screen: ${missing.join(", ") || "none missing, but not in view"}`; } },

  { id: "ISC-104", widths: [390], probe: `async () => { const html = await (await fetch("/")).text();
      // The page as it is before any script has run: the same markup and styles, scripts not allowed.
      const f = document.createElement("iframe"); f.setAttribute("sandbox", "allow-same-origin"); f.style.cssText = "position:fixed;left:0;top:0;width:390px;height:844px;border:0;z-index:99999";
      f.srcdoc = html.replace("<head>", '<head><base href="' + location.origin + '/">'); document.body.append(f);
      await new Promise((r) => f.addEventListener("load", r)); await sleep(400);
      const d = f.contentDocument, sk = d.querySelector("#feed .skeleton"), bars = sk ? [...sk.children].map((s) => Math.round(s.getBoundingClientRect().height)) : [];
      const words = [...d.querySelectorAll("h1,h2,#status,#view")].filter((e) => e.getBoundingClientRect().height > 0).map((e) => e.textContent.trim());
      const bg = getComputedStyle(d.body).backgroundColor; f.remove();
      return { skeleton: Boolean(sk), bars, words, bg }; }`,
    pass: (r) => (r.skeleton && r.bars.length >= 3 && r.bars.every((h: number) => h > 0) && r.words.includes("Sentinel") && r.words.includes("Needs you") ? null : "the page before script is blank or has no placeholder") },

  { id: "ISC-105", widths: [390, 1440], probe: `async () => { await booted(); await sleep(300);
      const vis = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== "hidden" && r.left < innerWidth && r.right > 0; };
      const fp = $("feed-pane"), tp = $("thread-pane"), a = fp.getBoundingClientRect(), b = tp.getBoundingClientRect();
      const bar = document.querySelector(".bar-in").getBoundingClientRect(), col = (vis(fp) ? fp.querySelector(".col") : tp.querySelector(".col")).getBoundingClientRect();
      const pad = (e) => parseFloat(getComputedStyle(e).paddingLeft);
      return { feed: vis(fp), thread: vis(tp), sideBySide: vis(fp) && vis(tp) && a.right <= b.left + 1, barLeft: Math.round(bar.left + pad(document.querySelector(".bar-in"))), colLeft: Math.round(col.left + pad(vis(fp) ? fp.querySelector(".col") : tp.querySelector(".col"))), scrollX: document.documentElement.scrollWidth > innerWidth }; }`,
    pass: (r, w) => { const edges = Math.abs(r.barLeft - r.colLeft) <= 1; if (r.scrollX) return "the page scrolls sideways";
      if (w >= 1100) return r.sideBySide && edges ? null : "feed and conversation are not side by side with the header on the content's edge";
      return r.feed !== r.thread && edges ? null : "more than one surface at a narrow width, or the header is off the content's edge"; } },

  { id: "ISC-106", widths: [390], probe: `async () => { await booted(); const talk = $("talk"), send = $("send"); await until(() => !talk.hidden, 4000);
      const shown = (e) => !e.hidden && e.getBoundingClientRect().width > 0;
      const empty = { talk: shown(talk), send: shown(send) }, rt = talk.getBoundingClientRect();
      const cs = getComputedStyle(talk), before = getComputedStyle(talk, "::before");
      const icon = [cs.backgroundImage, cs.maskImage || cs.webkitMaskImage, before.backgroundImage, before.maskImage || before.webkitMaskImage, talk.innerHTML].join(" ");
      type("hello"); await sleep(150); const typed = { talk: shown(talk), send: shown(send) }, rs = send.getBoundingClientRect(); type(""); await sleep(150);
      const ev = (t) => talk.dispatchEvent(new PointerEvent(t, { bubbles: true, pointerId: 3, isPrimary: true, button: 0, pointerType: "touch" }));
      ev("pointerdown"); await sleep(60); ev("pointerup");
      const hint = await until(() => (!$("hint").hidden && $("hint").textContent) || "", 3000);
      return { empty, typed, samePlace: Math.abs(rt.left - rs.left) < 1 && Math.abs(rt.top - rs.top) < 1 && Math.abs(rt.width - rs.width) < 1, hasIcon: /svg|url\\(/.test(icon), label: talk.getAttribute("aria-label"), hint, rows: (await (await fetch("/thread?tail=5")).json()).rows.length }; }`,
    pass: (r) => (r.empty.talk && !r.empty.send && !r.typed.talk && r.typed.send && r.samePlace && r.hasIcon && /hold/i.test(r.hint || "") && r.rows === 0 ? null : "talk and send do not share one slot, the microphone is missing, or a short tap gave no hint") },

  { id: "ISC-107", widths: [390], probe: `async () => { await booted(); await other("slow 1", "none");
      await until(async () => (await feedItems()).some((i) => i.kind === "reply"), 8000);
      await other("approve", "hold");
      const card = await until(() => document.querySelector(".card.approval"), 8000); if (!card) return { card: false };
      await until(() => document.querySelectorAll("#feed .card").length >= 2, 4000);
      const cards = [...document.querySelectorAll("#feed .card")].filter((c) => c.getBoundingClientRect().height > 0).sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top);
      const firstIsApproval = cards[0]?.classList.contains("approval"), count = cards.length;
      $("view").click(); await sleep(400);
      const line = $("waiting-line"), lineShown = !line.hidden && line.getBoundingClientRect().height > 0, lineText = line.textContent;
      line.click(); await sleep(500);
      const r = document.querySelector(".card.approval")?.getBoundingClientRect();
      const opened = Boolean(r && r.height > 0 && r.top < innerHeight && r.bottom > 0);
      for (const i of (await feedItems()).filter((i) => i.approval)) await fetch("/approve", { method: "POST", headers: { "content-type": "application/json", "x-hub-token": await token() }, body: JSON.stringify({ id: i.approval.id, decision: "denied", hash: i.approval.hash, device: "macbook-test" }) });
      return { card: true, count, firstIsApproval, lineShown, lineText, opened }; }`,
    pass: (r) => (r.card && r.count >= 2 && r.firstIsApproval && r.lineShown && r.opened ? null : "the waiting approval is not first in the feed, or the conversation has no line that opens it") },

  { id: "ISC-108", widths: [390], probe: `async () => { await booted(); const an = $("announce"), writes = [];
      new MutationObserver(() => { const t = an.textContent.trim(); if (t) writes.push(t.slice(0, 60)); }).observe(an, { childList: true, characterData: true, subtree: true });
      const live = [...document.querySelectorAll("[aria-live],[role=status],[role=log]")].map((e) => e.id || e.className);
      const inLive = (e) => Boolean(e.closest("[aria-live],[role=status],[role=log],[role=alert]"));
      $("view").click(); sendUI("slow 2");
      const bubble = await until(() => document.querySelector("#live-area > *"), 4000); const liveBubbleAnnounced = bubble ? inLive(bubble) : null;
      await until(() => !$("stop").hidden, 3000); await until(() => $("stop").hidden, 9000); await sleep(800);
      return { live, writes, liveBubbleAnnounced, rowsAnnounced: inLive($("rows")) }; }`,
    pass: (r) => (r.live.length === 1 && r.live[0] === "announce" && r.writes.length === 1 && r.liveBubbleAnnounced === false && r.rowsAnnounced === false ? null : "a reply is announced more or less than once") },
];

/**
 * ISC-110 in a real browser: Chrome's own software authenticator stands in for Face ID, so the page's real
 * passkey calls run. It is driven over the same debugging port, in one session, because the authenticator
 * lives only as long as the session that made it.
 */
async function passkeyCheck(): Promise<string[]> {
  dev("stop");
  const up = devWithPasskey("start", "--fresh");
  if (!up.ok) return ["FAIL ISC-110  the local door did not start"];
  run([VV, "ensure"]);
  const pages = (await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json()) as Array<{ type: string; webSocketDebuggerUrl: string }>;
  const page = pages.find((p) => p.type === "page");
  if (!page) return ["FAIL ISC-110  no page in the verification browser"];
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let n = 0; const waiting = new Map<number, (v: any) => void>();
  ws.onmessage = (m) => { const d = JSON.parse(String(m.data)); if (d.id && waiting.has(d.id)) { waiting.get(d.id)!(d); waiting.delete(d.id); } };
  const cdp = (method: string, params: unknown = {}) => new Promise<any>((res, rej) => { const id = ++n; waiting.set(id, (d) => (d.error ? rej(new Error(`${method}: ${d.error.message}`)) : res(d.result))); ws.send(JSON.stringify({ id, method, params })); });
  const evaluate = async (body: string) => { const r = await cdp("Runtime.evaluate", { expression: `(async () => { ${PRELUDE}\n ${body} })()`, awaitPromise: true, returnByValue: true, userGesture: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? "the page threw"); return r.result.value; };
  try {
    await cdp("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    await cdp("WebAuthn.enable", { enableUI: false });
    const { authenticatorId } = await cdp("WebAuthn.addVirtualAuthenticator", { options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
    await cdp("Page.navigate", { url: URL_ });
    await Bun.sleep(1500);
    const r = await evaluate(`await booted();
      const setup = await until(() => document.querySelector(".card.setup"), 5000);
      const before = { setupCard: Boolean(setup), codeBox: Boolean(setup?.querySelector(".setup-code")), text: setup?.querySelector(".setup-text")?.textContent ?? "" };
      const box = setup?.querySelector(".setup-code"); if (box) { box.value = "000000"; }
      setup?.querySelector(".act.primary").click();
      const wrong = await until(() => (!$("notice").hidden && $("notice").textContent) || "", 4000);
      if (box) { box.value = "123456"; }
      setup?.querySelector(".act.primary").click();
      const enrolled = await until(async () => (await (await fetch("/passkey")).json()).enrolled && !document.querySelector(".card.setup"), 8000);
      const act = async (label) => { await other(label, "hold"); const card = await until(() => document.querySelector(".card.approval"), 8000); if (!card) return null;
        const d = card.querySelector(".approval-detail"); d.scrollTop = d.scrollHeight; d.dispatchEvent(new Event("scroll")); card.scrollIntoView({ block: "end" });
        await until(() => !card.querySelector(".act.primary").disabled && !card.querySelector(".act.primary").classList.contains("arming"), 5000); return card; };
      const pendingIds = async () => (await feedItems()).filter((i) => i.approval).map((i) => i.approval);
      const c1 = await act("approve"); if (!c1) return { before, enrolled: Boolean(enrolled), card: false };
      const a1 = (await pendingIds())[0];
      const bare = await fetch("/approve", { method: "POST", headers: { "content-type": "application/json", "x-hub-token": await token() }, body: JSON.stringify({ id: a1.id, decision: "approved", hash: a1.hash, device: "probe" }) });
      const stillWaiting = (await pendingIds()).length === 1;
      c1.querySelector(".act.primary").click();
      const approved = await until(async () => (await pendingIds()).length === 0, 8000);
      const said = await until(async () => (await (await fetch("/thread?tail=6")).json()).rows.find((x) => /Approved, and it ran/.test(x.text)), 8000);
      return { before, wrongCode: wrong, enrolled: Boolean(enrolled), card: true, bareStatus: bare.status, stillWaiting, approved: Boolean(approved), ran: Boolean(said) };`);
    // The same person check now fails, as when Face ID does not match: the approval must not go through.
    await cdp("WebAuthn.setUserVerified", { authenticatorId, isUserVerified: false });
    const r2 = await evaluate(`await other("approve", "hold"); const card = await until(() => document.querySelector(".card.approval"), 8000); if (!card) return { card: false };
      const d = card.querySelector(".approval-detail"); d.scrollTop = d.scrollHeight; d.dispatchEvent(new Event("scroll")); card.scrollIntoView({ block: "end" });
      const yes = card.querySelector(".act.primary"); await until(() => !yes.disabled && !yes.classList.contains("arming"), 5000); yes.click();
      const notice = await until(() => (!$("notice").hidden && /cancelled/.test($("notice").textContent) && $("notice").textContent) || "", 15000);
      const waiting = (await feedItems()).filter((i) => i.approval);
      for (const i of waiting) await fetch("/approve", { method: "POST", headers: { "content-type": "application/json", "x-hub-token": await token() }, body: JSON.stringify({ id: i.approval.id, decision: "denied", hash: i.approval.hash, device: "probe" }) });
      const said = await until(async () => (await (await fetch("/thread?tail=6")).json()).rows.filter((x) => /Approved, and it ran/.test(x.text)).length, 3000);
      return { card: true, notice, stillWaiting: waiting.length === 1, ranCount: said || 0 };`);
    const ok = r.before.setupCard && r.before.codeBox && /not right/.test(r.wrongCode || "") && r.enrolled && r.card && r.bareStatus === 403 && r.stillWaiting && r.approved && r.ran && r2.card && r2.stillWaiting && r2.ranCount === 1 && /passkey/i.test(r2.notice || "");
    return [`${ok ? "PASS" : "FAIL"} ISC-110  390px  ${JSON.stringify({ ...r, failedCheck: r2 })}`];
  } catch (e) { return [`FAIL ISC-110  ${e instanceof Error ? e.message : String(e)}`]; }
  finally { try { await cdp("WebAuthn.disable"); await cdp("Emulation.clearDeviceMetricsOverride"); } catch { /* the session is going away */ } ws.close(); dev("stop"); }
}

/** One page of the verification browser over its debugging port: raw CDP calls and an evaluate that awaits. */
async function cdpPage(): Promise<{ cdp: (method: string, params?: unknown) => Promise<any>; evaluate: (body: string) => Promise<any>; close: () => void } | null> {
  run([VV, "ensure"]);
  const pages = (await (await fetch(`http://127.0.0.1:${CDP_PORT}/json/list`)).json()) as Array<{ type: string; webSocketDebuggerUrl: string }>;
  const page = pages.find((p) => p.type === "page");
  if (!page) return null;
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  let n = 0; const waiting = new Map<number, (v: any) => void>();
  ws.onmessage = (m) => { const d = JSON.parse(String(m.data)); if (d.id && waiting.has(d.id)) { waiting.get(d.id)!(d); waiting.delete(d.id); } };
  const cdp = (method: string, params: unknown = {}) => new Promise<any>((res, rej) => {
    const id = ++n;
    const t = setTimeout(() => { waiting.delete(id); rej(new Error(`${method}: no answer in 90 s`)); }, 90_000);
    waiting.set(id, (d) => { clearTimeout(t); if (d.error) rej(new Error(`${method}: ${d.error.message}`)); else res(d.result); });
    ws.send(JSON.stringify({ id, method, params }));
  });
  const evaluate = async (body: string) => { const r = await cdp("Runtime.evaluate", { expression: `(async () => { ${PRELUDE}\n ${body} })()`, awaitPromise: true, returnByValue: true, userGesture: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? "the page threw"); return r.result.value; };
  return { cdp, evaluate, close: () => ws.close() };
}

/** Where made-real saves what it saw. */
const SHOTS = process.env.HUB_MADE_SHOTS ?? join(tmp, "shots");

/**
 * made-real: the web app against the real made routes, no stub. tools/made-demo.ts makes a draft cut from a
 * generated test video with ffmpeg, ingests it through hub-made's own listener (every check applied), starts
 * door/made-main.ts on its socket and a real door that serves the built app. This opens the piece from the made
 * line and proves the browser plays it through the door's own playlists and byte ranges: the clock advances, the
 * picture has a size, a seek lands and plays on. Then a typed note at the playhead, through the real note route,
 * is listed. A screenshot of each width is saved and named.
 */
async function madeRealCheck(): Promise<string[]> {
  const ffmpeg = Bun.which("ffmpeg");
  if (!ffmpeg || !Bun.which("ffprobe")) return ["FAIL made-real  ffmpeg or ffprobe is not on PATH: there is nothing to ingest"];
  const src = join(tmp, "made-real.mp4");
  const made = spawnSync(ffmpeg, ["-nostdin", "-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=1280x720:rate=30:duration=12", "-f", "lavfi", "-i", "sine=frequency=440:duration=12", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", src], { encoding: "utf8", timeout: 120_000 });
  if (made.status !== 0) return [`FAIL made-real  ffmpeg could not make the test video: ${(made.stderr ?? "").trim().slice(0, 300)}`];
  const built = run([join(ROOT, "deploy", "build-app.ts")]);
  if (!built.ok) return [`FAIL made-real  the app did not build: ${built.out.trim().slice(-300)}`];
  const demo = Bun.spawn([process.execPath, join(ROOT, "tools", "made-demo.ts"), src, "Real route: <img src=x onerror=alert(1)>"], { stdout: "pipe", stderr: "pipe" });
  const reader = demo.stdout.getReader(), dec = new TextDecoder();
  let text = "";
  let ready: { port: number; piece: string; sha: string; app: boolean } | null = null;
  const deadline = Date.now() + 180_000;
  while (!ready && Date.now() < deadline) {
    const chunk = await Promise.race([reader.read(), Bun.sleep(deadline - Date.now()).then(() => null)]);
    if (!chunk || chunk.done) break;
    text += dec.decode(chunk.value);
    const m = /\[made-demo\] ready port=(\d+) piece=([0-9A-Z]{26}) sha=([0-9a-f]{64}) app=(yes|no)/.exec(text);
    if (m) ready = { port: Number(m[1]), piece: m[2]!, sha: m[3]!, app: m[4] === "yes" };
  }
  reader.releaseLock();
  const stopDemo = async () => { demo.kill("SIGTERM"); await Promise.race([demo.exited, Bun.sleep(5000)]); };
  if (!ready) { const err = await new Response(demo.stderr).text().catch(() => ""); await stopDemo(); return [`FAIL made-real  the demo did not come up: ${(text + err).trim().slice(-400)}`]; }
  if (!ready.app) { await stopDemo(); return ["FAIL made-real  the demo door does not serve the app"]; }
  const page = await cdpPage();
  if (!page) { await stopDemo(); return ["FAIL made-real  no page in the verification browser"]; }
  mkdirSync(SHOTS, { recursive: true });
  const out: string[] = [];
  const base = `http://localhost:${ready.port}/`;
  try {
    for (const width of [390, 1440]) {
      await page.cdp("Emulation.setDeviceMetricsOverride", { width, height: width < 1100 ? 844 : 900, deviceScaleFactor: width < 1100 ? 2 : 1, mobile: width < 1100 });
      await page.cdp("Page.enable");
      await page.cdp("Page.navigate", { url: base });
      for (let i = 0; i < 40; i++) { await Bun.sleep(250); try { if ((await page.evaluate(`return document.readyState`)) === "complete") break; } catch { /* mid-navigation */ } }
      const r = await page.evaluate(madeRealProbe(ready.piece, ready.sha, width));
      const file = join(SHOTS, `real-${width}.png`);
      const shot = await page.cdp("Page.captureScreenshot", { format: "png" });
      if (shot?.data) writeFileSync(file, Buffer.from(shot.data, "base64"));
      // Leave the piece so the film stops before the next width loads the page again.
      await page.evaluate(`if ($("app").dataset.view === "made") $("back").click(); await sleep(300); return true;`);
      const why = madeRealPass(r, ready.sha);
      out.push(`${why ? "FAIL" : "PASS"} made-real  ${width}px  ${why ? why + " · " : ""}${JSON.stringify({ ...r, shot: shot?.data ? file : null })}`);
    }
  } catch (e) { out.push(`FAIL made-real  ${e instanceof Error ? e.message : String(e)}`); }
  finally { try { await page.cdp("Emulation.clearDeviceMetricsOverride"); } catch { /* the session is going away */ } page.close(); await stopDemo(); }
  return out;
}

/** In the page, at one width: open the real piece from the made line, play it, seek it, and say what happened. */
function madeRealProbe(piece: string, sha: string, width: number): string {
  return `${MADE_PRELUDE.replace(/^const asked[^\n]*\n/m, "")}
    window.__hit = 0; window.alert = () => { window.__hit++; };
    try { localStorage.clear(); } catch {}
    await booted();
    const line = await madeLine(); if (!line) return { line: false };
    if (line.getAttribute("aria-expanded") !== "true") line.click();
    const row = await until(() => document.querySelector('[data-mkey="row:${piece}"]'), 4000); if (!row) return { line: true, row: false };
    row.click();
    const opened = Boolean(await until(() => $("app").dataset.view === "made" && document.querySelector("#made .t-title")?.textContent !== "Opening…", 8000));
    const v = await until(() => document.querySelector("#made video"), 6000); if (!v) return { line: true, row: true, opened, video: false };
    const title = document.querySelector("#made .t-title")?.textContent ?? "";
    const src = v.getAttribute("src");
    v.muted = true;
    await v.play().catch(() => {});
    const t0 = v.currentTime;
    // Playing: the clock moves past a second beyond where it started, and the picture has a size.
    const advanced = Boolean(await until(() => v.currentTime > t0 + 1 && v.videoWidth > 0, 20000));
    const size = { w: v.videoWidth, h: v.videoHeight, ready: v.readyState };
    const a = v.currentTime; await sleep(1200); const b = v.currentTime;
    // A seek forward lands within half a second and plays on from there.
    const target = 8;
    const seeked = new Promise((r) => v.addEventListener("seeked", () => r(true), { once: true }));
    v.currentTime = target;
    const landed = await Promise.race([seeked, sleep(10000).then(() => false)]);
    const at = v.currentTime;
    const playsOn = Boolean(await until(() => v.currentTime > at + 0.5, 8000));
    // Back to the middle and hold still, so the screenshot shows a frame of the cut.
    v.currentTime = 4; await Promise.race([new Promise((r) => v.addEventListener("seeked", r, { once: true })), sleep(5000)]);
    v.pause(); await sleep(400);
    // Note mode (§ 4.4): focusing the composer pins the moment; Return saves through the real note route.
    const box = $("message");
    const noteRowOf = (words) => [...document.querySelectorAll("#made .m-note")].find((li) => li.querySelector(".m-note-text")?.textContent === words);
    const typeNote = async (words) => {
      box.focus(); await sleep(150);
      const placeholder = box.placeholder;
      box.value = words; box.dispatchEvent(new Event("input", { bubbles: true }));
      box.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      const li = await until(() => noteRowOf(words), 8000);
      return { placeholder, li };
    };
    const hostile = "Tighten here ${width} <img src=x onerror=alert(2)>";
    const a1 = await typeNote(hostile);
    const note = a1.li ? { placeholder: a1.placeholder, when: a1.li.querySelector(".m-when")?.textContent, state: a1.li.querySelector(".m-note-state")?.textContent, imgs: a1.li.querySelectorAll("img").length, withdraw: a1.li.querySelector(".m-withdraw")?.getAttribute("aria-label") ?? null, box: box.value, sendLabel: $("send").getAttribute("aria-label") } : { placeholder: a1.placeholder };
    // A second note: made about the whole cut from its context menu, then withdrawn with Undo's window.
    const second = "Whole cut check ${width}";
    const b1 = await typeNote(second);
    let whole = null, withdrawn = null;
    if (b1.li) {
      b1.li.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
      const wc = await until(() => b1.li.querySelector(".m-wholecut"), 2000);
      wc?.click();
      whole = await until(() => { const li = noteRowOf(second); const w = li?.querySelector(".m-when")?.textContent; return w === "Whole cut" ? w : ""; }, 6000) || noteRowOf(second)?.querySelector(".m-when")?.textContent || null;
      noteRowOf(second)?.querySelector(".m-withdraw")?.click();
      await sleep(100);
      const during = { gone: !noteRowOf(second), toast: !$("toast").hidden && $("toast-text").textContent };
      const committed = await until(() => { const li = noteRowOf(second); return li && li.querySelector(".m-note-state")?.textContent === "Withdrawn" ? true : false; }, 9000);
      withdrawn = { ...during, committed: Boolean(committed), toastAfter: $("toast").hidden };
    }
    box.blur(); await sleep(200);
    const paths = performance.getEntriesByType("resource").map((e) => new URL(e.name).pathname);
    const shape = madeLayout();
    return { line: true, row: true, opened, video: true, title, src, advanced, t0, size, a, b, landed, at, playsOn, state: v.dataset.state, error: v.error ? v.error.code : null,
      hls: paths.filter((p) => p.startsWith("/hls/")), media: [...new Set(paths.filter((p) => p.startsWith("/media/")))], stub: paths.some((p) => p.startsWith("/__stub")),
      note, noteWords: hostile, whole, withdrawn, watched: paths.includes("/made/${piece}/watched"), shape, hit: window.__hit, width: ${width} };`;
}

function madeRealPass(r: any, sha: string): string | null {
  if (!r.line) return "no made line: /health did not name made, or /made/active had nothing";
  if (!r.row || !r.opened || !r.video) return "the piece did not open with a player";
  if (r.title !== "Real route: <img src=x onerror=alert(1)>" || r.hit) return "the title did not show as its characters";
  if (r.src !== `/hls/${sha}.m3u8`) return `the player's source is not the full rendition's playlist: ${r.src}`;
  if (!r.advanced || r.b <= r.a || r.size.w !== 1280 || r.size.h !== 720) return "the film did not play: its clock did not advance, or it has no picture";
  if (!r.landed || Math.abs(r.at - 8) > 0.5 || !r.playsOn) return "seeking did not land, or the film did not play on after it";
  if (!r.hls.includes(`/hls/${sha}.m3u8`) || !r.hls.includes(`/hls/${sha}/media.m3u8`) || !r.media.includes(`/media/${sha}`) || r.stub) return "the bytes did not come through the door's own playlists and byte ranges";
  if (r.note?.placeholder !== "Note at 0:04" || r.note?.when !== "0:04" || r.note?.state !== "Saved" || r.note?.box !== "" || r.note?.sendLabel !== "Save Note") return "a typed note at the playhead was not saved and listed at 0:04";
  if (r.note.imgs || r.hit) return "a note's words became markup";
  if (r.note.withdraw !== `Withdraw note: ${r.noteWords}`) return "an open note has no Withdraw";
  if (r.whole !== "Whole cut") return "Make Whole-Cut Note did not clear the note's time";
  if (!r.withdrawn?.gone || r.withdrawn?.toast !== "Note withdrawn" || !r.withdrawn?.committed || !r.withdrawn?.toastAfter) return `withdraw with Undo did not hold back, then commit: ${JSON.stringify(r.withdrawn)}`;
  if (!r.watched) return "where he is in the film was not sent to /watched";
  if (r.shape.scrollX || r.shape.small.length) return `layout: ${JSON.stringify(r.shape)}`;
  return null;
}

/** test/made-stub.ts in front of the local door: its address once it listens, or null. */
async function madeStub(): Promise<{ url: string; stop: () => void } | null> {
  const p = Bun.spawn([process.execPath, join(ROOT, "test", "made-stub.ts"), "--door", `http://localhost:${PORT}`], { stdout: "pipe", stderr: "inherit" });
  const reader = p.stdout.getReader(), dec = new TextDecoder();
  let text = "";
  const timeout = new Promise<null>((r) => setTimeout(() => r(null), 60_000));
  while (true) {
    const chunk = await Promise.race([reader.read(), timeout]);
    if (!chunk || chunk.done) break;
    text += dec.decode(chunk.value);
    const m = /ready (\d+)/.exec(text);
    if (m) { reader.releaseLock(); return { url: `http://127.0.0.1:${m[1]}/`, stop: () => p.kill() }; }
  }
  p.kill();
  return null;
}

const want = process.argv.slice(2).filter((a) => a.startsWith("ISC-") || a.startsWith("made-"));
let failed = 0;
if (want.length === 0 || want.includes("ISC-110")) for (const line of await passkeyCheck()) { console.log(line); if (line.startsWith("FAIL")) failed++; }
if (want.length === 0 || want.includes("made-real")) for (const line of await madeRealCheck()) { console.log(line); if (line.startsWith("FAIL")) failed++; }
for (const c of [...checks, ...trainingChecks, ...madeChecks].filter((x) => want.length === 0 || want.includes(x.id))) {
  dev("stop");
  const up = run([join(ROOT, "deploy", "dev.ts"), "start", "--fresh", "--port", String(PORT)], { HUB_DEV_WINDOW_S: "60", ...(c.setup?.() ?? {}) });
  if (!up.ok) { console.log(`FAIL ${c.id}  the local door did not start: ${up.out.trim().split("\n").at(-1)}`); failed++; continue; }
  const stub = c.made ? await madeStub() : null;
  if (c.made && !stub) { console.log(`FAIL ${c.id}  the made stub did not start`); failed++; continue; }
  const file = join(tmp, `${c.id}.js`);
  writeFileSync(file, `async () => { ${PRELUDE}\n try { localStorage.clear(); } catch {}\n return await (${c.probe})(); }`);
  const r = run([VV, "probe", stub?.url ?? URL_, "--widths", c.widths.join(","), "--expr", `@${file}`]);
  stub?.stop();
  let verdicts: string[] = [];
  try {
    const parsed = JSON.parse(r.stdout.slice(r.stdout.indexOf("{")));
    const rows: Array<{ width: number; value: unknown }> = Array.isArray(parsed) ? parsed : (parsed.results ?? [parsed]);
    for (const row of rows) { const v = (row as any).value ?? (row as any).result ?? row; const why = c.pass(v, row.width); verdicts.push(`${why ? "FAIL" : "PASS"} ${c.id}  ${row.width}px  ${why ? why + " · " : ""}${JSON.stringify(v)}`); if (why) failed++; }
  } catch { verdicts = [`FAIL ${c.id}  could not read the probe's answer: ${r.out.trim().slice(-400)}`]; failed++; }
  for (const v of verdicts) console.log(v);
}
dev("stop");
process.exit(failed ? 1 : 0);
