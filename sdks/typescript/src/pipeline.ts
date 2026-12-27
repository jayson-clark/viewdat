/**
 * Serving requests (spec/http.md): routing, the view and event pipelines, and the stream endpoint. `App` fills the
 * registry; the pipeline serves from it.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { Document, EventRequest, Json, Op } from "@viewdat/protocol";
import { PROTOCOL_VERSION } from "@viewdat/protocol";
import type { z } from "zod";
import type { Context, EventContext, ViewContext } from "./app.js";
import { acceptsGzip } from "./accept.js";
import { readBody, readJson } from "./body.js";
import type { ChannelBackend } from "./channel-backend.js";
import { MemoryBackend } from "./memory-backend.js";
import { parseClient, type ClientInfo } from "./client.js";
import { identityOf } from "./config.js";
import { CorsPolicy } from "./cors.js";
import { Encoder, type EncoderOptions, type SealContext } from "./encode.js";
import { PlatformError, ViewdatError, type Logger } from "./errors.js";
import { expandDocument, expandOne, expandOps, type ExpandEnv } from "./expand.js";
import { cacheHeaders, methodNotAllowed, respond } from "./http.js";
import { etagOf, matchesEtag } from "./etag.js";
import { acceptsNdjson, progressiveResponse, renderProgressive } from "./progressive.js";
import type { Registry } from "./registry.js";
import { match, matchChannel } from "./routes.js";
import { handlePreview, handleSections, sectionsRoute } from "./section-endpoints.js";
import { handleTheme, themesRoute } from "./themes.js";
import { routedPath } from "./seal.js";
import { parseChannels, parseLastEventId } from "./sse.js";
import { StreamHub, type Connection, type VariantKey } from "./stream.js";
import type { OpList, SectionRef, SourceOp } from "./types.js";
import { isObject, issuesText, quoted } from "./util.js";
import { ALL_DIMENSIONS, guardContext, type Dimension } from "./varies.js";
import { Forwarder } from "./remote/forward.js";
import { RemoteIds } from "./remote/ids.js";
import { REMOTE_SINK, mergedCache, newSink, sinkPersonal, sinkUsed, withSink, withSinkOps, type RemoteSink } from "./remote/sink.js";

/** What a view request produced. */
export type ViewRun =
  /** `204`: an empty view (protocol §2.1). */
  | { status: 304 | 204; etag: string; headers: Record<string, string>; parts?: undefined }
  | { status: 200; etag: string; headers: Record<string, string>; document: Document; body: Uint8Array<ArrayBuffer>; parts?: undefined }
  | { status: 200; etag: string | undefined; headers: Record<string, string>; document: Document; parts: AsyncIterable<string>; cancel: () => void };

/** An event's answer: its ops, and the response body they make. */
interface EventRun {
  body: string;
  ops: Op[];
}

/** What sections render with. */
interface SectionScope {
  ctx: Context<any, any>;
  env: ExpandEnv;
  /** What the remote sections add to the response (sections §8.1); only in apps with remotes. */
  sink: RemoteSink | undefined;
}

/** What serving one request needs, once it is authenticated. */
export interface RequestScope extends SectionScope {
  /** Resolved only where something needs it (stream admission, the `user` variant, version ETags, single-flight), and fails there if the user has none. */
  identity(): string;
  /** An encoder for the request's client. */
  encoder(opts?: Pick<EncoderOptions, "sealPath" | "sealing" | "src">): Encoder;
}

const utf8 = new TextEncoder();
const NO_HEADERS = new Headers();

/** The `ETag` of an empty view: the hash of its empty output, which no document has (http.md §3.2). */
const EMPTY_ETAG = etagOf("");

/** Serves an app's requests. Shared by `app.fetch` and the test client. */
export class Pipeline {
  /** The test client's requests: their output is validated in full, and a `user` here stands for what `auth` returns. */
  readonly testRequests = new WeakMap<Request, { user?: unknown }>();
  readonly cors: CorsPolicy | undefined;
  /** Posts published batches to the hosts of `forwardPublishes`. */
  readonly forwarder: Forwarder | undefined;
  private readonly sealing: SealContext;
  /** Runs a function in the async context the app was created in, which is no request's. */
  private readonly outsideRequests = AsyncLocalStorage.snapshot();
  private hubInstance: StreamHub<SectionScope> | undefined;
  private backendInstance: ChannelBackend | undefined;
  /** Events running right now, by `identity\0idempotencyKey`: a retry waits for the first attempt (http.md §5). Only with a `dedupe` store. */
  private readonly inflight = new Map<string, Promise<EventRun>>();

