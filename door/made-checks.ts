/**
 * made-checks.ts: the machine checks on a cut (MEDIA-DESIGN § 7.3 step 7, § 10 step 1.7).
 *
 * The pipeline's audit. Every check answers with its name, pass or fail, the number it measured, the unit
 * and the limit it was held to, never a bare boolean, so a failed piece's fix card and the record can say
 * exactly what was wrong ("Loudness -19.2 LUFS, wanted -14 ± 1").
 *
 *   duration           the cut against the narration: at least as long, and at most 3 s longer
 *   loudness           integrated loudness -14 LUFS ± 1 LU (EBU R128, what YouTube normalises to)
 *   true_peak          true peak at most -1.0 dBTP
 *   black_frames       no black stretch of 0.2 s or more anywhere
 *   cue_timing         every burned-in cue well formed, in order, inside the cut, and on its words' TTS timings
 *   cues_equal_script  the cue text, word for word, is the narrated script (F3)
 *   final_vs_draft     at each shot boundary the final matches the draft on both sides (SSIM ≥ 0.90),
 *                      except where the final's `changed` list says it was meant to differ
 *
 * Two layers. The evaluators (`check*`) are pure: numbers in, a CheckResult out. The measurers run ffmpeg
 * and ffprobe with a fixed argv built here from constants, worker-made paths and numbers only: no spec
 * string, label or text ever reaches an argv or a filter graph (M15). Every input is opened with the four
 * pinned options of § 7.1 (format forced to mp4, `-enable_drefs 0`, a codec allow-list, file and pipe only).
 * On the hub the measurers run inside `hub-probe@<job>` (op `checks`, § 7.1); this file is that op's code,
 * and the dispatcher passes it `/in` paths. Tests run it on the Mac against tiny generated fixtures.
 */
import { spawnSync } from "node:child_process";
import type { Change } from "./made-record";
import { Refused, strict } from "./made-strict";

// ── Results ─────────────────────────────────────────────────────────────────────────────────────────────
export const CHECK_NAMES = ["duration", "loudness", "true_peak", "black_frames", "cue_timing", "cues_equal_script", "final_vs_draft"] as const;
export type CheckName = (typeof CHECK_NAMES)[number];
export type CheckUnit = "ms" | "LUFS" | "dBTP" | "cues" | "words" | "ssim";
/** One check's verdict. `measured` is always a finite number; `limit` and `detail` are code's words, never media text. */
export interface CheckResult { name: CheckName; status: "pass" | "fail"; measured: number; unit: CheckUnit; limit: string; detail: string }
export interface Suite { status: "pass" | "fail"; results: CheckResult[]; not_run: Array<{ name: CheckName; why: string }> }

/** The limits, in one place. Changing one is a reviewed code change, never a setting (G6). */
export const LIMITS = {
  /** The cut may run past the narration by this much (title card, tail), never be shorter. */
  durationTailMs: 3000,
  loudnessLufs: -14, loudnessTolLu: 1.0,
  truePeakDbtp: -1.0,
  /** A black stretch this long or longer fails. Detection starts at 0.1 s. */
  blackMs: 200,
  cueMinMs: 500, cueMaxMs: 7000, cueChars: 84, cueLines: 2,
  /** A cue starts within this much of its first word, and does not end before its last word. */
  cueLeadMs: 150, cueTailMs: 50,
  ssimMin: 0.9,
  /** Frames compared this far before and after each boundary: more drift than this shows as a mismatch. */
  boundaryProbeMs: 80,
} as const;

const result = (name: CheckName, pass: boolean, measured: number, unit: CheckUnit, limit: string, detail: string): CheckResult => {
  if (!Number.isFinite(measured)) throw new Refused(`${name}: measured value is not a finite number`);
  return { name, status: pass ? "pass" : "fail", measured: Math.round(measured * 1000) / 1000, unit, limit, detail };
};
const sec = (ms: number) => `${(ms / 1000).toFixed(2)} s`;

