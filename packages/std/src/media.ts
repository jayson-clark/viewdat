import { blurhashImage } from "./blurhash.js";
import type { Media } from "./schema.js";

/**
 * The source for an image rendered `pixels` wide on the device (CSS width times device pixel ratio): the
 * smallest of the value's `sources` and its own `src` that is at least that wide, else the widest.
 */
export function pickSource(m: Media, pixels: number): string {
  if (!m.sources?.length) return m.src;
  let best: { width: number; src: string } | undefined;
  let widest = { width: m.width, src: m.src };
  for (const s of [...m.sources, widest]) {
    if (s.width >= pixels && (!best || s.width < best.width)) best = s;
    if (s.width > widest.width) widest = s;
  }
  return (best ?? widest).src;
}

/** The focal point as percentages for `object-position`; the center by default. */
export const focalPosition = (m: Media): string => `${(m.focal?.[0] ?? 0.5) * 100}% ${(m.focal?.[1] ?? 0.5) * 100}%`;

/**
 * Where to place the image inside a `box` (`overflow: hidden`) so it covers the box with its focal point as near
 * the center as the edges allow: the displayed size and offset, in the box's units.
 */
export function focalCrop(box: { width: number; height: number }, m: Media): { width: number; height: number; left: number; top: number } {
  const scale = Math.max(box.width / m.width, box.height / m.height);
  const width = m.width * scale;
  const height = m.height * scale;
  const place = (focal: number, shown: number, avail: number) => Math.min(0, Math.max(avail - shown, avail / 2 - focal * shown));
  return { width, height, left: place(m.focal?.[0] ?? 0.5, width, box.width), top: place(m.focal?.[1] ?? 0.5, height, box.height) };
}

const BASE83 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz#$%*+,-.:;=?@[]^_{|}~";

/** A CSS color. Production doesn't validate props, and a media value often holds stored content: no other CSS gets through. */
const COLOR = /^(?:#[0-9a-f]{3,8}|[a-z]+|(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\([\w\s.,%/+-]*\))$/i;

/** The color to show while the image loads: the value's `color`, or the average color a blurhash begins with (before it is decoded). */
export function placeholderColor(m: Media): string | undefined {
  const p = m.placeholder;
  if (!p) return undefined;
  if ("color" in p) return typeof p.color === "string" && COLOR.test(p.color) ? p.color : undefined;
  let v = 0;
  for (const c of p.blurhash.slice(2, 6)) {
    const d = BASE83.indexOf(c);
    if (d < 0) return undefined;
    v = v * 83 + d;
  }
  return p.blurhash.length < 6 ? undefined : `rgb(${v >> 16}, ${(v >> 8) & 255}, ${v & 255})`;
}

/**
 * The blurred image to show while the image loads: a blurhash placeholder decoded to a small PNG `data:` URI (at the
 * image's aspect ratio), for the platform to scale up. Undefined for a color placeholder, none, or an invalid hash.
 */
export function placeholderImage(m: Media): string | undefined {
  const p = m.placeholder;
  return p && "blurhash" in p ? (blurhashImage(p.blurhash, m.width, m.height) ?? undefined) : undefined;
}

/** How a `Video` plays. One that plays by itself is muted, and users who reduce motion get controls instead. */
export function playback(p: { autoplay?: boolean; controls?: boolean; muted?: boolean }, reducedMotion: boolean) {
  const autoplay = !!p.autoplay && !reducedMotion;
  return { autoplay, controls: (p.controls ?? true) || (!!p.autoplay && reducedMotion), muted: !!p.muted || autoplay };
}
