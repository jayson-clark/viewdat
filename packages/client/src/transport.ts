import { MEDIA_TYPE, NDJSON_MEDIA_TYPE, PROTOCOL_VERSION, type Document, type EventRequest, type Op } from "@viewdat/protocol";
import type { EventResult, EventSender } from "./dispatcher.js";
import type { ThemeLoadResult, ThemeLoader } from "./themes.js";
import { isViewPath } from "./url.js";

export { MEDIA_TYPE };
/** `Accept` for progressive loads (streaming §1.1). */
export const PROGRESSIVE_ACCEPT = `${NDJSON_MEDIA_TYPE}, ${MEDIA_TYPE};q=0.9`;

// ── Byte streams ───────────────────────────────────────────────────────────

/** A response whose body is read incrementally, as decoded text chunks. */
export interface StreamingResponse {
  status: number;
  headers: {
    /** A response header, or `null` when absent (case-insensitive, like `Headers.get`). */
    get(name: string): string | null;
  };
  url: string;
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
    return { status: res.status, headers: res.headers, url: res.url, body: responseText(res) };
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

type BodyText = { ok: true; text: string } | { ok: false; message: string; tooLarge?: true };

/** Reads a whole text stream, failing as soon as it passes `maxBytes` (linear). */
async function readAll(chunks: AsyncIterable<string>, maxBytes: number): Promise<BodyText> {
  const parts: string[] = [];
  let n = 0;
  for await (const chunk of chunks) {
    parts.push(chunk);
    n += utf8Length(chunk, maxBytes + 1);
    if (n > maxBytes) return { ok: false, tooLarge: true, message: `payload exceeds ${maxBytes} bytes` };
  }
  return { ok: true, text: parts.join("") };
}

/** Who the client is; sent as headers on every request (HTTP §2). */
export interface ClientIdentity {
  catalog: { name: string; version: number };
  platform: string;
  appVersion?: string;
  /** The single resolved locale (`Viewdat-Locale`). */
  locale(): string;
  /** IANA time zone (`Viewdat-Timezone`). */
  timezone(): string;
}

export interface HttpTransportOptions {
  baseUrl: string;
  identity: ClientIdentity;
  fetch?: typeof fetch;
  /** Extra headers for every request (auth). */
  headers?: () => Record<string, string> | Promise<Record<string, string>>;
  /**
   * Decoded payload limit in bytes (protocol §11 `payloadBytes`), per NDJSON line for progressive loads.
   * Bodies are read incrementally and abandoned as soon as they pass it. Default 1 MiB.
   */
  payloadBytes?: number;
  /** How long a page load or event may take, in ms (default 60,000; 0: no limit). */
  timeout?: number;
  /** Incremental body reads (progressive loads, channel stream). Default: `fetchTextStream(fetch)`. */
  streamFetch?: StreamFetch;
}

/** The outcome of a document load: a document, not modified (`304`), empty (`204`), or a failure (returned, not thrown). */
export type LoadResult =
  | {
      kind: "document";
      document: Document;
      etag?: string;
      url: string;
      /** Progressive responses: the lines after the first (streaming §1). */
      rest?: AsyncIterable<StreamLine>;
    }
  | { kind: "not_modified" }
  /** `204`: the view is empty (protocol §2.1). */
  | { kind: "empty"; etag?: string }
  | { kind: "error"; status: number; error?: { code: string; message?: string }; ops?: Op[]; retryAfterMs?: number }
  | { kind: "network"; message: string }
  | { kind: "invalid"; message: string; code?: "limit_exceeded" };

/** Per-load options: the cached ETag to revalidate with (`If-None-Match`), an abort signal, and progressive mode. */
export interface LoadOptions {
  etag?: string;
  signal?: AbortSignal;
  /** Ask for a progressive (NDJSON) response (streaming §1.1). */
  progressive?: boolean;
}

export interface DocumentLoader {
  loadDocument(path: string, opts: LoadOptions): Promise<LoadResult>;
}

/** What the channel connection needs from a transport (streaming §2.2). */
export interface StreamingTransport {
  /** Opens a long-lived GET with the standard headers plus `headers`. */
  openStream(path: string, opts: { headers: Record<string, string>; signal: AbortSignal }): Promise<StreamingResponse>;
}

/** Event and document transport; the streaming methods are needed only for channels. */
export type Transport = EventSender & DocumentLoader & Partial<StreamingTransport> & Partial<ThemeLoader>;

export function uuid(): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (c?.randomUUID) return c.randomUUID();
  // RFC 4122 v4 from Math.random, for runtimes without crypto.randomUUID.
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (ch) => {
    const r = (Math.random() * 16) | 0;
    return (ch === "x" ? r : (r & 0x3) | 0x8).toString(16);
  });
}