  constructor(readonly app: Registry) {
    this.cors = app.opts.cors && new CorsPolicy(app.opts.cors);
    this.forwarder =
      app.opts.forwardPublishes && new Forwarder(app.opts.forwardPublishes, (ops) => this.outsideRequests(() => this.encodeForwarded(ops)), app.logger);
    this.sealing = app.sealer ? { mode: "seal", sealer: app.sealer } : { mode: "off" };
  }

  /** A preflight is answered before routing and authentication; every other response gets the CORS headers (http.md §9). */
  async fetch(request: Request): Promise<Response> {
    return this.cors ? (this.cors.preflight(request) ?? this.cors.decorate(request, await this.handle(request))) : this.handle(request);
  }

  private async handle(request: Request): Promise<Response> {
    const method = request.method.toUpperCase();
    let event: string | undefined;
    try {
      const endpoint = request.url.includes("/_viewdat/") ? await this.endpoint(request, method) : undefined;
      if (endpoint) return endpoint;
      if (method === "GET" || method === "HEAD") return await this.answerView(request, method === "GET" && acceptsNdjson(request.headers.get("accept")));
      if (method !== "POST") throw methodNotAllowed(method, "GET, HEAD, POST");
      const body = checkEventRequest(await readJson(request, this.app.maxBodyBytes, "event requests"));
      event = body.event;
      const r = await this.runEvent(request, body, request.headers.get("viewdat-idempotency-key") ?? undefined);
      return await this.respond(request, 200, r.body, { "Cache-Control": "no-store", Vary: "Accept-Encoding" });
    } catch (e) {
      const err = this.failure(request, e, event);
      // Errors are never cached, and compressed bodies vary by Accept-Encoding.
      return this.respond(request, err.status, errorBody(err, this.app.dev), { "Cache-Control": "no-store", Vary: "Accept-Encoding", ...err.headers });
    }
  }

  /** Answers a request under `/_viewdat/`; undefined when no endpoint has its path. */
  private async endpoint(request: Request, method: string): Promise<Response | undefined> {
    const { app } = this;
    const { pathname } = new URL(request.url);
    const base = `${app.basePath}/_viewdat`;
    const sections = sectionsRoute(pathname, app.basePath);
    if (sections) return handleSections(this, request, method, sections);
    if (pathname === `${base}/preview`) return handlePreview(this, request, method);
    if (pathname === `${base}/themes` || pathname.startsWith(`${base}/themes/`)) return handleTheme(this, request, method, themesRoute(pathname, app.basePath));
    const ns = remotePublishRoute(pathname, app.basePath);
    const remote = ns !== undefined && app.remotes.get(ns);
    if (remote) {
      if (method !== "POST") throw methodNotAllowed(method, "POST");
      const batch = await remote.receiveBatch(request.headers.get("viewdat-signature"), await readBody(request, app.maxBodyBytes));
      await app.publish(batch.channel, batch.ops);
      return new Response(null, { status: 204, headers: { "Viewdat-Protocol": PROTOCOL_VERSION } });
    }
    if (app.channels.length && pathname === `${base}/stream`) {
      if (method !== "GET") throw methodNotAllowed(method, "GET");
      return this.openStream(request);
    }
    return undefined;
  }

  respond(request: Request, status: number, body: string | Uint8Array<ArrayBuffer>, headers: Record<string, string>, type?: string): Promise<Response> {
    return respond({ compress: this.app.opts.compress !== false }, request, status, body, headers, type);
  }

