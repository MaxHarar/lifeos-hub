/**
 * manifest.ts: the web manifest, as data, so the build writes it and a test reads it.
 *
 * No orientation lock: the app is used on a phone held either way and on a laptop. The icons are split by
 * purpose. "any" icons are drawn edge to edge for places that show them as they are (the SVG scales to any
 * size; the 192 PNG is the raster fallback). The 512 PNG is "maskable": its mark sits inside the central
 * safe circle, so a launcher can crop it to any shape without cutting the ring.
 */
export const BACKGROUND = "#0b0f17";

export const manifest = {
  name: "Sentinel",
  short_name: "Sentinel",
  description: "One thread with Sentinel, kept on the hub.",
  start_url: "/",
  scope: "/",
  display: "standalone",
  background_color: BACKGROUND,
  theme_color: BACKGROUND,
  icons: [
    { src: "/icon.svg", sizes: "any", type: "image/svg+xml", purpose: "any" },
    { src: "/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
    { src: "/icon-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
  ],
} as const;
