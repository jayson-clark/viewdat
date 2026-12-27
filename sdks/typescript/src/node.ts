import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { MEDIA_TYPE, NDJSON_MEDIA_TYPE, PROTOCOL_VERSION } from "@viewdat/protocol";
import type { Logger } from "./errors.js";
import { internals } from "./internal.js";
import { quoted, timerMs } from "./util.js";

/** Options for `toNodeListener`, the `node:http` adapter. */
export interface NodeListenerOptions {
  /** Largest request body read, in bytes; larger requests get 413. Default: the app's `maxBodyBytes` when given an app, else 1 MiB. */
  maxBodyBytes?: number;
  /** Logs failures of the handler itself (the app reports its own errors). Default: the app's logger when given an app, else `console.error`. */
  onError?: (error: unknown) => void;
  /**
   * The public URL requests are served under (`"https://shop.example"`: scheme, host, and optional port).
   * When set, the request URL is this plus the request target, and the
   * `Host` header is ignored. Recommended in production.
   */
  publicUrl?: string;
  /**
   * Trust `X-Forwarded-Proto` and `X-Forwarded-Host` from a reverse proxy in
   * front of this server (only when it overwrites them). Ignored with `publicUrl`. Default false.
   */
  trustProxy?: boolean;
}

/** Whether `host` parses as a bare host and optional port (no userinfo, path, query, or fragment; port at most 65535). Underscores and IDN names pass. */
function validHost(host: string, proto: string): boolean {
  try {
    const u = new URL(`${proto}://${host}`);
    return !u.username && !u.password && u.pathname === "/" && !u.search && !u.hash && !/[/?#@\\\s]/.test(host);
  } catch {
    return false;
  }
}

/**
 * The request URL from the request target alone, under `publicUrl` (or the
 * validated Host). Null for a malformed request: a target that isn't
 * origin-form (`/path?query`) or absolute-form, or a missing/invalid Host.
 */
function requestUrl(req: IncomingMessage, publicUrl: string | undefined, trustProxy: boolean): string | null {
  let target = req.url ?? "";
  if (!target.startsWith("/")) {
    // absolute-form (RFC 9112 §3.2.2): keep its path and query only.
    let abs: URL;
    try {
      abs = new URL(target);
    } catch {
      return null;
    }
    if (abs.protocol !== "http:" && abs.protocol !== "https:") return null;
    target = abs.pathname + abs.search;
  }
  if (/[\s#]/.test(target)) return null;
  if (publicUrl) return publicUrl + target;
  const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v)?.split(",")[0]?.trim();
  let host = req.headers.host;
  let proto = (req.socket as { encrypted?: boolean }).encrypted ? "https" : "http";
  if (trustProxy) {
    const fh = first(req.headers["x-forwarded-host"]);
    const fp = first(req.headers["x-forwarded-proto"])?.toLowerCase();
    if (fh) host = fh;
    if (fp === "http" || fp === "https") proto = fp;
  }
  if (!host || !validHost(host, proto)) return null;
  return `${proto}://${host}${target}`;
}

type Listener = (req: IncomingMessage, res: ServerResponse) => Promise<void>;

/**
 * Serves an app (or a Fetch API handler such as `app.fetch`) from `node:http`, or from Express
 * and Connect as middleware when nothing upstream has consumed the body:
 *
 * ```ts
 * createServer(toNodeListener(app)).listen(8787);
 * ```
 *
 * Given the app, the body cap defaults to its `maxBodyBytes`. A bare fetch
 * function (`toNodeListener(app.fetch, { maxBodyBytes })`) uses the option, else 1 MiB.
 *
 * Bodies are buffered in full rather than bridged through web streams
 * (`Readable.toWeb` / `Readable.fromWeb`): Viewdat requests and responses are small
 * and complete, and the stream bridge cost ~10–15% of a typical request's CPU.
 * Streamed responses (`text/event-stream` for channels, NDJSON for progressive
 * documents) are the exception: their chunks are written as they arrive, waiting
 * for `drain` when the socket's buffer is full. When the client disconnects, the
 * request's `signal` aborts and the body is cancelled, so the app releases the
 * connection. Headers already set on `res` (by CORS middleware, say) are kept; a
 * `Vary` from the response is appended to an existing one.
 */
export function toNodeListener(
  handler: ((request: Request) => Promise<Response>) | { fetch: (request: Request) => Promise<Response>; maxBodyBytes?: number; logger?: Logger },
  opts: NodeListenerOptions = {},
): Listener {
  const max = opts.maxBodyBytes ?? (typeof handler === "function" ? undefined : handler.maxBodyBytes) ?? 1024 * 1024;
  const fetchFn = typeof handler === "function" ? handler : handler.fetch;
  const logger = typeof handler === "function" ? undefined : handler.logger;
  // The app's own CORS headers on this adapter's refusals (http.md §9).
  const cors = typeof handler === "function" ? undefined : internals.get(handler)?.cors;
  const publicUrl = opts.publicUrl?.replace(/\/+$/, "");
  if (publicUrl !== undefined) {
    const u = new URL(publicUrl); // throws on a malformed URL, at startup
    if ((u.protocol !== "http:" && u.protocol !== "https:") || u.pathname !== "/" || u.search || u.hash) {
      throw new TypeError(`toNodeListener: publicUrl must be like "https://host[:port]", got "${opts.publicUrl}"`);
    }
  }
  const trustProxy = opts.trustProxy ?? false;
  return async (req, res) => {
    const onError =
      opts.onError ??
      ((e: unknown) => {
        const what = `node-http: ${req.method ?? "?"} ${quoted(req.url ?? "")} failed`;
        if (logger) logger.error(what, e);
        else console.error(`[viewdat] ${what}`, e);
      });
    // Aborts the request's signal when the client goes away, so streams are cleaned up. Not after a response that was
    // sent whole: nothing is left to stop, and an abort costs about a quarter of a small request.
    const ac = new AbortController();
    res.once("close", () => {
      if (!res.writableFinished) ac.abort();
    });
    const headers = new Headers();
    // The adapter's own refusals carry the app's CORS headers too: `decorate` only reads the request's `Origin`.
    const refuse = (response: Response) => {
      const origin = headers.get("origin");
      if (cors && origin !== null) {
        try {
          response = cors.decorate(new Request("http://localhost/", { headers: { origin } }), response);
        } catch {
          // a refusal goes out undecorated rather than not at all
        }
      }
      send(res, response);
    };
    try {
      for (const [k, v] of Object.entries(req.headers)) {
        if (typeof v === "string") headers.set(k, v);
        else if (v) for (const x of v) headers.append(k, x);
      }
      const method = req.method ?? "GET";
      const url = requestUrl(req, publicUrl, trustProxy);
      if (url === null) return refuse(badRequest());
      let body: Uint8Array<ArrayBuffer> | undefined;
      if (method !== "GET" && method !== "HEAD") {
        const read = await readBody(req, max);
        if (!read) return refuse(tooLarge(max));
        body = read;
      }
      let request: Request;
      try {
        request = new Request(url, { method, headers, body, signal: ac.signal });
      } catch {
        return refuse(badRequest()); // something the URL parser accepted but Request refuses
      }
      const response = await fetchFn(request);
      setHead(res, response);
      if (response.body && isStreamed(response.headers.get("content-type")))
        return await pipe(response.body, res, !response.headers.get("content-type")!.startsWith(NDJSON_MEDIA_TYPE));
      // One write for headers and body: the app's responses are complete in memory.
      res.end(response.body ? new Uint8Array(await response.arrayBuffer()) : undefined);
      if (res.writableLength) stallLimit(res).start();
    } catch (e) {
      onError(e);
      if (res.writableEnded || res.destroyed) return;
      if (res.headersSent) {
        res.destroy(); // a body failed midway: the client must see it as incomplete
        return;
      }
      refuse(refusal(500, { code: "internal" }));
    }
  };
}

/** How long a client has to take the end of an event stream, or may read nothing of a document that waits for it. */
const CLOSE_GRACE_MS = 10_000;

/**
 * Cuts off a client that reads nothing while a document waits for it. A slow one is fine: the socket's timeout sees it
 * read. `stop` while there is nothing for it to read.
 */
function stallLimit(res: ServerResponse): { start(): void; stop(): void } {
  const before = res.socket?.timeout ?? 0;
  const stop = () => void res.setTimeout(before);
  res.on("timeout", () => res.destroy());
  res.prependOnceListener("finish", stop); // first: Node then sets the timeout of an idle keep-alive connection
  return { start: () => void res.setTimeout(CLOSE_GRACE_MS), stop };
}

const isStreamed = (ct: string | null) => !!ct && (ct.startsWith("text/event-stream") || ct.startsWith(NDJSON_MEDIA_TYPE));

/** Writes a streamed body chunk by chunk, honoring backpressure; cancels it if the client disconnects. */
async function pipe(body: ReadableStream<Uint8Array>, res: ServerResponse, events: boolean): Promise<void> {
  res.flushHeaders();
  res.socket?.setNoDelay(true);
  const reader = body.getReader();
  const gone = () => res.destroyed || res.writableEnded;
  const cancel = () => void reader.cancel().catch(() => {});
  res.once("close", cancel);
  // The app fails the body to drop a slow client's unread bytes. Free the socket at once,
  // even while waiting for a `drain` that a client that stopped reading never sends.
  let failed = false;
  const onFail = () => {
    failed = true;
    res.destroy();
  };
  // An event stream's client that stops reading is dropped by the app, for its backlog; a document has no such limit.
  const stall = events ? undefined : stallLimit(res);
  // A stream that ended with its last chunks still in the socket: a client that doesn't read them can't hold it for long.
  const ended = () => {
    if (stall) return;
    const t = setTimeout(() => res.destroy(), CLOSE_GRACE_MS);
    t.unref();
    res.once("close", () => clearTimeout(t));
  };
  reader.closed.then(ended, onFail);
  try {
    for (;;) {
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        chunk = await reader.read();
      } catch {
        onFail();
        return;
      }
      const { done, value } = chunk;
      if (done || gone()) break;
      if (!res.write(value) && !gone()) {
        stall?.start();
        await new Promise<void>((resolve) => {
          const go = () => {
            res.off("drain", go);
            res.off("close", go);
            resolve();
          };
          res.on("drain", go);
          res.on("close", go);
        });
        stall?.stop();
      }
    }
  } finally {
    res.off("close", cancel);
    if (failed) res.destroy();
    else if (gone()) cancel();
    else {
      res.end();
      if (res.writableLength) stall?.start();
    }
  }
}

/** The whole body, or null once it passes `max` bytes. */
async function readBody(req: IncomingMessage, max: number): Promise<Uint8Array<ArrayBuffer> | null> {
  const declared = Number(req.headers["content-length"]);
  if (declared > max) return null;
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of req as AsyncIterable<Uint8Array>) {
    total += chunk.length;
    if (total > max) return null;
    chunks.push(chunk);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

/** An adapter-made error response, with the headers every Viewdat error carries. */
function refusal(status: number, error: { code: string; message?: string }, close = false): Response {
  const headers: Record<string, string> = { "Content-Type": MEDIA_TYPE, "Viewdat-Protocol": PROTOCOL_VERSION, "Cache-Control": "no-store" };
  if (close) headers.Connection = "close"; // the rest of the request is never read
  return new Response(JSON.stringify({ error }), { status, headers });
}

const badRequest = () => refusal(400, { code: "invalid_request", message: "malformed request target or Host header" }, true);
const tooLarge = (max: number) => refusal(413, { code: "payload_too_large", message: `event request bodies are limited to ${max} bytes` }, true);

/** Copies a response's status and headers onto `res`: a `Vary` is appended to one already set, cookies stay separate. */
function setHead(res: ServerResponse, response: Response) {
  response.headers.forEach((v, k) => {
    if (k === "set-cookie") return; // forEach joins cookies with ", ", which breaks them
    const prev = k === "vary" ? res.getHeader("vary") : undefined;
    res.setHeader(k, prev ? `${prev}, ${v}` : v);
  });
  const cookies = response.headers.getSetCookie();
  if (cookies.length) res.setHeader("Set-Cookie", cookies);
  res.statusCode = response.status;
}

/** Writes a small complete response. */
function send(res: ServerResponse, response: Response) {
  setHead(res, response);
  void response.arrayBuffer().then((b) => res.end(new Uint8Array(b)));
}

// ── serve ───────────────────────────────────────────────────────────────────

/** Options for `app.serve()`. */
export interface ServeOptions {
  /** Default: `PORT` from the environment, else 8787. 0 picks a free port. */
  port?: number;
  /**
   * Default: `HOST` from the environment, else 127.0.0.1. Not "localhost": on macOS that binds ::1 only, which an
   * Android emulator (10.0.2.2, the host's 127.0.0.1) can't reach. Use `0.0.0.0` for a phone on the LAN.
   */
  host?: string;
  /** How long a graceful shutdown may take, in ms: open requests are then cut off, and the channel backend is no longer waited for. Default 10,000. */
  shutdownTimeout?: number;
  /** Options of the Node adapter (`publicUrl`, `trustProxy`, ...). */
  listener?: NodeListenerOptions;
}

/** A running `app.serve()` server: the bound host and port (the real one when `port` was 0) and its shutdown. */
export interface ServeHandle {
  readonly server: Server;
  readonly host: string;
  readonly port: number;
  /** Closes the stream connections, then the server (idempotent). Also what SIGINT and SIGTERM do. */
  close(): Promise<void>;
}

/** What `serve` needs from an app. */
interface Servable {
  fetch: (request: Request) => Promise<Response>;
  maxBodyBytes: number;
  logger: Logger;
  drainStreams(): void;
  backend: { close?: () => void | Promise<void> };
}

/** `app.serve()`: see `App.serve`. */
export async function serve(app: Servable, opts: ServeOptions = {}): Promise<ServeHandle> {
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env ?? {};
  const host = opts.host ?? (env.HOST || "127.0.0.1");
  const port = opts.port ?? (env.PORT ? Number(env.PORT) : 8787);
  const server = createServer(toNodeListener(app, opts.listener));
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const bound = (server.address() as AddressInfo).port;
  app.logger.info?.(`listening on http://${host}:${bound}`);

  let closing: Promise<void> | undefined;
  const close = () =>
    (closing ??= (async () => {
      app.drainStreams(); // new streams now get 503 shutting_down; their clients reconnect elsewhere and replay
      const stopped = new Promise<void>((resolve) => server.close(() => resolve()));
      server.closeIdleConnections();
      // At the deadline, requests still running are cut off, and a backend still closing isn't waited for.
      let timer: ReturnType<typeof setTimeout>;
      const deadline = new Promise<void>((resolve) => {
        timer = setTimeout(
          () => {
            server.closeAllConnections();
            resolve();
          },
          timerMs(opts.shutdownTimeout ?? 10_000),
        );
      });
      await stopped;
      await Promise.race([app.backend.close?.(), deadline]).finally(() => clearTimeout(timer));
    })());
  const onSignal = (signal: string) => {
    app.logger.info?.(`${signal}: closing streams, then the server`);
    void close().catch((e) => app.logger.error("shutdown failed", e));
  };
  // `once`: a second signal falls through to the default action and ends the process at once.
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  server.once("close", () => {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  });
  return { server, host, port: bound, close };
}
