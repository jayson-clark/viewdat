import { MEDIA_TYPE, NDJSON_MEDIA_TYPE, PROTOCOL_VERSION, type Document, type EventRequest, type Op } from "@viewdat/protocol";
import type { EventResult, EventSender } from "./dispatcher.js";
import { fetchTextStream, ndjsonLines, readAll, type StreamFetch, type StreamingResponse, type StreamLine } from "./text-stream.js";
import type { ThemeLoadResult, ThemeLoader } from "./themes.js";
import { isViewPath } from "./url.js";
import { isObj } from "./values.js";

/** `Accept` for progressive loads (streaming §1.1). */
export const PROGRESSIVE_ACCEPT = `${NDJSON_MEDIA_TYPE}, ${MEDIA_TYPE};q=0.9`;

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
  /** How long a page load or event may take, in ms (default 60,000; 0: no limit). After its first line, how long a progressive load may be silent, if over 45,000. */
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
      /** Progressive responses: the lines after the first (streaming §1). */
      rest?: AsyncIterable<StreamLine>;
    }
  | { kind: "not_modified" }
  /** `204`: the view is empty (protocol §2.1). */
  | { kind: "empty"; etag?: string }
  | { kind: "error"; status: number; error?: { code: string; message?: string }; retryAfterMs?: number }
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
const MAX_RETRY_AFTER_MS = 30_000;

/**
 * The least silence that ends a progressive load. Servers send nothing while their deferred parts render, each for up
 * to 30 s by default (streaming §1.3), so a shorter `timeout` doesn't apply between lines.
 */
const MIN_QUIET_MS = 45_000;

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

  /** The `timeout` option in ms, or 0 when it is off. */
  private get timeout(): number {
    const ms = this.opts.timeout ?? 60_000;
    return ms > 0 && ms !== Infinity ? ms : 0;
  }

  /**
   * Runs a request with a time limit for its response (for a progressive load, its first line). Past it the request is
   * aborted and fails like a lost connection. The controller given to `run` also follows `signal`.
   */
  private timed<T>(signal: AbortSignal | undefined, late: (message: string) => T, run: (ctl: AbortController) => Promise<T>): Promise<T> {
    const ctl = new AbortController();
    if (signal?.aborted) ctl.abort();
    else signal?.addEventListener("abort", () => ctl.abort(), { once: true });
    const ms = this.timeout;
    if (!ms) return run(ctl);
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        resolve(late(`no response within ${ms / 1000} s`));
        ctl.abort();
      }, ms);
      run(ctl)
        .then(resolve, reject)
        .finally(() => clearTimeout(timer));
    });
  }

  loadDocument(path: string, opts: LoadOptions = {}): Promise<LoadResult> {
    return this.timed<LoadResult>(
      opts.signal,
      (message) => ({ kind: "network", message }),
      (ctl) => (opts.progressive ? this.loadProgressive(path, opts.etag, ctl) : this.loadPlain(path, opts.etag, ctl.signal)),
    );
  }

  /** Sends a request and reads its JSON body. A connection that can't be made, or breaks, is `ok: false`. */
  private async request(path: string, init: RequestInit, headers: Record<string, string> | Promise<Record<string, string>>): Promise<Answer> {
    try {
      const res = await this.fetch(this.url(path), { ...init, headers: await headers });
      return { ok: true, res, body: await this.readJson(res) };
    } catch (e) {
      return { ok: false, message: messageOf(e) };
    }
  }

  private async loadPlain(path: string, etag: string | undefined, signal: AbortSignal): Promise<LoadResult> {
    const a = await this.request(path, { method: "GET", signal }, this.headers(etag ? { "If-None-Match": etag } : undefined));
    return a.ok ? loadResult(a.res, a.body) : { kind: "network", message: a.message };
  }

  /**
   * A progressive load (streaming §1.1): NDJSON `Accept`, body read
   * incrementally. Returns after line 1; the parser is chosen by `Content-Type`. The lines after it end like a lost
   * connection when nothing arrives for too long.
   */
  private async loadProgressive(path: string, etag: string | undefined, ctl: AbortController): Promise<LoadResult> {
    try {
      const extra: Record<string, string> = { Accept: PROGRESSIVE_ACCEPT };
      if (etag) extra["If-None-Match"] = etag;
      const res = await this.streamFetch(this.url(path), { method: "GET", headers: await this.headers(extra), signal: ctl.signal });
      if (hasNoBody(res.status)) {
        ctl.abort();
        return loadResult(res, EMPTY_BODY);
      }
      if (isOk(res.status) && res.headers.get("Content-Type")?.includes(NDJSON_MEDIA_TYPE)) {
        const ms = this.timeout;
        const lines = ndjsonLines(ms ? untilQuiet(res.body, Math.max(ms, MIN_QUIET_MS), ctl) : res.body, this.maxBytes);
        const first = await lines.next();
        if (first.done) return { kind: "invalid", message: "empty progressive response" };
        if (!first.value.ok) ctl.abort();
        const result = loadResult(res, first.value);
        return result.kind === "document" ? { ...result, rest: lines } : result;
      }
      const all = await readAll(res.body, this.maxBytes).catch((e: unknown) => {
        // An error response is one even when its body doesn't arrive.
        if (isOk(res.status)) throw e;
        return { ok: false as const, message: messageOf(e) };
      });
      if (!all.ok) ctl.abort();
      return loadResult(res, all.ok ? parseJson(all.text) : all);
    } catch (e) {
      return { kind: "network", message: messageOf(e) };
    }
  }

  /** Fetches a theme resource (HTTP §10): public, so it carries no `Viewdat-*` or app headers. */
  async loadTheme(id: string, opts: { signal?: AbortSignal }): Promise<ThemeLoadResult> {
    const init = { method: "GET", signal: opts.signal };
    const a = await this.request(`/_viewdat/themes/${encodeURIComponent(id)}`, init, { Accept: "application/json" });
    if (!a.ok) return { kind: "network", message: a.message };
    if (!a.res.ok) return { kind: "error", status: a.res.status, error: errorOf(a.body) };
    return a.body.ok ? { kind: "theme", theme: a.body.value } : { kind: "invalid", message: a.body.message };
  }

  async openStream(path: string, opts: { headers: Record<string, string>; signal: AbortSignal }): Promise<StreamingResponse> {
    return this.streamFetch(this.url(path), { method: "GET", headers: await this.headers(opts.headers), signal: opts.signal });
  }

  sendEvent(path: string, req: EventRequest, opts: { signal: AbortSignal; idempotencyKey?: string }): Promise<EventResult> {
    return this.timed<EventResult>(
      opts.signal,
      (message) => ({ ok: false, status: 0, error: { code: "network", message } }),
      (ctl) => this.postEvent(path, req, opts.idempotencyKey ?? uuid(), ctl.signal),
    );
  }

  private async postEvent(path: string, req: EventRequest, key: string, signal: AbortSignal): Promise<EventResult> {
    const headers = this.headers({ "Content-Type": "application/json", "Viewdat-Idempotency-Key": key });
    const a = await this.request(path, { method: "POST", body: JSON.stringify(req), signal }, headers);
    if (!a.ok) return { ok: false, status: 0, error: { code: "network", message: a.message } };
    const { res, body } = a;
    const { ops } = fieldsOf(body);
    const batch = Array.isArray(ops) ? (ops as Op[]) : undefined;
    if (!res.ok) return { ok: false, status: res.status, error: errorOf(body), ops: batch };
    if (batch) return { ok: true, ops: batch };
    const message = body.ok ? "response is not a batch" : body.message;
    return { ok: false, status: 0, error: { code: (!body.ok && body.code) || "invalid_response", message } };
  }

  /**
   * Reads and parses a JSON body, enforcing the payload limit without buffering past it:
   * a `Content-Length` over the limit is rejected before reading, and a streamed body is
   * cancelled as soon as it passes the limit. Throws only when the connection breaks.
   */
  private async readJson(res: Response): Promise<JsonBody> {
    if (hasNoBody(res.status)) return EMPTY_BODY;
    const max = this.maxBytes;
    const declared = Number(res.headers.get("Content-Length"));
    if (declared > max) {
      res.body?.cancel().catch(() => {});
      return { ok: false, code: "limit_exceeded", message: `payload of ${declared} bytes exceeds ${max}` };
    }
    let bytes: Uint8Array;
    if (!res.body) {
      bytes = new Uint8Array(await res.arrayBuffer());
      if (bytes.byteLength > max) return { ok: false, code: "limit_exceeded", message: `payload of ${bytes.byteLength} bytes exceeds ${max}` };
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
          return { ok: false, code: "limit_exceeded", message: `payload exceeds ${max} bytes` };
        }
        chunks.push(r.value);
      }
      bytes = chunks.length === 1 ? chunks[0]! : concat(chunks, n);
    }
    return parseJson(new TextDecoder().decode(bytes));
  }
}

