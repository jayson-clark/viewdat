import type { StreamFetch, StreamingResponse } from "@viewdat/client";
import { utf8Length } from "@viewdat/client/internal";

/** The part of XMLHttpRequest this uses (React Native's implementation, or a test double). */
export interface XhrLike {
  open(method: string, url: string): void;
  setRequestHeader(name: string, value: string): void;
  send(body?: string | null): void;
  abort(): void;
  getResponseHeader(name: string): string | null;
  readonly readyState: number;
  readonly status: number;
  readonly responseText: string;
  readonly responseURL?: string;
  responseType: string;
  onreadystatechange: (() => void) | null;
  onprogress: (() => void) | null;
  onload: (() => void) | null;
  onerror: (() => void) | null;
  ontimeout: (() => void) | null;
  onabort?: (() => void) | null;
}

/** Passed to `onBufferLimit` when a stream is ended because its response grew past `maxBufferedBytes`. */
export interface XhrBufferLimitInfo {
  url: string;
  /** UTF-8 bytes received on this request. */
  bytes: number;
  maxBufferedBytes: number;
}

export interface XhrTextStreamOptions {
  /** Default: the global `XMLHttpRequest`. */
  XMLHttpRequest?: new () => XhrLike;
  /**
   * XMLHttpRequest keeps the whole response in `responseText`, so a long-lived
   * stream grows without bound. Past this many UTF-8 bytes the stream is ended
   * as if the server had closed it (and `onBufferLimit` is called); the
   * channel connection then reconnects with `Last-Event-ID`, losing nothing.
   * Default 4 MiB.
   */
  maxBufferedBytes?: number;
  /** Called when a stream is ended at `maxBufferedBytes`. The native `createClient` reports it as a `stream_buffer_limit` diagnostic. */
  onBufferLimit?: (info: XhrBufferLimitInfo) => void;
}

const HEADERS_RECEIVED = 2;
const LOADING = 3;

function abortError(): Error {
  const e = new Error("The operation was aborted.");
  e.name = "AbortError";
  return e;
}

/**
 * A `StreamFetch` on XMLHttpRequest: React Native's `fetch` doesn't stream
 * response bodies, but its XMLHttpRequest reports `responseText` incrementally
 * through `onprogress` (it does so when a progress listener is set before
 * `send`). The response resolves when the headers arrive.
 *
 * React Native's event order matters: a failed request goes to `readyState` 4
 * (DONE) with status 0 and an error message in `responseText`, firing
 * `readystatechange` before `error`/`timeout`/`abort`. So the response
 * resolves only at HEADERS_RECEIVED/LOADING, or on `load`; DONE alone never
 * resolves it.
 */
export function xhrTextStream(options: XhrTextStreamOptions = {}): StreamFetch {
  const maxBytes = options.maxBufferedBytes ?? 4 * 1024 * 1024;
  return (url, init) =>
    new Promise<StreamingResponse>((resolve, reject) => {
      if (init.signal.aborted) return reject(abortError());
      const Ctor = options.XMLHttpRequest ?? (globalThis as unknown as { XMLHttpRequest: new () => XhrLike }).XMLHttpRequest;
      const xhr = new Ctor();
      const chunks: string[] = [];
      let seen = 0;
      let bytes = 0;
      let started = false;
      let ended = false;
      let failure: Error | null = null;
      let wake: (() => void) | null = null;

      const notify = () => {
        const w = wake;
        wake = null;
        w?.();
      };
      const end = (err: Error | null) => {
        if (ended) return;
        ended = true;
        failure = err;
        init.signal.removeEventListener("abort", onAbort);
        notify();
      };
      const pull = () => {
        if (ended) return;
        const text = xhr.responseText ?? "";
        if (text.length <= seen) return;
        const chunk = text.slice(seen);
        chunks.push(chunk);
        seen = text.length;
        bytes += utf8Length(chunk);
        notify();
        if (bytes > maxBytes) {
          end(null);
          xhr.abort();
          options.onBufferLimit?.({ url, bytes, maxBufferedBytes: maxBytes });
        }
      };
      const start = () => {
        if (started) return;
        started = true;
        resolve({ status: xhr.status, headers: { get: (n) => xhr.getResponseHeader(n) }, url: xhr.responseURL || url, body: body() });
      };
      const fail = (err: Error) => {
        if (!started) {
          started = true;
          ended = true;
          init.signal.removeEventListener("abort", onAbort);
          reject(err);
        } else end(err);
      };
      function onAbort() {
        fail(abortError());
        xhr.abort();
      }
      async function* body(): AsyncGenerator<string> {
        try {
          for (;;) {
            if (chunks.length) {
              yield chunks.shift()!;
              continue;
            }
            if (ended) {
              if (failure) throw failure;
              return;
            }
            await new Promise<void>((r) => (wake = r));
          }
        } finally {
          if (!ended) {
            end(null);
            xhr.abort();
          }
        }
      }

      xhr.open(init.method, url);
      xhr.responseType = "text";
      for (const k in init.headers) xhr.setRequestHeader(k, init.headers[k]!);
      xhr.onreadystatechange = () => {
        // Not DONE: a failed request reaches DONE with status 0 before `error` fires.
        if (xhr.readyState === HEADERS_RECEIVED || xhr.readyState === LOADING) start();
      };
      xhr.onprogress = () => {
        start();
        pull();
      };
      xhr.onload = () => {
        start();
        pull();
        end(null);
      };
      xhr.onerror = () => fail(new TypeError("Network request failed"));
      xhr.ontimeout = () => fail(new TypeError("Network request timed out"));
      // An abort we didn't start (ours already ended the stream, so this is a no-op then).
      xhr.onabort = () => fail(abortError());
      init.signal.addEventListener("abort", onAbort, { once: true });
      xhr.send(init.body ?? null);
    });
}
