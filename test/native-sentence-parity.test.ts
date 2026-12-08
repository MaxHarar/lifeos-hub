/**
 * native-sentence-parity.test.ts: the door's own sentences for the model (questionRowText, choiceText,
 * choiceRecordText in door/sentinel-ui.ts; alertText in door/alerts.ts), written as a fixture the native app's Swift
 * tests must read back exactly (AUDIT-DESIGN D6). The app draws these rows as typed lines instead of the door's words
 * (SentinelKit ThreadSentence), so the two sides cannot drift without a test failing.
 *
 * Every case goes through the door's own checks first (checkQuestion, checkAlert), so the corpus holds only shapes
 * the door can write. It is fixed, so rerunning rewrites the same bytes.
 */
import { expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { alertText, checkAlert } from "../door/alerts";
import { checkQuestion, choiceRecordText, choiceText, questionRowText } from "../door/sentinel-ui";

const FIXTURES = join(import.meta.dir, "..", "native", "SentinelKit", "Tests", "SentinelKitTests", "Fixtures");
const NOW = new Date("2026-12-07T08:00:00Z");
const EXPIRES = "2026-12-08T08:00:00Z";

/** Prompts and labels chosen to look like the door's own sentences, so a loose reader would split them wrongly. */
const QUESTIONS: { prompt: string; options: { value: string; label: string }[] }[] = [
  { prompt: "Which plan?", options: [{ value: "plan_a", label: "Plan A" }, { value: "plan_c", label: "Plan C" }] },
  { prompt: "Ship tonight or wait?\nOptions offered: \"Fake\" (fake)", options: [{ value: "tonight", label: "Tonight" }, { value: "wait", label: "Wait a day" }] },
  { prompt: "Max chose option \"x\" on your question 1.", options: [{ value: "x", label: "x" }, { value: "y_2", label: "\"Quoted\" (y)" }] },
  { prompt: "  Spaces around  ", options: [{ value: "a", label: "a" }, { value: "b", label: "B, then C" }, { value: "c", label: "👍🏽 thumbs" }] },
  { prompt: "Long labels", options: [{ value: "l40", label: "x".repeat(40) }, { value: "paren", label: "(high): not an alert" }] },
];

const ALERTS: { title: string; text?: string; severity: string; source?: string }[] = [
  { title: "Backup failed", severity: "high" },
  { title: "Backup failed", text: "The 2 AM run stopped.\n\nNo copy since Tuesday.", severity: "critical", source: "vigil" },
  { title: "Disk (critical): almost full", text: "92 percent used.", severity: "medium", source: "disk-watch" },
  { title: "Same text", text: "Same text", severity: "low", source: "a" },
  { title: "Info only", severity: "info", source: "x".repeat(40) },
  { title: "Title\nwith\tcontrols", text: "Line one\n\n\n\nLine two", severity: "high", source: "services" },
];

test("the door's sentences are written as a fixture for the native app", () => {
  const cases: unknown[] = [];
  for (const [i, q] of QUESTIONS.entries()) {
    const checked = checkQuestion({ prompt: q.prompt, options: q.options, words: false, expires: EXPIRES }, NOW);
    expect(checked.ok).toBe(true);
    if (!checked.ok) continue;
    const question = checked.value;
    cases.push({ kind: "question", text: questionRowText(question), prompt: question.prompt.trim() });
    for (const o of question.options) {
      cases.push({ kind: "choice", text: choiceText(o.value, i + 1), value: o.value });
      cases.push({ kind: "record", text: choiceRecordText(o.value, o.label), value: o.value, label: o.label });
    }
  }
  for (const a of ALERTS) {
    const checked = checkAlert({ key: `k-${a.title}`, ...a });
    expect(checked.ok).toBe(true);
    if (!checked.ok) continue;
    const alert = checked.alert;
    const more = alert.text && alert.text !== alert.title ? alert.text : null;
    cases.push({ kind: "alert", text: alertText(alert), source: alert.source, severity: alert.severity, title: alert.title, more });
  }
  expect(cases.length).toBe(QUESTIONS.length + QUESTIONS.reduce((n, q) => n + 2 * q.options.length, 0) + ALERTS.length);
  mkdirSync(FIXTURES, { recursive: true });
  writeFileSync(join(FIXTURES, "thread-sentences.json"), JSON.stringify({ cases }, null, 2) + "\n");
});