  /** The ViewdatError for a failure (http.md §6). A 5xx is logged with the method, path, and event. */
  private failure(request: Request, e: unknown, event?: string): ViewdatError {
    const err = e instanceof ViewdatError ? e : new ViewdatError("internal", { status: 500, message: (e as Error)?.message ?? String(e), cause: e });
    if (err.status >= 500) {
      let path = request.url;
      try {
        const u = new URL(request.url);
        path = u.pathname + u.search;
      } catch {
        /* keep the raw URL */
      }
      const what = `${request.method} ${quoted(path)}${event !== undefined ? ` event ${quoted(event)}` : ""}`;
      const said = err instanceof PlatformError ? quoted : String;
      this.app.logger.error(`${what}: ${err.status} ${said(err.code)}: ${said(err.message)}`, err.cause);
    }
    return err;
  }

  // ── A request's context ───────────────────────────────────────────────────

  /** The request path under `basePath`. */
  private relPath(url: URL): string {
    const p = url.pathname;
    const { basePath } = this.app;
    if (!basePath) return p;
    if (p === basePath) return "/";
    if (p.startsWith(basePath + "/")) return p.slice(basePath.length);
    throw new ViewdatError("not_found", { status: 404, message: `${p} is outside ${basePath}` });
  }

  /**
   * Authenticates the request and builds what serving it needs. `anonymous`: no user, no `auth` call, and no `Viewdat-*`
   * header read. `url` saves parsing the request's again.
   */
  async context(request: Request, o: { url?: URL; params?: Record<string, string>; anonymous?: boolean } = {}): Promise<RequestScope> {
    const { app } = this;
    const url = o.url ?? new URL(request.url);
    const path = this.relPath(url) + url.search;
    const client = parseClient(o.anonymous ? NO_HEADERS : request.headers, app.catalog, app.info) as ClientInfo<any>;
    const test = this.testRequests.get(request);
    let user: any;
    if (test && "user" in test) user = test.user;
    else if (app.opts.auth && !o.anonymous) user = await app.opts.auth(request);
    const scope = this.sectionScope(
      { request, url, path, query: url.searchParams, params: o.params ?? {}, user, client, mode: app.mode },
      {
        sections: app.sections,
        dev: app.dev,
        logger: app.logger,
        defer: { timeout: app.deferTimeout },
        ...(app.dev ? { guard: guardContext as ExpandEnv["guard"], src: true } : {}),
      },
    );
    let identity: string | undefined;
    return {
      ...scope,
      identity: () => (identity ??= identityOf(user, app.opts.identity)),
      encoder: (opts) =>
        new Encoder({
          catalog: app.catalog,
          version: client.catalog.version,
          mode: app.mode,
          validate: !!test || this.shouldValidate(),
          logger: app.logger,
          sealing: this.sealing,
          ...opts,
        }),
    };
  }

  /**
   * Completes `ctx` and `env` for one response. `ctx.section()` expands with the same env as the references do, and in
   * apps with remotes every section shares one sink and one set of remote ids (sections §8.1).
   */
  private sectionScope(ctx: Omit<Context<any, any>, "section">, env: Omit<ExpandEnv, "ctx" | "ids">): SectionScope {
    const full: ExpandEnv = { ...env, ctx: (sid, depth) => ({ ...bound, sectionId: sid, section: sectionMethod(full, depth) }) };
    const bound: Context<any, any> & { [REMOTE_SINK]?: RemoteSink } = { ...ctx, section: sectionMethod(full, 0) };
    const sink = this.app.remotes.size ? newSink() : undefined;
    if (sink) {
      bound[REMOTE_SINK] = sink;
      full.ids = new RemoteIds(this.app.remotes, this.app.logger);
    }
    return { ctx: bound, env: full, sink };
  }

  private shouldValidate(): boolean {
    const v = this.app.opts.validateOutput ?? this.app.dev;
    return typeof v === "boolean" ? v : Math.random() < v.sample;
  }

  /** The path seals bind (protocol §7.3.1), or null when the app doesn't seal. */
  private sealPath(path: string): string | null {
    return this.app.sealer ? routedPath(path) : null;
  }

  // ── Views (http.md §3) ────────────────────────────────────────────────────

