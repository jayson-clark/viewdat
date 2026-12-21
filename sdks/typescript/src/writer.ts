/** Streamed response bodies: NDJSON (progressive documents) and SSE (channels). */
import * as nodeZlib from "node:zlib";
import { BROTLI_QUALITY } from "./compress.js";
import { constants as zlib, createBrotliCompress, createGzip, type BrotliCompress, type Gzip } from "node:zlib";

/**
 * History a shared SSE compression state keeps (streaming §2.6): the bytes a
 * client's gzip decoder has most recently received, which the next message is
 * compressed against. 4 KB holds a channel message or two; more barely helps.
 */
export const SSE_HISTORY = 4096;
// chunkSize: node:zlib allocates its output in chunks of this size; segments are usually far smaller than the 16 KB default.
// memLevel 4: the same bytes as 8 against a 4 KB history, and about 15% faster to set up.
const SEGMENT = { level: 6, windowBits: 13, memLevel: 4, chunkSize: 1024, finishFlush: zlib.Z_SYNC_FLUSH } as const;
/** How many recent transitions a state remembers (one per variant a publish fans out to, at least). */
const TRANSITIONS = 8;
const crcTable = /* @__PURE__ */ (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
/** CRC-32 (node:zlib's when available: Node 22.2+). */
const crc32: (data: Uint8Array, value: number) => number =
  (nodeZlib as { crc32?: (d: Uint8Array, v: number) => number }).crc32 ??
  ((data, value) => {
    let c = ~value;
    for (let i = 0; i < data.length; i++) c = crcTable[(c ^ data[i]!) & 0xff]! ^ (c >>> 8);
    return ~c >>> 0;
  });

const GZIP_HEADER = new Uint8Array([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 0xff]);
/** A final, empty fixed-Huffman deflate block. */
const FINAL_BLOCK = new Uint8Array([0x03, 0x00]);

/** The last `SSE_HISTORY` bytes of `window` followed by `bytes`. */
function tail(window: Uint8Array, bytes: Uint8Array): Uint8Array {
  if (bytes.byteLength >= SSE_HISTORY) return bytes.slice(bytes.byteLength - SSE_HISTORY);
  const keep = Math.min(window.byteLength, SSE_HISTORY - bytes.byteLength);
  const out = new Uint8Array(keep + bytes.byteLength);
  out.set(window.subarray(window.byteLength - keep));
  out.set(bytes, keep);
  return out;
}

/**
 * What a client's gzip decoder holds on an SSE connection: the recent bytes it
 * was sent. Every connection that was sent the same bytes in the same order is
 * in the same state, and they share it, so the deflate segment that takes them
 * to the next state is compressed once for all of them: a publish to 100,000
 * subscribers compresses once per variant, not 100,000 times. A segment is
 * sync-flushed raw deflate that refers back only into this state's history, so
 * it continues any stream whose decoder holds that history.
 *
 * A connection whose history is its own (it also gets a per-user channel, say)
 * is alone in its state and gets its own segments: the same compression a
 * per-connection compressor would do, never less.
 *
 * States are shared only while connections are in them: a state remembers the
 * states after it weakly, so chains of past states don't build up.
 */
export class GzipHistory {
  /** The state of a decoder that holds nothing (a new stream, or one whose history was forgotten). */
  static readonly EMPTY = new GzipHistory(new Uint8Array(0), new Uint8Array(0));
  /**
   * The states after this one, by message. Held weakly, except from `EMPTY`:
   * its next states (the hello, pings on idle connections) are what new and
   * idle connections share, and nobody stays in them to keep them alive.
   */
  private readonly after = new Map<Uint8Array, WeakRef<GzipHistory> | GzipHistory>();

  private constructor(
    /** The history: the last bytes sent, at most `SSE_HISTORY`. */
    readonly window: Uint8Array,
    /** The compressed bytes that led to this state from the one before. */
    readonly segment: Uint8Array,
  ) {}

  /** The state after `bytes` (compressed on first use; the same `bytes` object finds it again). */
  next(bytes: Uint8Array): GzipHistory {
    const known = this.after.get(bytes);
    if (known instanceof GzipHistory) {
      // Most recently used last, so the ping and hello stay.
      this.after.delete(bytes);
      this.after.set(bytes, known);
      return known;
    }
    const live = known?.deref();
    if (live) return live;
    const raw = nodeZlib.deflateRawSync(bytes, this.window.byteLength ? { ...SEGMENT, dictionary: this.window } : SEGMENT);
    // Copied out: node:zlib returns a view of a larger buffer, which every queued copy of the segment would pin.
    const state = new GzipHistory(tail(this.window, bytes), new Uint8Array(raw));
    if (this.after.size >= TRANSITIONS) {
      for (const [k, v] of this.after) if (v instanceof WeakRef && !v.deref()) this.after.delete(k);
      if (this.after.size >= TRANSITIONS) this.after.delete(this.after.keys().next().value!);
    }
    this.after.set(bytes, this === GzipHistory.EMPTY ? state : new WeakRef(state));
    return state;
  }
}

/**
 * A gzip body for a long-lived SSE connection, compressed through shared
 * `GzipHistory` states instead of a compressor of its own: the connection
 * holds a state, the gzip CRC, and the length. The gzip header and trailer are
 * written here; the body between them is the segments.
 */
class SseGzip {
  private state = GzipHistory.EMPTY;
  private crc = 0;
  private size = 0;

  constructor(
    private readonly out: (bytes: Uint8Array) => void,
    private readonly onEnd: () => void,
  ) {
    out(GZIP_HEADER);
  }

  write(bytes: Uint8Array) {
    this.count(bytes);
    this.state = this.state.next(bytes);
    this.out(this.state.segment);
  }

  /**
   * Writes without taking on history when the connection holds none (pings on
   * idle connections): the bytes go out as a standalone segment and the
   * connection stays in the empty state, which every idle connection shares.
   */
  writeLight(bytes: Uint8Array) {
    if (this.state !== GzipHistory.EMPTY) return this.write(bytes);
    this.count(bytes);
    this.out(GzipHistory.EMPTY.next(bytes).segment);
  }

  /**
   * Forgets the history (an idle connection). The client's decoder keeps its
   * window; later segments just don't refer back into it.
   */
  release() {
    this.state = GzipHistory.EMPTY;
  }

  get active(): boolean {
    return this.state !== GzipHistory.EMPTY;
  }

  end() {
    this.state = GzipHistory.EMPTY;
    this.out(FINAL_BLOCK);
    const t = new Uint8Array(8);
    const v = new DataView(t.buffer);
    v.setUint32(0, this.crc >>> 0, true);
    v.setUint32(4, this.size, true);
    this.out(t);
    this.onEnd();
  }

  destroy() {
    this.state = GzipHistory.EMPTY;
  }

  private count(bytes: Uint8Array) {
    this.crc = crc32(bytes, this.crc);
    this.size = (this.size + bytes.byteLength) >>> 0;
  }
}

/**
 * A response body written in pieces, optionally through one long-lived
 * compressor that is flushed after every write, so each piece can be decoded
 * as soon as it arrives (streaming §1.1, §2.6). Writes are queued, never
 * awaited: `backlog` says how many bytes the consumer hasn't read yet.
 */
export class StreamWriter {
  readonly stream: ReadableStream<Uint8Array>;
  private controller!: ReadableStreamDefaultController<Uint8Array>;
  private readonly z: Gzip | BrotliCompress | SseGzip | undefined;
  private done = false;

  /**
   * `"gzip"` and `"br"` use one node:zlib stream for the whole body (NDJSON);
   * `"sse-gzip"` is gzip compressed through shared history states (SSE).
   */
  constructor(encoding: "gzip" | "br" | "sse-gzip" | undefined, onCancel: () => void) {
    this.stream = new ReadableStream<Uint8Array>(
      {
        start: (c) => {
          this.controller = c;
        },
        cancel: () => {
          this.done = true;
          this.z?.destroy();
          onCancel();
        },
      },
      { highWaterMark: 0, size: (c) => c.byteLength },
    );
    if (encoding === "sse-gzip")
      this.z = new SseGzip(
        (b) => this.enqueue(b),
        () => this.finish(),
      );
    else if (encoding === "gzip") this.z = createGzip({ flush: zlib.Z_SYNC_FLUSH });
    else if (encoding === "br") {
      this.z = createBrotliCompress({ flush: zlib.BROTLI_OPERATION_FLUSH, params: { [zlib.BROTLI_PARAM_QUALITY]: BROTLI_QUALITY } });
    }
    if (this.z && !(this.z instanceof SseGzip)) {
      this.z.on("data", (chunk: Uint8Array) => this.enqueue(chunk));
      this.z.on("end", () => this.finish());
      this.z.on("error", () => this.finish());
    }
  }

  get closed(): boolean {
    return this.done;
  }

  /** Whether the body is compressed. */
  get compressed(): boolean {
    return this.z !== undefined;
  }

  /** Like `write`, but an `"sse-gzip"` body holding no history doesn't take any on. */
  writeLight(bytes: Uint8Array): void {
    if (this.done) return;
    if (this.z instanceof SseGzip) this.z.writeLight(bytes);
    else this.write(bytes);
  }

  /** Forgets an idle `"sse-gzip"` body's compression history (see `SseGzip.release`). */
  release(): void {
    if (this.z instanceof SseGzip) this.z.release();
  }

  /** Whether compression state is held for this body: a node:zlib stream, or SSE history. */
  get compressing(): boolean {
    return this.z instanceof SseGzip ? this.z.active : this.z !== undefined;
  }

  /** Bytes written but not yet read by the consumer. */
  get backlog(): number {
    return this.done ? 0 : Math.max(0, -(this.controller.desiredSize ?? 0));
  }

  write(bytes: Uint8Array): void {
    if (this.done) return;
    if (this.z) this.z.write(bytes);
    else this.enqueue(bytes);
  }

  /**
   * Fails the body at once, dropping everything not yet read (a slow client).
   * The consumer's read rejects, so an adapter closes the socket.
   */
  abort(): void {
    if (this.done) return;
    this.done = true;
    this.z?.destroy();
    try {
      this.controller.error(new Error("viewdat: stream closed (the client stopped reading)"));
    } catch {
      /* already closed or cancelled */
    }
  }

  /** Ends the body after everything written so far. */
  close(): void {
    if (this.done) return;
    this.done = true;
    if (this.z) this.z.end();
    else this.finish();
  }

  /** After `close`: fails the body if the consumer still hasn't read it all, so an adapter frees the socket. */
  expire(): void {
    try {
      this.controller.error(new Error("viewdat: stream closed (the client stopped reading)"));
    } catch {
      /* read to its end, or cancelled */
    }
  }

  private enqueue(bytes: Uint8Array) {
    try {
      this.controller.enqueue(bytes);
    } catch {
      /* the consumer went away */
    }
  }

  private finish() {
    try {
      this.controller.close();
    } catch {
      /* already closed or cancelled */
    }
  }
}