// ── Pure evaluators ─────────────────────────────────────────────────────────────────────────────────────
/** The cut against the narration. Measured: cut minus narration, in ms. */
export function checkDuration(video_ms: number, narration_ms: number): CheckResult {
  strict.int(video_ms, 1, 3_600_000, "video_ms"); strict.int(narration_ms, 1, 3_600_000, "narration_ms");
  const d = video_ms - narration_ms;
  const ok = d >= 0 && d <= LIMITS.durationTailMs;
  return result("duration", ok, d, "ms", `0 to ${LIMITS.durationTailMs} ms longer than the narration`,
    d < 0 ? `The cut (${sec(video_ms)}) is shorter than the narration (${sec(narration_ms)}).` : `The cut runs ${sec(d)} past the narration.`);
}

/** Integrated loudness. A silent track measures -120 and fails. */
export function checkLoudness(lufs: number): CheckResult {
  const ok = Math.abs(lufs - LIMITS.loudnessLufs) <= LIMITS.loudnessTolLu;
  return result("loudness", ok, lufs, "LUFS", `${LIMITS.loudnessLufs} ± ${LIMITS.loudnessTolLu} LU`, lufs <= -70 ? "The sound is silent." : `Integrated loudness ${lufs.toFixed(1)} LUFS.`);
}

export function checkTruePeak(dbtp: number): CheckResult {
  return result("true_peak", dbtp <= LIMITS.truePeakDbtp, dbtp, "dBTP", `at most ${LIMITS.truePeakDbtp} dBTP`, `True peak ${dbtp.toFixed(1)} dBTP.`);
}

export interface BlackRun { start_ms: number; end_ms: number }
/** Measured: the longest black stretch in ms (0 when none). */
export function checkBlack(runs: BlackRun[]): CheckResult {
  let worst: BlackRun | null = null;
  for (const r of runs) if (!worst || r.end_ms - r.start_ms > worst.end_ms - worst.start_ms) worst = r;
  const len = worst ? worst.end_ms - worst.start_ms : 0;
  return result("black_frames", len < LIMITS.blackMs, len, "ms", `no black stretch of ${LIMITS.blackMs} ms or more`,
    worst ? `Longest black stretch ${sec(len)} from ${sec(worst.start_ms)}; ${runs.length} in all.` : "No black stretch.");
}

/** One burned-in cue, as the hub's cue code writes it from the TTS timings. */
export interface Cue { start_ms: number; end_ms: number; text: string }
/** One narrated word with its TTS timing, in script order. */
export interface Word { w: string; start_ms: number; end_ms: number }

/** The words of a text as the checks compare them: NFC, split on any whitespace, punctuation kept, case kept. */
export const wordsOf = (s: string): string[] => s.normalize("NFC").split(/\s+/u).filter(Boolean);

/**
 * Cue timing. Measured: the number of cues that break a rule. Rules: start before end; 0.5 to 7 s long;
 * no overlap and in order; inside the cut; at most 2 lines and 84 characters; and, mapped onto the TTS words
 * in order, each cue starts within 150 ms of its first word and ends no earlier than 50 ms before its last.
 * If the TTS words do not spell the cues, every cue past the first mismatch counts as broken.
 */
