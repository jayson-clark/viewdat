/**
 * Test helpers: render views and invoke events without HTTP, with full output validation.
 *
 *     import { testClient } from "@viewdat/server/testing";
 *     const t = testClient(app);
 *     const view = await t.view("/cart", { user: { id: "u1" } });
 *     const ops = await t.event("/cart", "cart.remove", { args: { sku: "tee" }, user: { id: "u1" } });
 *
 * Errors are thrown as `ViewdatError`. Nothing here is loaded by `@viewdat/server`.
 */
import type { ChannelMessage, Document, EventRequest, Json, Node, Op, StreamHello } from "@viewdat/protocol";
import { NDJSON_MEDIA_TYPE, PROTOCOL_VERSION } from "@viewdat/protocol";
import type { Catalog } from "@viewdat/catalog";
import type { App } from "./app.js";
import { ViewdatError } from "./errors.js";
import { expandDocument } from "./expand.js";
import { CONTENT_TYPE } from "./http.js";
import { internals } from "./internal.js";
import type { SourceDocument } from "./types.js";
import { findById } from "./walk.js";

/** What a test says about the client making the request. */
export interface TestClientInfo {
  /** Catalog version, or `name@version`. */
  catalog?: number | string;
  protocol?: string;
  platform?: string;
  appVersion?: string;
  locale?: string;
  timezone?: string;
}

/** A view loaded as a progressive (NDJSON) response by `testClient(app).progressive`. */
export interface TestProgressive {
  status: 200 | 204 | 304;
  headers: Record<string, string>;
  /** `application/vnd.viewdat+ndjson`, or the plain JSON type when nothing was deferred. */
  contentType: string;
  /** The parsed lines: the document (with `deferred`) and then one batch per deferred part. A plain JSON response is one line. */
  lines: Json[];
}

/** A stream connection opened by `testClient(app).stream`. */
export interface TestStream {
  readonly hello: StreamHello;
  readonly status: number;
  /** Every byte received so far, decoded (for framing assertions). */
  readonly raw: string;
  /** The next channel message; rejects after `timeoutMs` (default 1000). */
  next(timeoutMs?: number): Promise<ChannelMessage>;
  /** The next `n` channel messages. */
  take(n: number, timeoutMs?: number): Promise<ChannelMessage[]>;
  /** Messages already received and not yet taken. */
  drain(): ChannelMessage[];
  /** Disconnects. */
  close(): void;
}

interface TestViewBase {
  etag: string;
  headers: Record<string, string>;
  /** Finds a node by id anywhere in the tree (children, slots, fallbacks); always undefined for a 204 or 304. */
  find(id: string): Node | undefined;
}

/** A rendered view: the document, or a 204 (an empty view) or 304 (no document). Check `status` to narrow. */
export type TestView = (TestViewBase & { status: 200; document: Document }) | (TestViewBase & { status: 204 | 304; document: undefined });

/** Renders views, invokes events, and opens streams on an app without HTTP; made by `testClient(app)`. */
export interface TestClient<U> {
  /** Renders a view, validating its output fully. */
  view(path: string, opts?: { user?: U; client?: TestClientInfo; headers?: Record<string, string> }): Promise<TestView>;
  /** Invokes an event at a view path and returns the encoded ops. */
  event(
    path: string,
    event: string,
    opts?: {
      args?: Record<string, Json>;
      state?: Record<string, Json>;
      sectionId?: string;
      sealed?: string;
      user?: U;
      client?: TestClientInfo;
      headers?: Record<string, string>;
      idempotencyKey?: string;
    },
  ): Promise<Op[]>;
  /** Loads a view as a client that accepts NDJSON and returns every line once the response ends (deferred parts in completion order). */
  progressive(path: string, opts?: { user?: U; client?: TestClientInfo; headers?: Record<string, string> }): Promise<TestProgressive>;
  /**
   * Opens a stream connection through the app's fetch handler (streaming §2.2).
   * `lastEventId` is the raw header or a map of channel to seq.
   */
  stream(opts?: {
    channels?: string[];
    lastEventId?: string | Record<string, number>;
    user?: U;
    client?: TestClientInfo;
    headers?: Record<string, string>;
  }): Promise<TestStream>;
  /**
   * Expands the section references in a source document without encoding it (e.g. to preview stored content). The
   * context comes from `request`, or a synthetic GET of the document's path.
   */
  expand<D extends SourceDocument>(doc: D, opts?: { request?: Request; user?: U; client?: TestClientInfo }): Promise<D>;
}