/** The longest `Retry-After` the client honors; longer values are clamped to it. */
export const MAX_RETRY_AFTER_MS = 30_000;

/** Parses Retry-After (seconds or HTTP date) into ms, clamped to [0, MAX_RETRY_AFTER_MS]. */
export function parseRetryAfter(value: string | null, now = Date.now()): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  const secs = trimmed === "" ? NaN : Number(trimmed);
  const ms = Number.isFinite(secs) ? secs * 1000 : Date.parse(trimmed) - now;
  return Number.isNaN(ms) ? undefined : Math.min(MAX_RETRY_AFTER_MS, Math.max(0, ms));
}

/**
 * The HTTP transport (spec/http.md). Views are loaded with GET and events
 * posted to the same path. Compression is negotiated by the platform's HTTP
 * stack (browsers and React Native send `Accept-Encoding` themselves and
 * forbid setting it).
 */
export class HttpTransport implements EventSender, DocumentLoader, StreamingTransport, ThemeLoader {
  private readonly fetch: typeof fetch;
  private readonly maxBytes: number;
  private streamFetchFn: StreamFetch | undefined;

  constructor(private readonly opts: HttpTransportOptions) {
    this.fetch = opts.fetch ?? fetch.bind(globalThis);
    this.maxBytes = opts.payloadBytes ?? 1024 * 1024;
    this.streamFetchFn = opts.streamFetch;
  }

  private get streamFetch(): StreamFetch {
    return (this.streamFetchFn ??= fetchTextStream(this.fetch));
  }

  url(path: string): string {
    const base = this.opts.baseUrl.replace(/\/+$/, "");
    const p = path.startsWith("/") ? path : `/${path}`;
    // With no base (the page's own origin), `//host` would name another server. `/.//host` is the same path here.
    return base || isViewPath(p) ? base + p : `/.${p}`;
  }

  async headers(extra?: Record<string, string>): Promise<Record<string, string>> {
    const id = this.opts.identity;
    const h: Record<string, string> = {
      Accept: MEDIA_TYPE,
      "Viewdat-Protocol": PROTOCOL_VERSION,
      "Viewdat-Catalog": `${id.catalog.name}@${id.catalog.version}`,
      "Viewdat-Platform": id.platform,
      "Viewdat-Locale": id.locale(),
      "Viewdat-Timezone": id.timezone(),
    };
    if (id.appVersion) h["Viewdat-App-Version"] = id.appVersion;
    Object.assign(h, await this.opts.headers?.(), extra);
    return h;
  }