export function checkCueTiming(cues: Cue[], words: Word[], video_ms: number): CheckResult {
  const bad = new Set<number>(); const why: string[] = [];
  const mark = (i: number, w: string) => { if (!bad.has(i)) { bad.add(i); if (why.length < 3) why.push(`cue ${i + 1}: ${w}`); } };
  let k = 0;
  cues.forEach((c, i) => {
    const len = c.end_ms - c.start_ms;
    if (c.start_ms < 0 || len <= 0) mark(i, "ends before it starts");
    else if (len < LIMITS.cueMinMs || len > LIMITS.cueMaxMs) mark(i, `${sec(len)} long`);
    if (i > 0 && c.start_ms < cues[i - 1]!.end_ms) mark(i, "overlaps the cue before");
    if (c.end_ms > video_ms) mark(i, "runs past the end of the cut");
    if (Array.from(c.text).length > LIMITS.cueChars || c.text.split("\n").length > LIMITS.cueLines) mark(i, "too long to read");
    const toks = wordsOf(c.text);
    const mine = words.slice(k, k + toks.length);
    if (toks.length === 0 || mine.length !== toks.length || mine.some((w, j) => w.w.normalize("NFC") !== toks[j])) { mark(i, "its words are not the narration's next words"); k = Number.POSITIVE_INFINITY; return; }
    if (Math.abs(c.start_ms - mine[0]!.start_ms) > LIMITS.cueLeadMs) mark(i, `starts ${c.start_ms - mine[0]!.start_ms} ms off its first word`);
    if (c.end_ms < mine[mine.length - 1]!.end_ms - LIMITS.cueTailMs) mark(i, "ends before its last word is spoken");
    k += toks.length;
  });
  if (cues.length === 0) why.push("there are no cues");
  else if (Number.isFinite(k) && k !== words.length) why.push(`${words.length - k} narrated words have no cue`);
  const broken = bad.size + (cues.length === 0 || (Number.isFinite(k) && k !== words.length) ? 1 : 0);
  return result("cue_timing", broken === 0, broken, "cues", `every cue on its words, ${LIMITS.cueMinMs / 1000} to ${LIMITS.cueMaxMs / 1000} s, in order, inside the cut`,
    broken === 0 ? `${cues.length} cues on time.` : why.join("; "));
}

/**
 * The cue text equals the narrated script, word for word (punctuation and case included). Measured: the
 * number of word positions that differ, the length difference counted in.
 */
export function checkCuesEqualScript(cues: Cue[] | string[], narrated: string): CheckResult {
  const a = wordsOf(cues.map((c) => (typeof c === "string" ? c : c.text)).join(" ")), b = wordsOf(narrated);
  let diff = Math.abs(a.length - b.length), first = -1;
  for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) { diff++; if (first < 0) first = i; }
  if (first < 0 && a.length !== b.length) first = Math.min(a.length, b.length);
  const ok = diff === 0 && b.length > 0;
  return result("cues_equal_script", ok, b.length === 0 ? Math.max(1, a.length) : diff, "words", "0 words differ",
    ok ? `${b.length} words, equal.` : b.length === 0 ? "The narrated script is empty." : `${diff} words differ, first at word ${first + 1} (cues ${a.length} words, script ${b.length}).`);
}

export interface BoundarySample { boundary_ms: number; at_ms: number; ssim: number }
/** Final against draft at shot boundaries. Measured: the lowest SSIM sampled (1 when nothing was compared). */
export function checkFinalVsDraft(samples: BoundarySample[], skipped: number): CheckResult {
  let worst: BoundarySample | null = null;
  for (const s of samples) if (!worst || s.ssim < worst.ssim) worst = s;
  const low = worst ? worst.ssim : 1;
  const fails = samples.filter((s) => s.ssim < LIMITS.ssimMin);
  return result("final_vs_draft", fails.length === 0, low, "ssim", `SSIM at least ${LIMITS.ssimMin} on both sides of every unchanged boundary`,
    worst === null ? `No unchanged boundary to compare (${skipped} inside changed stretches).`
      : fails.length === 0 ? `${samples.length} frames match; ${skipped} boundaries changed on purpose.`
        : `${fails.length} of ${samples.length} frames differ; worst ${low.toFixed(3)} at ${sec(worst.at_ms)} by the boundary at ${sec(worst.boundary_ms)}.`);
}

/**
 * Where to compare: just before and just after each boundary, skipping any moment inside a stretch the final
 * changed on purpose (§ 3.3 `changed`). Boundaries are the final's shot starts after the first, in ms.
 */
