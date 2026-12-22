// A blurhash placeholder as a tiny PNG: the hash decoded (https://github.com/woltapp/blurhash, the reference
// algorithm) to at most 32 px on its long side, which the platform scales up smoothly. Pure JS, so it is the same on
// the web and React Native, and cached by hash and size.

const BASE83 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz#$%*+,-.:;=?@[]^_{|}~";

/** A number in base 83, as blurhash writes them; NaN when a character isn't one of its digits. */
export function decode83(text: string): number {
  let v = 0;
  for (const c of text) {
    const d = BASE83.indexOf(c);
    if (d < 0) return Number.NaN;
    v = v * 83 + d;
  }
  return v;
}

const toLinear = (v: number): number => {
  const c = v / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
};
const toSrgb = (v: number): number => {
  const c = Math.max(0, Math.min(1, v));
  return Math.round(c <= 0.0031308 ? c * 12.92 * 255 : (1.055 * c ** (1 / 2.4) - 0.055) * 255);
};
const signPow = (v: number, e: number): number => Math.sign(v) * Math.abs(v) ** e;

/** The pixels of `hash` at `width` x `height`, as RGB bytes; null for a hash that isn't valid. */
export function decodeBlurhash(hash: string, width: number, height: number): Uint8Array | null {
  if (hash.length < 6) return null;
  const size = decode83(hash[0]!);
  const nx = (size % 9) + 1;
  const ny = Math.floor(size / 9) + 1;
  if (hash.length !== 4 + 2 * nx * ny) return null;
  const max = (decode83(hash[1]!) + 1) / 166;
  const colors: [number, number, number][] = [];
  for (let i = 0; i < nx * ny; i++) {
    const v = i === 0 ? decode83(hash.slice(2, 6)) : decode83(hash.slice(4 + i * 2, 6 + i * 2));
    if (Number.isNaN(v)) return null;
    if (i === 0) colors.push([toLinear(v >> 16), toLinear((v >> 8) & 255), toLinear(v & 255)]);
    else {
      const q = [Math.floor(v / 361), Math.floor(v / 19) % 19, v % 19] as const;
      colors.push(q.map((c) => signPow((c - 9) / 9, 2) * max) as [number, number, number]);
    }
  }
  // The cosines of each column and row, computed once.
  const cx = new Float64Array(width * nx);
  for (let x = 0; x < width; x++) for (let i = 0; i < nx; i++) cx[x * nx + i] = Math.cos((Math.PI * x * i) / width);
  const cy = new Float64Array(height * ny);
  for (let y = 0; y < height; y++) for (let j = 0; j < ny; j++) cy[y * ny + j] = Math.cos((Math.PI * y * j) / height);
  const out = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      for (let j = 0; j < ny; j++)
        for (let i = 0; i < nx; i++) {
          const basis = cx[x * nx + i]! * cy[y * ny + j]!;
          const c = colors[i + j * nx]!;
          r += c[0] * basis;
          g += c[1] * basis;
          b += c[2] * basis;
        }
      const o = (y * width + x) * 3;
      out[o] = toSrgb(r);
      out[o + 1] = toSrgb(g);
      out[o + 2] = toSrgb(b);
    }
  return out;
}

// ── A PNG of RGB pixels: stored (uncompressed) deflate, which at this size is about as small and needs no zlib ──

const CRC = (() => {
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
  for (const b of bytes) c = CRC[(c ^ b) & 255]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

const u32 = (v: number) => [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255];

function chunk(type: string, data: number[] | Uint8Array): number[] {
  const body = new Uint8Array(4 + data.length);
  for (let i = 0; i < 4; i++) body[i] = type.charCodeAt(i);
  body.set(data, 4);
  return [...u32(data.length), ...body, ...u32(crc32(body))];
}

function png(rgb: Uint8Array, width: number, height: number): Uint8Array {
  // Each row starts with filter type 0 (none).
  const raw = new Uint8Array(height * (width * 3 + 1));
  for (let y = 0; y < height; y++) raw.set(rgb.subarray(y * width * 3, (y + 1) * width * 3), y * (width * 3 + 1) + 1);
  // zlib: a header, one final stored block (raw is under 64 KiB at 32 px), and the Adler-32 of the data.
  let a = 1;
  let b = 0;
  for (const v of raw) {
    a = (a + v) % 65521;
    b = (b + a) % 65521;
  }
  const len = raw.length;
  const zlib = [0x78, 0x01, 0x01, len & 255, len >> 8, ~len & 255, (~len >> 8) & 255, ...raw, ...u32(((b << 16) | a) >>> 0)];
  const ihdr = [...u32(width), ...u32(height), 8, 2, 0, 0, 0];
  return Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...chunk("IHDR", ihdr), ...chunk("IDAT", zlib), ...chunk("IEND", [])]);
}

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
function base64(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const n = (bytes[i]! << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
    out += B64[n >> 18]! + B64[(n >> 12) & 63]! + (i + 1 < bytes.length ? B64[(n >> 6) & 63]! : "=") + (i + 2 < bytes.length ? B64[n & 63]! : "=");
  }
  return out;
}

const LONG_SIDE = 32;
const cache = new Map<string, string | null>();

/**
 * A `data:image/png` URI of `hash` at the aspect ratio of `width` x `height` (at most 32 px on the long side), for the
 * platform to scale up; null for a hash that isn't valid. Cached (the most recent 256).
 */
export function blurhashImage(hash: string, width: number, height: number): string | null {
  const ratio = width > 0 && height > 0 ? width / height : 1;
  const w = ratio >= 1 ? LONG_SIDE : Math.max(1, Math.round(LONG_SIDE * ratio));
  const h = ratio >= 1 ? Math.max(1, Math.round(LONG_SIDE / ratio)) : LONG_SIDE;
  const key = `${hash}@${w}x${h}`;
  let uri = cache.get(key);
  if (uri === undefined) {
    const pixels = decodeBlurhash(hash, w, h);
    uri = pixels ? `data:image/png;base64,${base64(png(pixels, w, h))}` : null;
    if (cache.size >= 256) cache.delete(cache.keys().next().value!);
    cache.set(key, uri);
  }
  return uri;
}
