#!/usr/bin/env bun
/**
 * build-app.ts: build the web app into app/dist, ready to copy to the hub.
 *
 *   bun deploy/build-app.ts
 *
 * Bundles app.ts, copies the page and styles, writes the manifest, and draws the icons. The PNG icons
 * are drawn here, pixel by pixel, so the build needs no image tool.
 * EXIT: 0 built · 1 the bundle failed
 */
import { deflateSync } from "node:zlib";
import { mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { manifest } from "../app/manifest";

const ROOT = join(dirname(import.meta.path), "..");
const SRC = join(ROOT, "app"), OUT = join(SRC, "dist");
rmSync(OUT, { recursive: true, force: true });
mkdirSync(OUT, { recursive: true });

const built = await Bun.build({ entrypoints: [join(SRC, "app.ts")], outdir: OUT, target: "browser", minify: true, naming: "app.js" });
if (!built.success) { for (const l of built.logs) console.error(l); process.exit(1); }
for (const f of ["index.html", "app.css"]) await Bun.write(join(OUT, f), Bun.file(join(SRC, f)));

await Bun.write(join(OUT, "manifest.webmanifest"), JSON.stringify(manifest, null, 2));

// The mark: a blue ring with a solid centre on the app's dark background, the same ring the header shows.
// "any" icons fill more of the square; the maskable one keeps the ring inside the central safe circle.
const BG = [0x0b, 0x0f, 0x17], BLUE = [0x3b, 0x82, 0xf6];
await Bun.write(join(OUT, "icon.svg"), `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512"><rect width="512" height="512" rx="112" fill="#0b0f17"/><circle cx="256" cy="256" r="170" fill="none" stroke="#3b82f6" stroke-width="46"/><circle cx="256" cy="256" r="66" fill="#3b82f6"/></svg>`);

const crcTable = new Uint32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc = (b: Uint8Array) => { let c = 0xffffffff; for (const x of b) c = crcTable[(c ^ x) & 0xff]! ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length); const v = new DataView(out.buffer);
  v.setUint32(0, data.length); out.set(new TextEncoder().encode(type), 4); out.set(data, 8);
  v.setUint32(8 + data.length, crc(out.subarray(4, 8 + data.length)));
  return out;
}
/** `scale` 1 keeps the mark inside the maskable safe circle; larger fills more of an "any" icon. */
function png(size: number, scale: number): Uint8Array {
  const raw = new Uint8Array(size * (1 + size * 3));
  const c = size / 2, ringOuter = size * scale * (150 / 512), ringInner = size * scale * (114 / 512), core = size * scale * (52 / 512);
  // Coverage of a pixel by a disc of radius r, for smooth edges without supersampling.
  const cover = (d: number, r: number) => Math.max(0, Math.min(1, r - d + 0.5));
  for (let y = 0; y < size; y++) {
    const row = y * (1 + size * 3);
    for (let x = 0; x < size; x++) {
      const d = Math.hypot(x + 0.5 - c, y + 0.5 - c);
      const a = Math.max(cover(d, ringOuter) - cover(d, ringInner), cover(d, core));
      for (let k = 0; k < 3; k++) raw[row + 1 + x * 3 + k] = Math.round(BG[k]! + (BLUE[k]! - BG[k]!) * a);
    }
  }
  const ihdr = new Uint8Array(13); const v = new DataView(ihdr.buffer);
  v.setUint32(0, size); v.setUint32(4, size); ihdr[8] = 8; ihdr[9] = 2;
  const parts = [new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", new Uint8Array(0))];
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0)); let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}
await Bun.write(join(OUT, "icon-192.png"), png(192, 1.3)); // purpose "any"
await Bun.write(join(OUT, "icon-512.png"), png(512, 1)); // purpose "maskable"
console.log(`[build-app] wrote ${OUT}`);
