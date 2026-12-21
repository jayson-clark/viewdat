/** Response compression (http.md §8). */
import { brotliCompress, brotliCompressSync, constants as zlib, gzip, gzipSync } from "node:zlib";
import { promisify } from "node:util";
import { qValues } from "./accept.js";

/** Responses larger than this are compressed. */
export const COMPRESS_THRESHOLD = 1024;

const br = promisify(brotliCompress);
const gz = promisify(gzip);

/**
 * Brotli beats gzip on size, but below this many bytes the gain is small (~6%) and
 * brotli costs about twice the CPU, so smaller bodies get gzip when the client takes it.
 */
export const BROTLI_MIN_BYTES = 4096;

/**
 * Picks `br` or `gzip` for a body of `bytes` bytes from an Accept-Encoding header
 * (honoring `q=0`): brotli from BROTLI_MIN_BYTES up, gzip below it, each falling
 * back to the other when the client doesn't accept it.
 */
export function pickEncoding(acceptEncoding: string | null, bytes: number): "br" | "gzip" | undefined {
  if (!acceptEncoding) return undefined;
  const q = qValues(acceptEncoding);
  const ok = (e: string) => (q.get(e) ?? q.get("*") ?? 0) > 0;
  const [first, second] = bytes >= BROTLI_MIN_BYTES ? (["br", "gzip"] as const) : (["gzip", "br"] as const);
  return ok(first) ? first : ok(second) ? second : undefined;
}

/**
 * Bodies up to this size are compressed synchronously. The async zlib calls run on
 * libuv's threadpool and hold each call's native encoder state (several MB for
 * brotli) until V8 collects the handle: under load that cost ~40% more CPU per
 * request and doubled RSS. A sync call frees its state when it returns, and blocks
 * the event loop for well under 1 ms at this size (64 KiB of JSON).
 */
export const SYNC_COMPRESS_MAX = 64 * 1024;

/** Brotli's quality for responses (see `compress`). */
export const BROTLI_QUALITY = 3;

/**
 * Compresses with node:zlib (Node, Bun, Deno, and Workers with nodejs_compat).
 * Brotli runs at quality 3 (`BROTLI_QUALITY`): dynamic responses can't afford the default (11), and
 * on view bodies 3 is a quarter cheaper than 4 for 0 to 3% more bytes.
 */
export async function compress(input: Uint8Array, encoding: "br" | "gzip"): Promise<Uint8Array> {
  const sync = input.byteLength <= SYNC_COMPRESS_MAX;
  if (encoding === "br") {
    const opts = { params: { [zlib.BROTLI_PARAM_QUALITY]: BROTLI_QUALITY, [zlib.BROTLI_PARAM_SIZE_HINT]: input.byteLength } };
    return sync ? brotliCompressSync(input, opts) : br(input, opts);
  }
  return sync ? gzipSync(input, { level: 6 }) : gz(input, { level: 6 });
}