  private async answerView(request: Request, progressive: boolean): Promise<Response> {
    const r = await this.runView(request, progressive);
    const headers: Record<string, string> = { ...r.headers };
    if (r.etag !== undefined) headers.ETag = r.etag;
    if (r.status !== 200) return new Response(null, { status: r.status, headers: { ...headers, "Viewdat-Protocol": PROTOCOL_VERSION } });
    if (!r.parts) return this.respond(request, 200, r.body, headers);
    return progressiveResponse({ compress: this.app.opts.compress !== false, logger: this.app.logger }, request, r.document, r.parts, headers, r.cancel);
  }

  async runView(request: Request, progressive = false): Promise<ViewRun> {
    const { app } = this;
    const url = new URL(request.url);
    const rel = this.relPath(url);
    const m = match(app.views, rel);
    if (!m) throw new ViewdatError("not_found", { status: 404, message: `no view at ${rel}` });
    const { def } = m.value;
    const scope = await this.context(request, { url, params: m.params });
    const { env, sink } = scope;
    // Development: reading a dimension the view didn't declare in `varies` fails (http.md §7).
    const ctx = (app.dev ? guardContext(scope.ctx, def.varies, `view "${rel}"`) : scope.ctx) as ViewContext<any, any, any>;
    const isFresh = (etag: string) => matchesEtag(request.headers.get("if-none-match"), etag);

    let versionTag: string | undefined;
    const version = await def.version?.(ctx, m.params);
    if (version !== null && version !== undefined) {
      const variant = (def.varies ?? ALL_DIMENSIONS).map((d) => variantValue(d, scope));
      versionTag = etagOf(JSON.stringify([app.opts.buildId ?? "", String(version), scope.ctx.client.protocol, scope.ctx.path, variant]));
      if (isFresh(versionTag)) {
        // The limits of remote sections aren't known without the render: a cache keeps the `Cache-Control` it has (http.md §3.1).
        const headers = app.remotes.size ? { Vary: cacheHeaders(undefined, undefined).Vary } : cacheHeaders(def.varies, def.cache);
        return { status: 304, etag: versionTag, headers };
      }
    }

    const result = await def.render(ctx, m.params);
    /** The caching headers, once the remote sections have rendered: no more shareable than what they loaded (sections §8.1). */
    const headers = () => {
      if (!sinkUsed(sink)) return cacheHeaders(def.varies, def.cache);
      return cacheHeaders(def.varies && [...new Set([...def.varies, ...sink.varies])], mergedCache(def.cache, sink));
    };
    let document: Document | undefined;
    if (result !== null) {
      if (!result) throw new ViewdatError("not_found", { status: 404, message: `no view at ${rel}` });
      const source = { ...result, path: result.path ?? scope.ctx.path };
      if (progressive) {
        const p = await renderProgressive(source, scope, this.sealPath(source.path));
        if (p.parts) return { status: 200, etag: versionTag, headers: headers(), document: p.document, parts: p.parts, cancel: p.cancel };
        document = p.document; // nothing deferred: plain JSON, with its content-hash ETag
      } else {
        document = scope.encoder().document(withSink(await expandDocument(source, env), sink));
      }
    }
    // An empty view with nothing else is a 204, with a document's ETag and caching (protocol §2.1). Decided after encoding,
    // so fields equal to their defaults don't count (http.md §3.2).
    if (!document || isBareEmpty(document, scope.ctx.path)) {
      const etag = versionTag ?? EMPTY_ETAG;
      return { status: isFresh(etag) ? 304 : 204, etag, headers: headers() };
    }
    // Encoded once: the content-hash ETag and the response share the bytes.
    const body = utf8.encode(JSON.stringify(document));
    const etag = versionTag ?? etagOf(body);
    if (isFresh(etag)) return { status: 304, etag, headers: headers() };
    return { status: 200, etag, headers: headers(), document, body };
  }

  // ── Events (http.md §4) ───────────────────────────────────────────────────