/** A test client for `app`: views, events, progressive loads, and streams through its fetch handler, with full output validation. */
export function testClient<Cat extends Catalog<any, any, any>, U>(app: App<Cat, U>): TestClient<U> {
  const i = internals.get(app);
  if (!i) throw new TypeError("testClient: not an app made by createApp");
  const userOf = (opts: { user?: U }) => ("user" in opts ? { value: opts.user as U } : undefined);

  const request = (method: string, path: string, client: TestClientInfo = {}, extra: Record<string, string> = {}, signal?: AbortSignal): Request => {
    const h = new Headers({ Accept: CONTENT_TYPE });
    // The test client speaks this server's version unless a test says otherwise.
    h.set("Viewdat-Protocol", client.protocol ?? PROTOCOL_VERSION);
    if (client.catalog !== undefined) h.set("Viewdat-Catalog", typeof client.catalog === "number" ? `${app.catalog.name}@${client.catalog}` : client.catalog);
    if (client.platform) h.set("Viewdat-Platform", client.platform);
    if (client.appVersion) h.set("Viewdat-App-Version", client.appVersion);
    if (client.locale) h.set("Viewdat-Locale", client.locale);
    if (client.timezone) h.set("Viewdat-Timezone", client.timezone);
    for (const [k, v] of Object.entries(extra)) h.set(k, v);
    return new Request(`http://viewdat.test${app.basePath}${path}`, signal ? { method, headers: h, signal } : { method, headers: h });
  };

  return {
    async view(path, opts = {}) {
      const r = await i.runView(request("GET", path, opts.client, opts.headers), { user: userOf(opts), validate: true });
      if (r.status !== 200) return { status: r.status, etag: r.etag, headers: r.headers, document: undefined, find: () => undefined };
      const document = r.document;
      return { status: 200, etag: r.etag ?? "", headers: r.headers, document, find: (id) => findById<Node>(document.root, id) };
    },

    async event(path, event, opts = {}) {
      const req: EventRequest = { event };
      if (opts.args) req.args = opts.args;
      if (opts.state) req.state = opts.state;
      if (opts.sectionId !== undefined) req.sectionId = opts.sectionId;
      if (opts.sealed !== undefined) req.sealed = opts.sealed;
      const r = await i.runEvent(request("POST", path, opts.client, opts.headers), req, {
        user: userOf(opts),
        idempotencyKey: opts.idempotencyKey,
        validate: true,
      });
      return r.ops;
    },

    async progressive(path, opts = {}) {
      const req = request("GET", path, opts.client, { Accept: `${NDJSON_MEDIA_TYPE}, ${CONTENT_TYPE};q=0.9`, ...opts.headers });
      const r = await i.runView(req, { user: userOf(opts), validate: true, progressive: true });
      const headers: Record<string, string> = { ...r.headers };
      if (r.etag !== undefined) headers.ETag = r.etag;
      if (r.status !== 200) return { status: r.status, headers, contentType: CONTENT_TYPE, lines: [] };
      if (!r.parts) return { status: 200, headers, contentType: CONTENT_TYPE, lines: [r.document as unknown as Json] };
      const lines: Json[] = [r.document as unknown as Json];
      for await (const line of r.parts) lines.push(JSON.parse(line) as Json);
      return { status: 200, headers, contentType: NDJSON_MEDIA_TYPE, lines };
    },

    async stream(opts = {}) {
      const ac = new AbortController();
      const q = opts.channels?.length ? `?channels=${opts.channels.map(encodeURIComponent).join(",")}` : "";
      const extra: Record<string, string> = { Accept: "text/event-stream", ...opts.headers };
      if (opts.lastEventId !== undefined) {
        extra["Last-Event-ID"] =
          typeof opts.lastEventId === "string"
            ? opts.lastEventId
            : Object.entries(opts.lastEventId)
                .map(([c, n]) => `${encodeURIComponent(c)}:${n}`)
                .join(",");
      }
      const req = request("GET", `/_viewdat/stream${q}`, opts.client, extra, ac.signal);
      const user = userOf(opts);
      if (user) i.testUsers.set(req, user);
      const res = await app.fetch(req);
      if (res.status !== 200 || !res.body) {
        const e = ((await res.json().catch(() => ({}))) as { error?: { code?: string; message?: string } }).error;
        throw new ViewdatError(e?.code ?? "internal", { status: res.status, ...(e?.message ? { message: e.message } : {}) });
      }
      return testStream(res, ac);
    },

    async expand(doc, opts = {}) {
      const req = opts.request ?? request("GET", doc.path ?? "/", opts.client);
      const url = new URL(req.url);
      const { env } = await i.context(req, url, i.relPath(url), {}, userOf(opts));
      return expandDocument(doc, env);
    },
  };
}

/** Reads an SSE response. */
async function testStream(res: Response, ac: AbortController): Promise<TestStream> {
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let raw = "";
  let buf = "";
  const messages: Json[] = [];
  // Every pending `next()` is woken on new data (concurrent calls each get their own wakeup).
  const waiters = new Set<() => void>();
  const wake = () => {
    for (const w of [...waiters]) w();
  };
  let ended = false;
  void (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const text = decoder.decode(value, { stream: true });
        raw += text;
        buf += text;
        let at: number;
        while ((at = buf.indexOf("\n\n")) >= 0) {
          const block = buf.slice(0, at);
          buf = buf.slice(at + 2);
          for (const line of block.split("\n")) if (line.startsWith("data: ")) messages.push(JSON.parse(line.slice(6)) as Json);
        }
        wake();
      }
    } catch {
      /* cancelled */
    }
    ended = true;
    wake();
  })();
  const next = async (timeoutMs = 1000): Promise<Json> => {
    const until = Date.now() + timeoutMs;
    while (!messages.length) {
      if (ended) throw new Error("the stream ended");
      const left = until - Date.now();
      if (left <= 0) throw new Error(`no stream message within ${timeoutMs} ms`);
      await new Promise<void>((r) => {
        const w = () => {
          clearTimeout(t);
          waiters.delete(w);
          r();
        };
        const t = setTimeout(w, left);
        waiters.add(w);
      });
    }
    return messages.shift()!;
  };
  const hello = (await next()) as unknown as StreamHello;
  return {
    hello,
    status: res.status,
    get raw() {
      return raw;
    },
    next: (t) => next(t) as unknown as Promise<ChannelMessage>,
    take: async (n, t) => {
      const out: ChannelMessage[] = [];
      for (let k = 0; k < n; k++) out.push((await next(t)) as unknown as ChannelMessage);
      return out;
    },
    drain: () => messages.splice(0) as unknown as ChannelMessage[],
    close: () => {
      ac.abort();
      void reader.cancel().catch(() => {});
    },
  };
}
