/**
 * build.ts: builds the app in Debug for the iPhone simulator, the iPad simulator and the Mac (native PLAN § 17,
 * ISC-130), one after another, and says which built. The Mac build carries only an ad hoc signature; nothing is
 * installed, launched, uploaded or signed with a team.
 *
 *   bun native/tools/build.ts
 *
 * SENTINEL_DERIVED_DATA picks the derived data folder (default: a folder in the system temporary directory).
 */
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HUB } from "./lib/local-door";
import { findSimulator } from "./lib/simulator";

const NATIVE = join(HUB, "native");
const DERIVED = process.env.SENTINEL_DERIVED_DATA || join(tmpdir(), "sentinel-dd");
const BUILD_LIMIT_MS = 20 * 60_000;

const iphone = findSimulator("iPhone 17 Pro");
const ipad = findSimulator(/^iPad Pro 13-inch/);
const destinations = [
  { label: `iPhone simulator (${iphone.name})`, destination: `platform=iOS Simulator,id=${iphone.udid}` },
  { label: `iPad simulator (${ipad.name})`, destination: `platform=iOS Simulator,id=${ipad.udid}` },
  { label: "Mac (arm64, ad hoc)", destination: "platform=macOS,arch=arm64" },
];

let failed = 0;
for (const { label, destination } of destinations) {
  const started = performance.now();
  const p = Bun.spawnSync([
    "xcodebuild", "build", "-project", join(NATIVE, "Sentinel.xcodeproj"), "-scheme", "Sentinel",
    "-configuration", "Debug", "-destination", destination, "-derivedDataPath", DERIVED,
  ], { cwd: NATIVE, timeout: BUILD_LIMIT_MS });
  const seconds = ((performance.now() - started) / 1000).toFixed(0);
  const out = p.stdout.toString();
  const ok = p.exitCode === 0 && out.includes("** BUILD SUCCEEDED **");
  if (!ok) failed++;
  console.log(`${ok ? "built " : "FAILED"}  ${label}  ${seconds} s`);
  if (!ok) {
    const errors = out.split("\n").filter((l) => /error:/.test(l)).slice(0, 20).join("\n");
    console.log(errors || out.slice(-3000) || p.stderr.toString().slice(-3000));
  }
}
console.log(failed === 0 ? "PASS: all three destinations built" : `FAIL: ${failed} of 3 did not build`);
process.exit(failed === 0 ? 0 : 1);