  async runEvent(request: Request, req: EventRequest, idempotencyKey?: string): Promise<EventRun> {
    const { app } = this;
    const url = new URL(request.url);
    const rel = this.relPath(url);
    // A remote's event (`ns/event`) goes to its platform, after the visitor is authenticated (sections §8.3).
    const slash = req.event.indexOf("/");
    const remote = slash > 0 ? app.remotes.get(req.event.slice(0, slash)) : undefined;
    if (remote) {
      const { ctx, encoder } = await this.context(request, { url });
      return encodeAnswer(
        () => remote.forward(ctx, req, idempotencyKey),
        (ops) => encoder().ops(ops),
      );
    }
    // The view at this path owns the event if it declares it; otherwise a global event of that name.
    const view = match(app.views, rel);
    const scoped = view?.value.events.get(req.event);
    const def = scoped ?? app.globalEvents.get(req.event);
    if (!def) throw new ViewdatError("unknown_event", { status: 400, message: `no handler for event "${req.event}" at ${rel}` });
    const { ctx: base, env, sink, identity, encoder } = await this.context(request, { url, params: scoped ? view!.params : {} });
    const sealPath = this.sealPath(rel);
    // After authentication (in `context`): a sealed handler checks the seal, and only then the args (protocol §7.3.1).
    // A `sealed` sent to any other handler is a misconfiguration (`seal: true` without `sealed`).
    if (!def.sealed && req.sealed !== undefined) {
      throw new ViewdatError("invalid_seal", { status: 400, message: `the event "${req.event}" carries a sealed, but its handler is not registered sealed` });
    }
    const sealedArgs = def.sealed ? this.openSeal(req, sealPath) : undefined;

    const args = parseWith(def.args, sealedArgs ?? req.args ?? {}, "invalid_args", "args");
    const state = parseWith(def.state, req.state ?? {}, "invalid_state", "state");
    const ctx: EventContext<any, any, any> = { ...base, event: req.event, state };
    if (req.sectionId !== undefined) ctx.sectionId = req.sectionId;
    if (idempotencyKey) ctx.idempotencyKey = idempotencyKey;

    const run = () =>
      encodeAnswer(
        async () => {
          const list = await def.handler(ctx, args);
          if (!Array.isArray(list)) throw new ViewdatError("internal", { status: 500, message: `event "${req.event}" must return an array of ops` });
          return list;
        },
        async (list) => encoder({ sealPath }).ops(withSinkOps(await expandOps(list, env), sink)),
      );

    const { dedupe } = app.opts;
    if (!dedupe || !idempotencyKey) return run();
    // Single-flight (http.md §5): a retry that arrives while the first attempt runs waits for its result.
    const key = `${identity()}\0${idempotencyKey}`;
    const running = this.inflight.get(key);
    if (running) return running;
    const first = (async () => {
      const cached = await dedupe.get(idempotencyKey, ctx as EventContext<any>);
      if (cached !== undefined) return { body: cached, ops: (JSON.parse(cached) as { ops: Op[] }).ops };
      const r = await run();
      try {
        await dedupe.set(idempotencyKey, ctx as EventContext<any>, r.body);
      } catch (e) {
        // The event ran: failing it now would invite the user to run it again.
        app.logger.error(`dedupe.set failed for event ${quoted(req.event)}`, e);
      }
      return r;
    })();
    this.inflight.set(key, first);
    const clear = () => void this.inflight.delete(key);
    first.then(clear, clear);
    return first;
  }

  /** The args inside the `sealed` of an event for a sealed handler (protocol §7.3.1). */
  private openSeal(req: EventRequest, path: string | null): Record<string, Json> {
    const args = path === null ? undefined : this.app.sealer!.open(req.sealed, req.event, path);
    if (!args)
      throw new ViewdatError("invalid_seal", { status: 400, message: `the seal of event "${req.event}" is missing or doesn't match its event and path` });
    return args;
  }

  // ── Channels (streaming §2) ───────────────────────────────────────────────

  get backend(): ChannelBackend {
    return (this.backendInstance ??= this.app.opts.stream?.backend ?? new MemoryBackend({ logger: this.app.logger }));
  }

  get hub(): StreamHub<SectionScope> {
    return (this.hubInstance ??= new StreamHub<SectionScope>(
      {
        backend: this.backend,
        logger: this.app.logger,
        dev: this.app.dev,
        sections: this.app.sections,
        render: (conn, ops, label) => this.renderForConnection(conn, ops, label),
        authorize: (conn, ch) => this.authorizeChannel(conn.context.ctx, ch),
      },
      this.app.opts.stream ?? {},
    ));
  }