export function boundaryProbes(boundaries_ms: number[], changed: Change[], video_ms: number): { probes: Array<{ boundary_ms: number; at_ms: number }>; skipped: number } {
  const probes: Array<{ boundary_ms: number; at_ms: number }> = []; let skipped = 0;
  for (const b of boundaries_ms) {
    strict.int(b, 1, 3_600_000, "boundary");
    const at = [b - LIMITS.boundaryProbeMs, b + LIMITS.boundaryProbeMs].filter((t) => t >= 0 && t < video_ms);
    const mine = at.filter((t) => !changed.some((c) => t >= c.from_ms - LIMITS.boundaryProbeMs && t <= c.to_ms + LIMITS.boundaryProbeMs));
    if (mine.length < at.length) skipped++;
    for (const t of mine) probes.push({ boundary_ms: b, at_ms: t });
  }
  return { probes, skipped };
}

// ── Strict readers for the cue and word parts ───────────────────────────────────────────────────────────
const CUES_MAX = 2000, WORDS_MAX = 20_000;
/** The captions part: `{"format":1,"cues":[{start_ms,end_ms,text}]}`, nothing else. */
export function parseCues(json: string): Cue[] {
  const o = strict.obj(JSON.parse(json), "cues file");
  strict.keys(o, ["format", "cues"]);
  if (o.format !== 1) strict.no("cues file format is not 1");
  return strict.arr(o.cues, "cues", CUES_MAX, 1).map((v, i) => {
    const c = strict.obj(v, `cue ${i + 1}`); strict.keys(c, ["start_ms", "end_ms", "text"]);
    return { start_ms: strict.int(c.start_ms, 0, 3_600_000, "start_ms"), end_ms: strict.int(c.end_ms, 0, 3_600_000, "end_ms"), text: strict.text(c.text, 200, "cue text", true) };
  });
}
/** The TTS word timings: `{"format":1,"words":[{w,start_ms,end_ms}]}`, nothing else. */
export function parseWords(json: string): Word[] {
  const o = strict.obj(JSON.parse(json), "words file");
  strict.keys(o, ["format", "words"]);
  if (o.format !== 1) strict.no("words file format is not 1");
  return strict.arr(o.words, "words", WORDS_MAX, 1).map((v, i) => {
    const c = strict.obj(v, `word ${i + 1}`); strict.keys(c, ["w", "start_ms", "end_ms"]);
    const w = strict.text(c.w, 100, "word");
    if (/\s/u.test(w)) strict.no("a word holds a space");
    return { w, start_ms: strict.int(c.start_ms, 0, 3_600_000, "start_ms"), end_ms: strict.int(c.end_ms, 0, 3_600_000, "end_ms") };
  });
}

// ── Measuring: fixed argv, pinned options ───────────────────────────────────────────────────────────────
/** The four pinned input options of § 7.1: forced format, no external data references, codecs, protocols. */
export const PINNED_INPUT = ["-f", "mp4", "-enable_drefs", "0", "-codec_whitelist", "h264,aac", "-protocol_whitelist", "file,pipe"] as const;
const HEAD = ["-hide_banner", "-nostdin", "-nostats"] as const;
/** Filter graphs are constants. Nothing from a spec, a label or a text is ever spliced into one. */
const AF_LOUDNESS = "loudnorm=I=-14:TP=-1:print_format=json";
const VF_BLACK = "blackdetect=d=0.1:pic_th=0.98:pix_th=0.10";
const FC_SSIM = "[0:v:0]scale=640:360,format=yuv420p[a];[1:v:0]scale=640:360,format=yuv420p[b];[a][b]ssim";

/** A path the worker or the dispatcher made: absolute, plain characters, no `..`, no option or protocol look. */
const PATH_RE = /^\/(?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]+$/;
export function mediaPath(p: string): string {
  if (typeof p !== "string" || p.length > 1024 || !PATH_RE.test(p) || p.split("/").some((s) => s === "." || s === "..")) throw new Refused("not a plain absolute media path");
  return p;
}
const secs = (ms: number) => { strict.int(ms, 0, 3_600_000, "time"); return (ms / 1000).toFixed(3); };

