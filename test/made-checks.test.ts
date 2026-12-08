/**
 * made-checks.test.ts: build step 1.7, the machine checks (MEDIA-DESIGN § 10).
 *
 * The evaluators are tested on numbers; the measurers on tiny fixtures made here with ffmpeg (a few seconds
 * of test pattern, flat colour and tone at 160x90 to 320x180) in a temp folder deleted afterwards: one of
 * known loudness, one too loud, one silent, one with a black stretch, a draft, a matching final and a final
 * whose second boundary drifted half a second. With no working ffmpeg the fixture tests skip, saying
 * "ffmpeg unavailable".
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as C from "../door/made-checks";
import { Refused } from "../door/made-record";

const named = (r: C.CheckResult) => {
  expect(C.CHECK_NAMES).toContain(r.name);
  expect(["pass", "fail"]).toContain(r.status);
  expect(typeof r.measured).toBe("number");
  expect(Number.isFinite(r.measured)).toBe(true);
  expect(r.limit.length).toBeGreaterThan(0);
  return r;
};

describe("evaluators: named results with the measured number", () => {
  test("duration", () => {
    expect(named(C.checkDuration(3000, 2500))).toMatchObject({ name: "duration", status: "pass", measured: 500, unit: "ms" });
    expect(named(C.checkDuration(3000, 3500))).toMatchObject({ status: "fail", measured: -500 });
    expect(named(C.checkDuration(9000, 5000))).toMatchObject({ status: "fail", measured: 4000 });
    expect(() => C.checkDuration(0, 1)).toThrow(Refused);
  });
  test("loudness and true peak", () => {
    expect(named(C.checkLoudness(-14.4))).toMatchObject({ name: "loudness", status: "pass", measured: -14.4, unit: "LUFS" });
    expect(C.checkLoudness(-15.2).status).toBe("fail");
    expect(C.checkLoudness(-12.9).status).toBe("fail");
    expect(C.checkLoudness(-120)).toMatchObject({ status: "fail", detail: "The sound is silent." });
    expect(named(C.checkTruePeak(-1.0))).toMatchObject({ name: "true_peak", status: "pass", unit: "dBTP" });
    expect(C.checkTruePeak(-0.9).status).toBe("fail");
  });
  test("black frames", () => {
    expect(named(C.checkBlack([]))).toMatchObject({ status: "pass", measured: 0 });
    expect(C.checkBlack([{ start_ms: 0, end_ms: 120 }]).status).toBe("pass");
    expect(C.checkBlack([{ start_ms: 0, end_ms: 120 }, { start_ms: 1000, end_ms: 1500 }])).toMatchObject({ status: "fail", measured: 500 });
  });
  const words: C.Word[] = [
    { w: "Fifty", start_ms: 100, end_ms: 400 }, { w: "Ironmans", start_ms: 420, end_ms: 900 },
    { w: "in", start_ms: 950, end_ms: 1000 }, { w: "fifty", start_ms: 1020, end_ms: 1300 }, { w: "days.", start_ms: 1320, end_ms: 1800 },
  ];
  const cues: C.Cue[] = [{ start_ms: 100, end_ms: 950, text: "Fifty Ironmans" }, { start_ms: 950, end_ms: 1900, text: "in fifty days." }];
  test("cue timing", () => {
    expect(named(C.checkCueTiming(cues, words, 2000))).toMatchObject({ name: "cue_timing", status: "pass", measured: 0, unit: "cues" });
    expect(C.checkCueTiming([{ ...cues[0]!, start_ms: 400 }, cues[1]!], words, 2000)).toMatchObject({ status: "fail", measured: 1 }); // 300 ms late on its word
    expect(C.checkCueTiming([cues[0]!, { ...cues[1]!, start_ms: 900 }], words, 2000)).toMatchObject({ status: "fail", measured: 1 }); // overlaps
    expect(C.checkCueTiming(cues, words, 1500).status).toBe("fail"); // past the end of the cut
    expect(C.checkCueTiming([cues[0]!, { ...cues[1]!, text: "in fifty nights." }], words, 2000).status).toBe("fail");
    expect(C.checkCueTiming([cues[0]!], words, 2000)).toMatchObject({ status: "fail", measured: 1 }); // words left with no cue
    expect(C.checkCueTiming([], words, 2000).status).toBe("fail");
  });
  test("cues equal the script, word for word", () => {
    expect(named(C.checkCuesEqualScript(cues, "Fifty Ironmans\nin fifty  days."))).toMatchObject({ name: "cues_equal_script", status: "pass", measured: 0 });
    expect(C.checkCuesEqualScript(cues, "Fifty Ironmans in fifty days")).toMatchObject({ status: "fail", measured: 1 }); // the full stop
    expect(C.checkCuesEqualScript(cues, "Fifty Ironmans in fifty days. Then more.")).toMatchObject({ status: "fail", measured: 2 });
    expect(C.checkCuesEqualScript(["fifty Ironmans in fifty days."], "Fifty Ironmans in fifty days.").status).toBe("fail"); // case counts
    expect(C.checkCuesEqualScript([], "").status).toBe("fail");
  });
  test("boundary probes skip what changed on purpose", () => {
    const { probes, skipped } = C.boundaryProbes([1000, 2000], [{ from_ms: 1900, to_ms: 3000, what: "shot", shot: 3 }], 3000);
    expect(probes.map((p) => p.at_ms)).toEqual([920, 1080]);
    expect(skipped).toBe(1);
    expect(C.checkFinalVsDraft([], 1)).toMatchObject({ status: "pass", measured: 1 });
    expect(C.checkFinalVsDraft([{ boundary_ms: 1000, at_ms: 1080, ssim: 0.5 }], 0)).toMatchObject({ name: "final_vs_draft", status: "fail", measured: 0.5, unit: "ssim" });
  });
  test("cue and word files are read strictly", () => {
    expect(C.parseCues(JSON.stringify({ format: 1, cues }))).toEqual(cues);
    expect(() => C.parseCues(JSON.stringify({ format: 1, cues, style: "x" }))).toThrow(Refused);
    expect(() => C.parseCues(JSON.stringify({ format: 1, cues: [{ ...cues[0], color: "red" }] }))).toThrow(Refused);
    expect(() => C.parseCues(JSON.stringify({ format: 1, cues: [{ ...cues[0], text: "a‮b" }] }))).toThrow(Refused);
    expect(C.parseWords(JSON.stringify({ format: 1, words }))).toEqual(words);
    expect(() => C.parseWords(JSON.stringify({ format: 1, words: [{ w: "two words", start_ms: 0, end_ms: 1 }] }))).toThrow(Refused);
  });
  test("tool output parsers", () => {
    expect(C.parseDuration('{"format":{"duration":"3.021000"}}')).toBe(3021);
    expect(C.parseLoudness('x\n{\n"input_i" : "-14.20",\n"input_tp" : "-2.10"\n}\n')).toEqual({ lufs: -14.2, dbtp: -2.1 });
    expect(C.parseLoudness('{"input_i" : "-inf", "input_tp" : "-inf"}')).toEqual({ lufs: -120, dbtp: -120 });
    expect(C.parseBlack("[blackdetect @ 0x1] black_start:1 black_end:1.52 black_duration:0.52")).toEqual([{ start_ms: 1000, end_ms: 1520 }]);
    expect(C.parseSsim("[Parsed_ssim_4 @ 0x1] SSIM Y:0.9 (10) U:1 (inf) V:1 (inf) All:0.931 (11.6)")).toBe(0.931);
    expect(() => C.parseSsim("nothing")).toThrow(Refused);
  });
});

describe("argv: fixed, pinned, no spec string", () => {
  test("every input carries the four pinned options and every graph is a constant", () => {
    const all = [C.argv.duration("/in"), C.argv.loudness("/in"), C.argv.black("/in"), C.argv.ssim("/in", "/in2", 1080)];
    for (const a of all) {
      const inputs = a.filter((x) => x === "-protocol_whitelist").length;
      expect(inputs).toBeGreaterThan(0);
      expect(a.filter((x) => x === "-enable_drefs").length).toBe(inputs);
      expect(a.filter((x) => x === "-codec_whitelist").length).toBe(inputs);
      expect(a.filter((x) => x === "mp4").length).toBe(inputs);
    }
    expect(C.argv.ssim("/a", "/b", 1080)).toContain("1.080");
  });
  test("a path that is not plain is refused before any run", () => {
    for (const p of ["in", "/in/../etc/passwd", "/in/movie=x", "/in/a b", "-i", "/in/file:x", "/in/x\n", "/in/./x"]) expect(() => C.mediaPath(p)).toThrow(Refused);
    expect(C.mediaPath("/srv/hub-media/work/0123456789abcdef/in")).toBe("/srv/hub-media/work/0123456789abcdef/in");
  });
});

// ── Fixtures ────────────────────────────────────────────────────────────────────────────────────────────
// The checks run tools by absolute path only (M5): this machine's ffmpeg and ffprobe, resolved once here.
const TOOLS: C.Tools = { ...C.DEFAULT_TOOLS, ffmpeg: Bun.which("ffmpeg") ?? C.DEFAULT_TOOLS.ffmpeg, ffprobe: Bun.which("ffprobe") ?? C.DEFAULT_TOOLS.ffprobe };
const works = C.toolsWork(TOOLS) && spawnSync(TOOLS.ffmpeg, ["-hide_banner", "-encoders"], { encoding: "utf8" }).stdout.includes("libx264");
const t = works ? test : test.skip;
if (!works) console.log("made-checks: fixture tests skipped: ffmpeg unavailable");
let dir = "";
const f = (n: string) => join(dir, n);
const ff = (args: string[]) => {
  const r = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-nostdin", "-y", ...args], { encoding: "utf8", timeout: 60_000 });
  if (r.status !== 0) throw new Error(`fixture: ${r.stderr.split("\n")[0]}`);
};
const ENC = ["-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac", "-ac", "2", "-shortest", "-movflags", "+frag_keyframe+empty_moov"];
const tone = (amp: number, s: number) => ["-f", "lavfi", "-i", `aevalsrc=${amp}*sin(2*PI*1000*t)|${amp}*sin(2*PI*1000*t):s=48000:d=${s}`]; // stereo at the source
/** Flat colours in a row, each `ms` long, at a size: the draft and finals for the boundary check. */
const colours = (out: string, size: string, parts: Array<[string, number]>) => {
  const ins = parts.flatMap(([c, ms]) => ["-f", "lavfi", "-i", `color=c=${c}:s=${size}:r=25:d=${ms / 1000}`]);
  const total = parts.reduce((a, [, ms]) => a + ms, 0) / 1000;
  ff([...ins, ...tone(0.2, total), "-filter_complex", `${parts.map((_, i) => `[${i}:v]`).join("")}concat=n=${parts.length}:v=1:a=0[v]`, "-map", "[v]", "-map", `${parts.length}:a`, ...ENC, out]);
};