  drainStreams(): void {
    this.hubInstance?.closeAll();
  }

  private async openStream(request: Request): Promise<Response> {
    const { opts } = this.app;
    const url = new URL(request.url);
    // URLSearchParams would decode %2C into a separator: read the raw parameter.
    const channels = parseChannels(rawQueryParam(url.search, "channels"));
    if (!channels) throw new ViewdatError("invalid_request", { status: 400, message: "the channels parameter isn't valid percent-encoding" });
    // Refuse on the process-wide limits before `auth` runs: no database calls under overload (the per-user cap is checked after).
    this.hub.admit("");
    // Authentication runs before the response starts: a rejected request gets the usual JSON error.
    const scope = await this.context(request, { url });
    const { body, compressed } = this.hub.open({
      user: scope.identity(),
      context: scope,
      parts: Object.fromEntries(ALL_DIMENSIONS.map((d) => [d, variantValue(d, scope)])) as Record<Dimension, string>,
      channels,
      lastEventId: parseLastEventId(request.headers.get("last-event-id")),
      gzip: (opts.stream?.compress ?? opts.compress) !== false && acceptsGzip(request.headers.get("accept-encoding")),
      signal: request.signal,
    });
    const headers = new Headers({
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-store",
      "Viewdat-Protocol": PROTOCOL_VERSION,
      "X-Accel-Buffering": "no", // proxies like nginx would otherwise hold messages back
    });
    if (compressed) headers.set("Content-Encoding", "gzip");
    return new Response(body, { status: 200, headers });
  }

  private async authorizeChannel(ctx: Context<any, any>, channel: string): Promise<boolean> {
    const m = matchChannel(this.app.channels, channel);
    return !!m && !!(await m.value(ctx, m.params));
  }

  private async renderForConnection(conn: Connection<SectionScope>, ops: SourceOp[], label: string): Promise<{ ops: Op[]; varies: Set<VariantKey> }> {
    const { logger } = this.app;
    // Every section this render expands (nested ones and ctx.section() calls included) reports its `varies`.
    const varies = new Set<VariantKey>();
    const { env, sink } = this.batchScope(conn.context, {
      logger: { warn: (m) => logger.warn(`${label}: ${m}`), error: (m, e) => logger.error(`${label}: ${m}`, e) },
      track: (v) => v.forEach((d) => varies.add(d)),
    });
    const expanded = withSinkOps(await expandOps(ops, env), sink);
    if (sink) {
      // The platform's answers say what they vary on; one it forbids storing is rendered per subscriber, guests too: the
      // platform may tell visitors apart that have no user here.
      for (const d of sink.varies) varies.add(d);
      if (sinkPersonal(sink)) varies.add("user").add("guest");
    }
    return { ops: this.batchEncoder(conn.context, env.logger).ops(expanded), varies };
  }

  /** A batch for other hosts: expanded with a context that has no user, encoded for this app's own catalog version. */
  private async encodeForwarded(ops: SourceOp[]): Promise<Op[]> {
    const scope = await this.context(new Request(`http://internal${this.app.basePath}/`), { anonymous: true });
    const { env, sink } = this.batchScope(scope, {});
    return this.batchEncoder(scope, env.logger).ops(withSinkOps(await expandOps(ops, env), sink));
  }

  /** The scope to expand one published batch with, for the client of `from`: what its remote sections add goes with this batch. */
  private batchScope(from: SectionScope, env: Pick<ExpandEnv, "track"> & { logger?: Logger }): SectionScope {
    return this.sectionScope(from.ctx, { ...from.env, ...env, published: true });
  }

  /** An encoder for a published batch: by production's rules in every mode, so output that is too new is stripped (streaming §2.2.2). */
  private batchEncoder({ ctx }: SectionScope, logger: Logger): Encoder {
    const { catalog } = this.app;
    return new Encoder({ catalog, version: ctx.client.catalog.version, mode: "production", validate: this.shouldValidate(), logger, sealing: this.sealing });
  }
}

// ── Helpers ─────────────────────────────────────────────────────────────────