export const argv = {
  duration: (p: string) => ["-v", "error", ...PINNED_INPUT, "-show_entries", "format=duration", "-of", "json", mediaPath(p)],
  loudness: (p: string) => [...HEAD, ...PINNED_INPUT, "-i", mediaPath(p), "-map", "0:a:0", "-vn", "-af", AF_LOUDNESS, "-f", "null", "-"],
  black: (p: string) => [...HEAD, ...PINNED_INPUT, "-i", mediaPath(p), "-map", "0:v:0", "-an", "-vf", VF_BLACK, "-f", "null", "-"],
  ssim: (draft: string, final: string, at_ms: number) => [...HEAD, "-ss", secs(at_ms), ...PINNED_INPUT, "-i", mediaPath(draft), "-ss", secs(at_ms), ...PINNED_INPUT, "-i", mediaPath(final), "-filter_complex", FC_SSIM, "-frames:v", "1", "-an", "-f", "null", "-"],
} as const;

export interface Tools {
  /** Absolute paths, never a name looked up on PATH (M18). */
  ffmpeg: string; ffprobe: string; timeoutMs: number;
  /** The process runner; tests inject one to see the exact argv and options. */
  spawn?: typeof spawnSync;
}
/** The hub's binaries, the same pins as made-probe's HUB_BINS. A caller on another machine passes its own absolute paths. */
export const DEFAULT_TOOLS: Tools = { ffmpeg: "/usr/bin/ffmpeg", ffprobe: "/usr/bin/ffprobe", timeoutMs: 600_000 };
const TOOL_RE = /^\/(?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]+$/;

/**
 * The options every tool runs with: no shell, no stdin, and an empty environment, so nothing the caller's
 * environment carries (FFREPORT, AV_LOG_FORCE_*, LD_PRELOAD, a PATH) reaches the measured tool (M5).
 */
export const spawnOptions = (t: Tools) => ({ encoding: "utf8" as const, stdio: ["ignore", "pipe", "pipe"] as ["ignore", "pipe", "pipe"], timeout: t.timeoutMs, maxBuffer: 1 << 24, env: {}, shell: false });

