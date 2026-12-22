import { utf8Length } from "../text-stream.js";

export interface SseParserOptions {
  /** Called with each event's data (its `data:` lines joined with `\n`). */
  onData(data: string): void;
  /** Called with an all-digit `retry:` value, in ms. */
  onRetry?(ms: number): void;
  /**
   * Called once when a line or an event's data passes `maxBytes`; the parser
   * ignores everything after it (the connection should be dropped).
   */
  onError?(message: string): void;
  /** Largest line, and largest event data, in UTF-8 bytes. Default 1 MiB (protocol §11 `payloadBytes`). */
  maxBytes?: number;
}

/**
 * An incremental Server-Sent Events parser (WHATWG HTML §9.2.6), fed decoded
 * text chunks in any split: lines end in CRLF, LF, or CR (a CR at the end of a
 * chunk ends the line, and an LF starting the next chunk is then skipped),
 * comments (`: ping`) are ignored, `retry:` with an all-digit value is
 * reported, and an event is dispatched at the blank line that ends it.
 * `event:` and `id:` are accepted and ignored (Viewdat servers don't send them;
 * the client tracks `seq` itself, streaming §2.2). An unterminated event at
 * the end of the stream is discarded.
 *
 * Memory and time are bounded: a partial line is kept as pieces with a running
 * byte count (linear however the stream is chunked), and a line or an event
 * past `maxBytes` stops the parser with `onError`.
 */
export class SseParser {
  private parts: string[] = [];
  private partBytes = 0;
  private data: string[] = [];
  private dataBytes = 0;
  private started = false;
  private skipLF = false;
  private failed = false;
  private readonly max: number;

  constructor(private readonly opts: SseParserOptions) {
    this.max = opts.maxBytes ?? 1024 * 1024;
  }

  push(chunk: string): void {
    if (this.failed || !chunk) return;
    if (!this.started) {
      this.started = true;
      if (chunk.charCodeAt(0) === 0xfeff) chunk = chunk.slice(1);
    }
    let start = 0;
    if (this.skipLF) {
      this.skipLF = false;
      if (chunk.charCodeAt(0) === 10) start = 1;
    }
    for (let i = start; i < chunk.length; i++) {
      const c = chunk.charCodeAt(i);
      if (c !== 10 && c !== 13) continue;
      let line = chunk.slice(start, i);
      if (this.parts.length) {
        this.parts.push(line);
        line = this.parts.join("");
        this.parts = [];
      }
      this.partBytes = 0;
      if (c === 13) {
        if (i + 1 === chunk.length) this.skipLF = true;
        else if (chunk.charCodeAt(i + 1) === 10) i++;
      }
      start = i + 1;
      if (!this.line(line) || this.failed) return;
    }
    if (start < chunk.length) {
      const rest = chunk.slice(start);
      this.parts.push(rest);
      this.partBytes += utf8Length(rest, this.max + 1);
      if (this.partBytes > this.max) this.fail(`SSE line exceeds ${this.max} bytes`);
    }
  }

  private fail(message: string): void {
    this.failed = true;
    this.parts = [];
    this.data = [];
    this.opts.onError?.(message);
  }

  /** Handles one line; false when the parser failed. */
  private line(line: string): boolean {
    if (line === "") {
      if (this.data.length) {
        const data = this.data.join("\n");
        this.data = [];
        this.dataBytes = 0;
        this.opts.onData(data);
      }
      return true;
    }
    if (line.charCodeAt(0) === 58 /* ':' */) return true; // comment, e.g. `: ping`
    const colon = line.indexOf(":");
    const field = colon < 0 ? line : line.slice(0, colon);
    let value = colon < 0 ? "" : line.slice(colon + 1);
    if (value.charCodeAt(0) === 32) value = value.slice(1);
    if (field === "data") {
      this.dataBytes += utf8Length(value, this.max + 1) + (this.data.length ? 1 : 0);
      if (this.dataBytes > this.max) {
        this.fail(`SSE event exceeds ${this.max} bytes`);
        return false;
      }
      this.data.push(value);
    } else if (field === "retry" && /^\d+$/.test(value)) this.opts.onRetry?.(Number(value));
    return true;
  }
}