  /**
   * Runs a request with a time limit for its response (for a progressive load, its first line). Past it the request is
   * aborted and fails like a lost connection. The signal given to `run` also follows `signal`.
   */
  private timed<T>(signal: AbortSignal | undefined, late: (message: string) => T, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const ctl = new AbortController();
    if (signal?.aborted) ctl.abort();
    else signal?.addEventListener("abort", () => ctl.abort(), { once: true });
    const ms = this.opts.timeout ?? 60_000;
    if (ms <= 0 || ms === Infinity) return run(ctl.signal);
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        resolve(late(`no response within ${ms / 1000} s`));
        ctl.abort();
      }, ms);
      run(ctl.signal)
        .then(resolve, reject)
        .finally(() => clearTimeout(timer));
    });
  }

  loadDocument(path: string, opts: LoadOptions = {}): Promise<LoadResult> {
    return this.timed<LoadResult>(
      opts.signal,
      (message) => ({ kind: "network", message }),
      (signal) => (opts.progressive ? this.loadProgressive(path, { ...opts, signal }) : this.loadPlain(path, { ...opts, signal })),
    );
  }

  private async loadPlain(path: string, opts: LoadOptions): Promise<LoadResult> {
    let res: Response;
    try {
      res = await this.fetch(this.url(path), {
        method: "GET",
        headers: await this.headers(opts.etag ? { "If-None-Match": opts.etag } : undefined),
        signal: opts.signal,
      });
    } catch (e) {
      return { kind: "network", message: (e as Error)?.message ?? String(e) };
    }
    if (res.status === 304) return { kind: "not_modified" };
    if (res.status === 204) return emptyResult(res.headers.get("ETag"));
    let body: JsonBody;
    try {
      body = await this.readJson(res);
    } catch (e) {
      return { kind: "network", message: (e as Error)?.message ?? String(e) };
    }
    if (!res.ok) return this.errorResult(res.status, body, res.headers.get("Retry-After"));
    if (!body.ok) return invalid(body);
    return { kind: "document", document: body.value as Document, etag: res.headers.get("ETag") ?? undefined, url: res.url };
  }

  /**
   * A progressive load (streaming §1.1): NDJSON `Accept`, body read
   * incrementally. Returns after line 1; the parser is chosen by `Content-Type`.
   */
  private async loadProgressive(path: string, opts: LoadOptions): Promise<LoadResult> {
    const controller = new AbortController();
    const signal = opts.signal;
    if (signal) {
      if (signal.aborted) controller.abort();
      else signal.addEventListener("abort", () => controller.abort(), { once: true });
    }
    let res: StreamingResponse;
    try {
      const extra: Record<string, string> = { Accept: PROGRESSIVE_ACCEPT };
      if (opts.etag) extra["If-None-Match"] = opts.etag;
      res = await this.streamFetch(this.url(path), { method: "GET", headers: await this.headers(extra), signal: controller.signal });
    } catch (e) {
      return { kind: "network", message: (e as Error)?.message ?? String(e) };
    }
    if (res.status === 204) {
      controller.abort();
      return emptyResult(res.headers.get("ETag"));
    }
    const contentType = res.headers.get("Content-Type") ?? "";
    const ok = res.status >= 200 && res.status < 300;
    if (res.status === 304 || (ok && contentType.includes(NDJSON_MEDIA_TYPE))) {
      const etag = res.headers.get("ETag") ?? undefined;
      if (res.status === 304) {
        controller.abort();
        return { kind: "not_modified" };
      }
      const lines = ndjsonLines(res.body, this.maxBytes);
      let first: IteratorResult<StreamLine>;
      try {
        first = await lines.next();
      } catch (e) {
        return { kind: "network", message: (e as Error)?.message ?? String(e) };
      }
      if (first.done) return { kind: "invalid", message: "empty progressive response" };
      if (!first.value.ok) {
        controller.abort();
        return invalid(first.value);
      }
      return { kind: "document", document: first.value.value as Document, etag, url: res.url, rest: lines };
    }
    let body: JsonBody;
    try {
      const all = await readAll(res.body, this.maxBytes);
      if (!all.ok) controller.abort();
      body = !all.ok ? all : !all.text ? { ok: false, message: "empty body" } : parseJson(all.text);
    } catch (e) {
      if (!ok) body = { ok: false, message: (e as Error)?.message };
      else return { kind: "network", message: (e as Error)?.message ?? String(e) };
    }
    if (!ok) return this.errorResult(res.status, body, res.headers.get("Retry-After"));
    if (!body.ok) return invalid(body);
    return { kind: "document", document: body.value as Document, etag: res.headers.get("ETag") ?? undefined, url: res.url };
  }

  /** Fetches a theme resource (HTTP §10): public, so it carries no `Viewdat-*` or app headers. */
  async loadTheme(id: string, opts: { signal?: AbortSignal }): Promise<ThemeLoadResult> {
    let res: Response;
    try {
      res = await this.fetch(this.url(`/_viewdat/themes/${encodeURIComponent(id)}`), {
        method: "GET",
        headers: { Accept: "application/json" },
        signal: opts.signal,
      });
    } catch (e) {
      return { kind: "network", message: (e as Error)?.message ?? String(e) };
    }
    let body: JsonBody;
    try {
      body = await this.readJson(res);
    } catch (e) {
      return { kind: "network", message: (e as Error)?.message ?? String(e) };
    }
    if (!res.ok) {
      const env = body.ok && isObj(body.value) ? body.value : {};
      return { kind: "error", status: res.status, ...(isObj(env.error) ? { error: env.error as { code: string; message?: string } } : {}) };
    }
    return body.ok ? { kind: "theme", theme: body.value } : { kind: "invalid", message: body.message };
  }

  private errorResult(status: number, body: JsonBody, retryAfter: string | null): LoadResult {
    const env = body.ok && isObj(body.value) ? body.value : {};
    return {
      kind: "error",
      status,
      error: isObj(env.error) ? (env.error as { code: string; message?: string }) : undefined,
      ops: Array.isArray(env.ops) ? (env.ops as Op[]) : undefined,
      retryAfterMs: parseRetryAfter(retryAfter),
    };
  }

  async openStream(path: string, opts: { headers: Record<string, string>; signal: AbortSignal }): Promise<StreamingResponse> {
    return this.streamFetch(this.url(path), { method: "GET", headers: await this.headers(opts.headers), signal: opts.signal });
  }

  sendEvent(path: string, req: EventRequest, opts: { signal: AbortSignal; idempotencyKey?: string }): Promise<EventResult> {
    return this.timed<EventResult>(
      opts.signal,
      (message) => ({ ok: false, status: 0, error: { code: "network", message } }),
      (signal) => this.postEvent(path, req, { ...opts, signal }),
    );
  }

  private async postEvent(path: string, req: EventRequest, opts: { signal: AbortSignal; idempotencyKey?: string }): Promise<EventResult> {
    let res: Response;
    try {
      res = await this.fetch(this.url(path), {
        method: "POST",
        headers: await this.headers({ "Content-Type": "application/json", "Viewdat-Idempotency-Key": opts.idempotencyKey ?? uuid() }),
        body: JSON.stringify(req),
        signal: opts.signal,
      });
    } catch (e) {
      return { ok: false, status: 0, error: { code: "network", message: (e as Error)?.message } };
    }
    let body: JsonBody;
    try {
      body = await this.readJson(res);
    } catch (e) {
      return { ok: false, status: 0, error: { code: "network", message: (e as Error)?.message } };
    }
    if (!res.ok) {
      const env = body.ok && isObj(body.value) ? body.value : {};
      return {
        ok: false,
        status: res.status,
        ...(isObj(env.error) ? { error: env.error as { code: string; message?: string } } : {}),
        ...(Array.isArray(env.ops) ? { ops: env.ops as Op[] } : {}),
      };
    }
    if (!body.ok && body.tooLarge) return { ok: false, status: 0, error: { code: "limit_exceeded", message: body.message } };
    if (!body.ok || !isObj(body.value) || !Array.isArray(body.value.ops)) {
      return { ok: false, status: 0, error: { code: "invalid_response", message: body.ok ? "response is not a batch" : body.message } };
    }
    return { ok: true, ops: body.value.ops as Op[] };
  }

  /**
   * Reads and parses a JSON body, enforcing the payload limit without buffering past it:
   * a `Content-Length` over the limit is rejected before reading, and a streamed body is
   * cancelled as soon as it passes the limit. Throws only when the connection breaks.
   */
  private async readJson(res: Response): Promise<JsonBody> {
    const max = this.maxBytes;
    const declared = Number(res.headers.get("Content-Length"));
    if (declared > max) {
      res.body?.cancel().catch(() => {});
      return { ok: false, tooLarge: true, message: `payload of ${declared} bytes exceeds ${max}` };
    }
    let bytes: Uint8Array;
    if (!res.body) {
      bytes = new Uint8Array(await res.arrayBuffer());
      if (bytes.byteLength > max) return { ok: false, tooLarge: true, message: `payload of ${bytes.byteLength} bytes exceeds ${max}` };
    } else {
      const reader = res.body.getReader();
      const chunks: Uint8Array[] = [];
      let n = 0;
      for (;;) {
        const r = await reader.read();
        if (r.done) break;
        n += r.value.byteLength;
        if (n > max) {
          reader.cancel().catch(() => {});
          return { ok: false, tooLarge: true, message: `payload exceeds ${max} bytes` };
        }
        chunks.push(r.value);
      }
      bytes = chunks.length === 1 ? chunks[0]! : concat(chunks, n);
    }
    if (bytes.byteLength === 0) return { ok: false, message: "empty body" };
    return parseJson(new TextDecoder().decode(bytes));
  }
}

type JsonBody = { ok: true; value: unknown } | { ok: false; message: string; tooLarge?: true; code?: "limit_exceeded" };

function emptyResult(etag: string | null): LoadResult {
  return etag ? { kind: "empty", etag } : { kind: "empty" };
}

function invalid(body: { message: string; tooLarge?: true; code?: "limit_exceeded" }): LoadResult {
  return body.tooLarge || body.code === "limit_exceeded"
    ? { kind: "invalid", message: body.message, code: "limit_exceeded" }
    : { kind: "invalid", message: body.message };
}

function concat(chunks: Uint8Array[], n: number): Uint8Array {
  const out = new Uint8Array(n);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

function parseJson(text: string): JsonBody {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch (e) {
    return { ok: false, message: `invalid JSON: ${(e as Error)?.message}` };
  }
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