/** Runs a tool with no shell. Anything but a clean exit 0 is a measurement that did not happen, and throws. */
function run(cmd: string, args: string[], t: Tools): { stdout: string; stderr: string } {
  if (!TOOL_RE.test(cmd) || cmd.split("/").some((s) => s === "." || s === "..")) throw new Refused("a tool must be named by its absolute path");
  const r = (t.spawn ?? spawnSync)(cmd, args, spawnOptions(t));
  if (r.error) throw new Error(`${cmd.split("/").pop()}: ${(r.error as NodeJS.ErrnoException).code ?? r.error.message}`);
  if (r.signal) throw new Error(`${cmd.split("/").pop()}: killed by ${r.signal}`);
  if (r.status !== 0) throw new Error(`${cmd.split("/").pop()}: exit ${r.status}`);
  return { stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

/** True when both tools start and decode the pinned options. Tests skip with "ffmpeg unavailable" otherwise. */
export function toolsWork(t: Tools = DEFAULT_TOOLS): boolean {
  try { run(t.ffmpeg, ["-hide_banner", "-version"], t); run(t.ffprobe, ["-hide_banner", "-version"], t); return true; } catch { return false; }
}

// Parsers for the tools' output, exported so they are tested on recorded text as well.
export function parseDuration(stdout: string): number {
  const o = JSON.parse(stdout) as { format?: { duration?: string } };
  const s = Number(o?.format?.duration);
  if (!Number.isFinite(s) || s <= 0) throw new Refused("no duration in the probe");
  return Math.round(s * 1000);
}
export function parseLoudness(stderr: string): { lufs: number; dbtp: number } {
  const at = stderr.lastIndexOf("{"), end = stderr.lastIndexOf("}");
  if (at < 0 || end < at) throw new Refused("no loudness report");
  const o = JSON.parse(stderr.slice(at, end + 1)) as Record<string, string>;
  const num = (v: string | undefined) => (v === "-inf" ? -120 : v === "inf" ? 120 : Number(v));
  const lufs = num(o.input_i), dbtp = num(o.input_tp);
  if (!Number.isFinite(lufs) || !Number.isFinite(dbtp)) throw new Refused("loudness report has no numbers");
  return { lufs: Math.max(-120, lufs), dbtp: Math.max(-120, dbtp) };
}
export function parseBlack(stderr: string): BlackRun[] {
  const out: BlackRun[] = [];
  for (const m of stderr.matchAll(/black_start:(\d+(?:\.\d+)?)\s+black_end:(\d+(?:\.\d+)?)/g)) out.push({ start_ms: Math.round(Number(m[1]) * 1000), end_ms: Math.round(Number(m[2]) * 1000) });
  return out;
}
export function parseSsim(stderr: string): number {
  const m = [...stderr.matchAll(/SSIM .*?All:(\d(?:\.\d+)?)/g)].pop();
  const v = m ? Number(m[1]) : NaN;
  if (!Number.isFinite(v) || v < 0 || v > 1) throw new Refused("no SSIM in the output");
  return v;
}

export const measure = {
  durationMs: (p: string, t: Tools = DEFAULT_TOOLS) => parseDuration(run(t.ffprobe, argv.duration(p), t).stdout),
  loudness: (p: string, t: Tools = DEFAULT_TOOLS) => parseLoudness(run(t.ffmpeg, argv.loudness(p), t).stderr),
  black: (p: string, t: Tools = DEFAULT_TOOLS) => parseBlack(run(t.ffmpeg, argv.black(p), t).stderr),
  ssim: (draft: string, final: string, at_ms: number, t: Tools = DEFAULT_TOOLS) => parseSsim(run(t.ffmpeg, argv.ssim(draft, final, at_ms), t).stderr),
};

// ── The suite ───────────────────────────────────────────────────────────────────────────────────────────
export interface CheckInputs {
  /** The cut under check (a draft or a final's full rendition): a path the dispatcher made. */
  cut: string;
  /** The draft to compare a final against; absent for a draft, or for a final with no draft (later pieces). */
  draft?: string;
  narration_ms: number;
  /** The script exactly as it was sent to TTS. */
  narrated: string;
  cues: Cue[];
  words: Word[];
  /** The cut's shot starts after the first, in ms, from the typed shot list. */
  boundaries_ms: number[];
  /** What the final changed on purpose against the draft (§ 3.3). */
  changed: Change[];
}

/**
 * Every check on one cut. A measurement that cannot run throws: the caller opens `fix` with `check_failed`
 * and never treats a check that did not run as passed. `final_vs_draft` is listed in `not_run` when there is
 * no draft, with the reason, so the record says which checks the cut was held to.
 */
export function runChecks(x: CheckInputs, t: Tools = DEFAULT_TOOLS): Suite {
  const video_ms = measure.durationMs(x.cut, t);
  const loud = measure.loudness(x.cut, t);
  const results: CheckResult[] = [
    checkDuration(video_ms, x.narration_ms),
    checkLoudness(loud.lufs),
    checkTruePeak(loud.dbtp),
    checkBlack(measure.black(x.cut, t)),
    checkCueTiming(x.cues, x.words, video_ms),
    checkCuesEqualScript(x.cues, x.narrated),
  ];
  const not_run: Suite["not_run"] = [];
  if (x.draft) {
    const { probes, skipped } = boundaryProbes(x.boundaries_ms, x.changed, video_ms);
    results.push(checkFinalVsDraft(probes.map((p) => ({ ...p, ssim: measure.ssim(x.draft!, x.cut, p.at_ms, t) })), skipped));
  } else not_run.push({ name: "final_vs_draft", why: "no draft to compare" });
  return { status: results.every((r) => r.status === "pass") ? "pass" : "fail", results, not_run };
}