/** What a request is for one variant dimension: part of a version ETag, and of a subscriber's variant. */
function variantValue(d: Dimension, { ctx, identity }: RequestScope): string {
  if (d === "user") return identity();
  if (d === "catalog") return `${ctx.client.catalog.name}@${ctx.client.catalog.version}`;
  return ctx.client[d] ?? "";
}

/** An encoded document that is exactly the empty document a `204` stands for (protocol §2.1): `root: null`, the request's path, nothing else. */
function isBareEmpty(d: Document, path: string): boolean {
  return d.root === null && d.path === path && Object.keys(d).length === 3;
}

/** The answer of an event: the ops `run` gives, encoded for the client, and so are the recovery ops of its error. */
async function encodeAnswer(run: () => Promise<OpList>, encode: (ops: OpList) => Op[] | Promise<Op[]>): Promise<EventRun> {
  let list: OpList;
  try {
    list = await run();
  } catch (e) {
    if (!(e instanceof ViewdatError) || !e.ops) throw e;
    const { code, status, message, headers, cause } = e;
    throw new ViewdatError(code, { status, message, ops: (await encode(e.ops)) as SourceOp[], ...(headers ? { headers } : {}), cause });
  }
  const ops = await encode(list);
  return { body: JSON.stringify({ ops }), ops };
}

function parseWith(schema: z.ZodType | undefined, value: Record<string, Json>, code: string, what: string): any {
  if (!schema) return value;
  const r = schema.safeParse(value);
  if (r.success) return r.data;
  throw new ViewdatError(code, { status: 400, message: `invalid ${what}: ${issuesText(r.error)}` });
}

function checkEventRequest(b: unknown): EventRequest {
  if (
    !isObject(b) ||
    typeof b.event !== "string" ||
    !b.event ||
    (b.args !== undefined && !isObject(b.args)) ||
    (b.state !== undefined && !isObject(b.state)) ||
    (b.sectionId !== undefined && typeof b.sectionId !== "string") ||
    (b.sealed !== undefined && typeof b.sealed !== "string")
  ) {
    throw new ViewdatError("invalid_request", { status: 400, message: "expected { event, args?, state?, sectionId?, sealed? }" });
  }
  return b as unknown as EventRequest;
}

function errorBody(err: ViewdatError, dev: boolean): string {
  // Messages of server failures can leak internals (exception text), so production sends them only below 500.
  const error: { code: string; message?: string } = { code: err.code };
  if (dev || err.status < 500) error.message = err.message;
  const out: { error: typeof error; ops?: Op[] } = { error };
  if (err.ops?.length) {
    try {
      out.ops = new Encoder().ops(err.ops); // canonical form (already encoded when thrown from an event handler)
    } catch {
      /* malformed recovery ops: send the error alone */
    }
  }
  return JSON.stringify(out);
}

/** `ctx.section(name, params, opts)`, expanding with `env`, inside a section at `depth` (0: outside any). */
function sectionMethod(env: ExpandEnv, depth: number): Context["section"] {
  return function (this: Context | undefined, name, p, o) {
    const ref: SectionRef = { section: name };
    if (p !== undefined) ref.params = p;
    if (o?.id !== undefined) ref.id = o.id;
    if (o?.fallback !== undefined) ref.fallback = o.fallback;
    return expandOne(ref, env, this?.sectionId, depth + 1);
  };
}

/** A query parameter's raw (still percent-encoded) value; the first one wins. */
function rawQueryParam(search: string, name: string): string | null {
  for (const pair of search.replace(/^\?/, "").split("&")) {
    const eq = pair.indexOf("=");
    const key = eq < 0 ? pair : pair.slice(0, eq);
    if (key === name) return eq < 0 ? "" : pair.slice(eq + 1);
  }
  return null;
}

/** The remote namespace of `{basePath}/_viewdat/remote/{ns}/publish` (sections §8.4), or undefined for another path. */
function remotePublishRoute(pathname: string, basePath: string): string | undefined {
  if (!pathname.startsWith(`${basePath}/_viewdat/remote/`)) return undefined;
  return /^\/_viewdat\/remote\/([^/]+)\/publish$/.exec(pathname.slice(basePath.length))?.[1];
}