/** `chunks`, until none arrives for `ms`: then the request is aborted, and the iteration throws as for a lost connection. */
async function* untilQuiet(chunks: AsyncIterable<string>, ms: number, ctl: AbortController): AsyncGenerator<string> {
  const it = chunks[Symbol.asyncIterator]();
  try {
    for (;;) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const quiet = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`nothing received for ${ms / 1000} s`));
          ctl.abort();
        }, ms);
      });
      const r = await Promise.race([it.next(), quiet]).finally(() => clearTimeout(timer));
      if (r.done) return;
      yield r.value;
    }
  } finally {
    // Not awaited: a read that hangs would hold it up.
    it.return?.().catch(() => {});
  }
}

/** A JSON body, parsed, or why it couldn't be read. */
type JsonBody = StreamLine;

const EMPTY_BODY: JsonBody = { ok: false, message: "empty body" };

type Answer = { ok: true; res: Response; body: JsonBody } | { ok: false; message: string };

const isOk = (status: number) => status >= 200 && status < 300;
const hasNoBody = (status: number) => status === 204 || status === 304;
const messageOf = (e: unknown) => (e as Error)?.message ?? String(e);

/** The fields of a body that is an object, such as the envelope of an error or a batch. */
const fieldsOf = (body: JsonBody): Record<string, unknown> => (body.ok && isObj(body.value) ? body.value : {});

/** The `error` of an error response, if its body has one. */
function errorOf(body: JsonBody): { code: string; message?: string } | undefined {
  const { error } = fieldsOf(body);
  return isObj(error) ? (error as { code: string; message?: string }) : undefined;
}

/** What the response to a load says, given its body (for a progressive one, its first line). */
function loadResult({ status, headers }: Pick<StreamingResponse, "status" | "headers">, body: JsonBody): LoadResult {
  const etag = headers.get("ETag") ?? undefined;
  if (status === 304) return { kind: "not_modified" };
  if (status === 204) return { kind: "empty", etag };
  if (!isOk(status)) return { kind: "error", status, error: errorOf(body), retryAfterMs: parseRetryAfter(headers.get("Retry-After")) };
  if (!body.ok) return { kind: "invalid", message: body.message, code: body.code };
  return { kind: "document", document: body.value as Document, etag };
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
  if (!text) return EMPTY_BODY;
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch (e) {
    return { ok: false, message: `invalid JSON: ${(e as Error)?.message}` };
  }
}
