#!/usr/bin/env bun
/**
 * icon.ts: draws the app icon (research DESIGN.md § 18) into Sentinel/Resources/Assets.xcassets/AppIcon.appiconset.
 *
 * The mark is a ring and a dot in #3B82F6 on #0B0F17: on the 1024 px canvas, ring centre radius 340, stroke 92,
 * dot radius 132. iPhone and iPad get one full-bleed square (the system applies the mask). The Mac sizes draw the
 * mark on Apple's rounded body (824 px on the 1024 grid, corner radius 185.4) with clear margins, because the Mac
 * does not mask app icons. Pixels are sampled 4 by 4 for smooth edges and written as PNG with no dependency.
 *
 * Usage: bun tools/icon.ts
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deflateSync } from "node:zlib";

const GROUND = [0x0b, 0x0f, 0x17] as const;
const ACCENT = [0x3b, 0x82, 0xf6] as const;
const SAMPLES = 4;

interface Shape {
  /** Whether the point (in canvas pixels) is inside the icon's body. */
  body(x: number, y: number): boolean;
  /** Whether the point is on the mark. */
  mark(x: number, y: number): boolean;
}

function markIn(cx: number, cy: number, side: number): (x: number, y: number) => boolean {
  const ring = (340 / 1024) * side;
  const half = (92 / 1024) * side / 2;
  const dot = (132 / 1024) * side;
  return (x, y) => {
    const d = Math.hypot(x - cx, y - cy);
    return d <= dot || (d >= ring - half && d <= ring + half);
  };
}

function fullBleed(size: number): Shape {
  return { body: () => true, mark: markIn(size / 2, size / 2, size) };
}

function macBody(size: number): Shape {
  const side = (824 / 1024) * size;
  const inset = (size - side) / 2;
  const radius = (185.4 / 1024) * size;
  const inRounded = (x: number, y: number): boolean => {
    const lx = x - inset, ly = y - inset;
    if (lx < 0 || ly < 0 || lx > side || ly > side) return false;
    const cx = Math.min(Math.max(lx, radius), side - radius);
    const cy = Math.min(Math.max(ly, radius), side - radius);
    return Math.hypot(lx - cx, ly - cy) <= radius;
  };
  return { body: inRounded, mark: markIn(size / 2, size / 2, side) };
}

function render(size: number, shape: Shape): Uint8Array {
  const out = new Uint8Array(size * size * 4);
  const n = SAMPLES * SAMPLES;
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let a = 0, r = 0, g = 0, b = 0;
      for (let sy = 0; sy < SAMPLES; sy++) {
        for (let sx = 0; sx < SAMPLES; sx++) {
          const x = px + (sx + 0.5) / SAMPLES, y = py + (sy + 0.5) / SAMPLES;
          if (!shape.body(x, y)) continue;
          const c = shape.mark(x, y) ? ACCENT : GROUND;
          a += 1; r += c[0]; g += c[1]; b += c[2];
        }
      }
      const i = (py * size + px) * 4;
      if (a > 0) {
        out[i] = Math.round(r / a); out[i + 1] = Math.round(g / a); out[i + 2] = Math.round(b / a);
      }
      out[i + 3] = Math.round((a / n) * 255);
    }
  }
  return out;
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (const byte of bytes) c = CRC_TABLE[(c ^ byte) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, data.length);
  out.set(new TextEncoder().encode(type), 4);
  out.set(data, 8);
  view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
  return out;
}

function png(size: number, rgba: Uint8Array): Uint8Array {
  const header = new Uint8Array(13);
  const hv = new DataView(header.buffer);
  hv.setUint32(0, size); hv.setUint32(4, size);
  header[8] = 8; header[9] = 6; // 8-bit RGBA
  const raw = new Uint8Array(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) {
    raw[y * (size * 4 + 1)] = 0; // no filter
    raw.set(rgba.subarray(y * size * 4, (y + 1) * size * 4), y * (size * 4 + 1) + 1);
  }
  const parts = [
    new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", new Uint8Array(deflateSync(raw, { level: 9 }))),
    chunk("IEND", new Uint8Array()),
  ];
  const total = parts.reduce((s, p) => s + p.length, 0);
  const file = new Uint8Array(total);
  let at = 0;
  for (const p of parts) { file.set(p, at); at += p.length; }
  return file;
}

const dir = join(import.meta.dir, "..", "Sentinel", "Resources", "Assets.xcassets", "AppIcon.appiconset");
mkdirSync(dir, { recursive: true });

const images: Record<string, string>[] = [];
writeFileSync(join(dir, "ios-1024.png"), png(1024, render(1024, fullBleed(1024))));
images.push({ filename: "ios-1024.png", idiom: "universal", platform: "ios", size: "1024x1024" });

for (const points of [16, 32, 128, 256, 512]) {
  for (const scale of [1, 2]) {
    const px = points * scale;
    const name = `mac-${points}@${scale}x.png`;
    writeFileSync(join(dir, name), png(px, render(px, macBody(px))));
    images.push({ filename: name, idiom: "mac", scale: `${scale}x`, size: `${points}x${points}` });
  }
}

writeFileSync(join(dir, "Contents.json"), JSON.stringify({ images, info: { author: "xcode", version: 1 } }, null, 2) + "\n");
console.log(`wrote ${images.length} icon images to ${dir}`);