beforeAll(() => {
  if (!works) return;
  dir = mkdtempSync(join(tmpdir(), "made-checks-"));
  ff(["-f", "lavfi", "-i", "testsrc2=s=160x90:r=25:d=3", ...tone(0.2, 3), ...ENC, f("good.mp4")]);
  ff(["-f", "lavfi", "-i", "testsrc2=s=160x90:r=25:d=1", ...tone(0.95, 1), ...ENC, f("loud.mp4")]);
  ff(["-f", "lavfi", "-i", "testsrc2=s=160x90:r=25:d=1", ...tone(0, 1), ...ENC, f("silent.mp4")]);
  ff(["-f", "lavfi", "-i", "testsrc2=s=160x90:r=25:d=1", "-f", "lavfi", "-i", "color=c=black:s=160x90:r=25:d=0.6", "-f", "lavfi", "-i", "testsrc2=s=160x90:r=25:d=1", ...tone(0.2, 2.6),
    "-filter_complex", "[0:v][1:v][2:v]concat=n=3:v=1:a=0[v]", "-map", "[v]", "-map", "3:a", ...ENC, f("black.mp4")]);
  colours(f("draft.mp4"), "320x180", [["red", 1000], ["lime", 1000], ["blue", 1000]]);
  colours(f("final.mp4"), "480x270", [["red", 1000], ["lime", 1000], ["blue", 1000]]);
  colours(f("drift.mp4"), "480x270", [["red", 1000], ["lime", 1500], ["blue", 500]]);
}, 120_000);
afterAll(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });

describe("measured on fixtures", () => {
  t("known loudness passes; too loud and silent fail, with the number", () => {
    const good = C.measure.loudness(f("good.mp4"), TOOLS);
    expect(C.checkLoudness(good.lufs)).toMatchObject({ status: "pass" });
    expect(C.checkTruePeak(good.dbtp)).toMatchObject({ status: "pass" });
    const loud = C.measure.loudness(f("loud.mp4"), TOOLS);
    expect(loud.lufs).toBeGreaterThan(-10);
    expect(C.checkLoudness(loud.lufs).status).toBe("fail");
    expect(C.checkTruePeak(loud.dbtp)).toMatchObject({ status: "fail" });
    expect(C.checkLoudness(C.measure.loudness(f("silent.mp4"), TOOLS).lufs)).toMatchObject({ status: "fail", measured: -120 });
  });
  t("a black stretch is found and measured", () => {
    expect(C.checkBlack(C.measure.black(f("good.mp4"), TOOLS))).toMatchObject({ status: "pass", measured: 0 });
    const r = C.checkBlack(C.measure.black(f("black.mp4"), TOOLS));
    expect(r.status).toBe("fail");
    expect(r.measured).toBeGreaterThanOrEqual(500);
    expect(r.measured).toBeLessThanOrEqual(700);
  });
  t("the whole suite on a matching final passes; a drifted final fails at its boundary", () => {
    const base = { narration_ms: 2500, narrated: "Fifty Ironmans in fifty days.", boundaries_ms: [1000, 2000], changed: [] };
    const cues: C.Cue[] = [{ start_ms: 100, end_ms: 950, text: "Fifty Ironmans" }, { start_ms: 950, end_ms: 2500, text: "in fifty days." }];
    const words: C.Word[] = [{ w: "Fifty", start_ms: 100, end_ms: 400 }, { w: "Ironmans", start_ms: 420, end_ms: 900 }, { w: "in", start_ms: 950, end_ms: 1000 }, { w: "fifty", start_ms: 1020, end_ms: 1300 }, { w: "days.", start_ms: 1320, end_ms: 2400 }];
    const ok = C.runChecks({ ...base, cut: f("final.mp4"), draft: f("draft.mp4"), cues, words }, TOOLS);
    expect(ok.results.map((r) => [r.name, r.status])).toEqual(C.CHECK_NAMES.map((n) => [n, "pass"]));
    expect(ok.status).toBe("pass");
    expect(ok.results.find((r) => r.name === "final_vs_draft")!.measured).toBeGreaterThanOrEqual(0.9);

    const drift = C.runChecks({ ...base, cut: f("drift.mp4"), draft: f("draft.mp4"), cues, words }, TOOLS);
    const fvd = drift.results.find((r) => r.name === "final_vs_draft")!;
    expect(drift.status).toBe("fail");
    expect(fvd.status).toBe("fail");
    expect(fvd.measured).toBeLessThan(0.9);
    expect(fvd.detail).toContain("2.00 s");

    // The drift was meant: the final's changed list covers that stretch, so it is not compared.
    const meant = C.runChecks({ ...base, cut: f("drift.mp4"), draft: f("draft.mp4"), cues, words, changed: [{ from_ms: 1900, to_ms: 3000, what: "shot", shot: 3 }] }, TOOLS);
    expect(meant.results.find((r) => r.name === "final_vs_draft")!.status).toBe("pass");

    const noDraft = C.runChecks({ ...base, cut: f("final.mp4"), cues, words }, TOOLS);
    expect(noDraft.not_run).toEqual([{ name: "final_vs_draft", why: "no draft to compare" }]);
    const dur = noDraft.results.find((r) => r.name === "duration")!;
    expect(dur.status).toBe("pass");
    expect(dur.measured).toBeGreaterThanOrEqual(480); // 3 s of picture plus the encoder's audio padding, against 2.5 s
    expect(dur.measured).toBeLessThanOrEqual(560);
  }, 60_000);
  t("a measurement that cannot run throws; it is never a pass", () => {
    expect(() => C.measure.loudness(f("missing.mp4"), TOOLS)).toThrow();
    expect(() => C.measure.durationMs(f("good.mp4"), { ...TOOLS, ffprobe: "/nonexistent/ffprobe" })).toThrow();
  });
});
