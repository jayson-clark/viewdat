// Response bodies read as they arrive: decoded text, NDJSON lines, and the payload limit in bytes.

/** A response whose body is read incrementally, as decoded text chunks. */
export interface StreamingResponse {
  status: number;
  headers: {
    /** A response header, or `null` when absent (case-insensitive, like `Headers.get`). */
    get(name: string): string | null;
  };
  /** Decoded text, chunked as it arrives. Ends with the response; throws if the connection breaks or the signal aborts. */
  body: AsyncIterable<string>;
}

/** The request a `StreamFetch` opens. */
export interface StreamRequest {
  method: "GET" | "POST";
  headers: Record<string, string>;
  body?: string;
  signal: AbortSignal;
}

/**
 * Opens a request and reads its body incrementally. The default
 * (`fetchTextStream`) uses `fetch` and `ReadableStream`; React Native's fetch
 * doesn't stream bodies, so `@viewdat/react-native` supplies an
 * XMLHttpRequest-based one (`xhrTextStream`).
 */
export type StreamFetch = (url: string, init: StreamRequest) => Promise<StreamingResponse>;

/** A `StreamFetch` over `fetch` + `ReadableStream` (falls back to reading the whole body where there is no stream). */
export function fetchTextStream(fetchFn: typeof fetch = fetch.bind(globalThis)): StreamFetch {
  return async (url, init) => {
    const res = await fetchFn(url, { method: init.method, headers: init.headers, body: init.body, signal: init.signal });
    return { status: res.status, headers: res.headers, body: responseText(res) };
  };
}

async function* responseText(res: Response): AsyncGenerator<string> {
  if (!res.body) {
    const text = await res.text();
    if (text) yield text;
    return;
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let done = false;
  try {
    for (;;) {
      const r = await reader.read();
      if (r.done) break;
      const s = decoder.decode(r.value, { stream: true });
      if (s) yield s;
    }
    done = true;
    const tail = decoder.decode();
    if (tail) yield tail;
  } finally {
    if (!done) reader.cancel().catch(() => {});
  }
}

/** UTF-8 byte length of `s` as `TextEncoder` encodes it (a lone surrogate is 3 bytes), counting at most past `max` (it stops early once over). */
export function utf8Length(s: string, max = Infinity): number {
  if (s.length > max) return s.length;
  let n = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c < 0x80) n += 1;
    else if (c < 0x800) n += 2;
    else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length && (s.charCodeAt(i + 1) & 0xfc00) === 0xdc00) {
      n += 4; // a surrogate pair
      i++;
    } else n += 3; // a lone surrogate counts as U+FFFD, as TextEncoder does
    if (n > max) return n;
  }
  return n;
}

/** True when `s` is more than `max` UTF-8 bytes; skips the count when the length alone decides. */
function overBytes(s: string, max: number): boolean {
  if (s.length > max) return true;
  if (s.length * 3 <= max) return false;
  return utf8Length(s, max) > max;
}

/** One NDJSON line: a parsed value, or why it couldn't be read (the stream ends after it). */
export type StreamLine = { ok: true; value: unknown } | { ok: false; message: string; code?: "limit_exceeded" };

/**
 * Splits a text stream into NDJSON lines (streaming §1.1) and parses each.
 * Lines longer than `maxBytes` (the payload limit applies per line) or that
 * aren't JSON yield an error and end the iteration. Blank lines are skipped;
 * `\r\n` is accepted; a final line without `\n` still counts. Linear in the
 * stream size however it is chunked: a partial line is kept as a list of
 * pieces with a running byte count, and joined once when it ends.
 */
export async function* ndjsonLines(chunks: AsyncIterable<string>, maxBytes: number): AsyncGenerator<StreamLine> {
  const tooLong: StreamLine = { ok: false, code: "limit_exceeded", message: `line exceeds ${maxBytes} bytes` };
  const parse = (raw: string): StreamLine | null => {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (!line.trim()) return null;
    if (overBytes(line, maxBytes)) return tooLong;
    try {
      return { ok: true, value: JSON.parse(line) };
    } catch (e) {
      return { ok: false, message: `invalid JSON line: ${(e as Error)?.message}` };
    }
  };
  const parts: string[] = [];
  let pending = 0;
  for await (const chunk of chunks) {
    let nl = chunk.indexOf("\n");
    if (nl < 0) {
      parts.push(chunk);
      pending += utf8Length(chunk, maxBytes + 1);
      if (pending > maxBytes + 1) {
        yield tooLong;
        return;
      }
      continue;
    }
    parts.push(chunk.slice(0, nl));
    let line: string | null = parts.join("");
    parts.length = 0;
    let start = nl + 1;
    for (;;) {
      const r = parse(line);
      if (r) {
        yield r;
        if (!r.ok) return;
      }
      nl = chunk.indexOf("\n", start);
      if (nl < 0) break;
      line = chunk.slice(start, nl);
      start = nl + 1;
    }
    const rest = chunk.slice(start);
    pending = 0;
    if (rest) {
      parts.push(rest);
      pending = utf8Length(rest, maxBytes + 1);
      // One byte of slack: the line may still end in `\r`, which isn't counted.
      if (pending > maxBytes + 1) {
        yield tooLong;
        return;
      }
    }
  }
  const r = parse(parts.join(""));
  if (r) yield r;
}

type BodyText = { ok: true; text: string } | { ok: false; message: string; code?: "limit_exceeded" };

/** Reads a whole text stream, failing as soon as it passes `maxBytes` (linear). */
export async function readAll(chunks: AsyncIterable<string>, maxBytes: number): Promise<BodyText> {
  const parts: string[] = [];
  let n = 0;
  for await (const chunk of chunks) {
    parts.push(chunk);
    n += utf8Length(chunk, maxBytes + 1);
    if (n > maxBytes) return { ok: false, code: "limit_exceeded", message: `payload exceeds ${maxBytes} bytes` };
  }
  return { ok: true, text: parts.join("") };
}
