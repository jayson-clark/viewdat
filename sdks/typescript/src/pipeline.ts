/**
 * Serving requests (spec/http.md): routing, the view and event pipelines, and the stream endpoint. `App` fills the
 * registry; the pipeline serves from it.
 */
import type { Document, EventRequest, Json, Op } from "@viewdat/protocol";
import { PROTOCOL_VERSION } from "@viewdat/protocol";
import type { Catalog, CatalogInfo } from "@viewdat/catalog";
import type { z } from "zod";
import type { AppOptions, ChannelAuthorize, Context, EventContext, EventHandler, ViewContext, ViewDef } from "./app.js";
import { acceptsGzip } from "./accept.js";
import { readBody } from "./body.js";
import { MemoryBackend, type ChannelBackend } from "./memory-backend.js";
import { parseClient, type ClientInfo } from "./client.js";
import { identityOf } from "./config.js";
import { CorsPolicy } from "./cors.js";
import { Encoder, type Mode, type SealContext } from "./encode.js";
import { ViewdatError, type Logger } from "./errors.js";
import { expandDocument, expandOne, expandOps, type ExpandEnv, type SectionDef } from "./expand.js";
import { cacheHeaders, respond } from "./http.js";
import { etagOf, matchesEtag } from "./etag.js";
import { acceptsNdjson, progressiveResponse, renderProgressive, type ProgressiveHost } from "./progressive.js";
import { match, type Route } from "./routes.js";
import { handlePreview, handleSections, sectionsRoute, type SectionEndpointHost } from "./section-endpoints.js";
import { handleTheme, themesRoute, type ThemeHost, type ThemeResolver } from "./themes.js";
import { type Sealer, routedPath } from "./seal.js";
import { StreamHub, parseChannels, parseLastEventId, type Connection, type VariantKey } from "./stream.js";
import type { OpList, SectionRef, SourceDocument, SourceOp } from "./types.js";
import { ALL_DIMENSIONS, guardContext, type Dimension } from "./varies.js";
import type { ForwardTarget } from "./remote/forward.js";
import { RemoteIds } from "./remote/ids.js";
import type { Remote } from "./remote/remote.js";
import { signBatch } from "./remote/signature.js";
import { REMOTE_SINK, mergedCache, newSink, sinkPersonal, sinkUsed, withSink, withSinkOps, type RemoteSink } from "./remote/sink.js";

/** What a view request produced. */
export type ViewRun =
  | { status: 304; etag: string; headers: Record<string, string>; parts?: undefined }
  /** An empty view (protocol §2.1). */
  | { status: 204; etag: string; headers: Record<string, string>; parts?: undefined }
  | { status: 200; etag: string; headers: Record<string, string>; document: Document; body: Uint8Array<ArrayBuffer>; parts?: undefined }
  | { status: 200; etag: string | undefined; headers: Record<string, string>; document: Document; parts: AsyncIterable<string>; cancel: () => void };

export interface EventDef {
  args?: z.ZodType;
  state?: z.ZodType;
  sealed?: boolean;
  handler: EventHandler<any, any, any, any>;
}

/** A registered view: its definition and its events by name. */
export interface ViewEntry {
  def: ViewDef<any, any, any>;
  events: Map<string, EventDef>;
}

const utf8 = new TextEncoder();
const NO_HEADERS = new Headers();
/** How long a forwarded publish waits for the host to answer, as in the Python and Rust SDKs. */
const FORWARD_TIMEOUT_MS = 10_000;
/** An encoded document that is exactly the empty document a `204` stands for (protocol §2.1): `root: null`, the request's path, nothing else. */
function isBareEmpty(d: Document, path: string): boolean {
  return d.root === null && d.path === path && Object.keys(d).length === 3;
}

/** The `ETag` of an empty view: the hash of its empty output, which no document has (http.md §3.2). */
const EMPTY_ETAG = etagOf("");

/** An app's configuration and what is registered on it. */
export interface Registry {
  readonly opts: AppOptions<any, any>;
  readonly catalog: Catalog<any, any, any>;
  readonly info: CatalogInfo;
  readonly mode: Mode;
  readonly dev: boolean;
  readonly basePath: string;
  readonly maxBodyBytes: number;
  readonly logger: Logger;
  readonly deferTimeout: number;
  readonly sealer: Sealer | undefined;
  readonly views: Route<ViewEntry>[];
  readonly globalEvents: Map<string, EventDef>;
  readonly sections: Map<string, SectionDef>;
  readonly channelRoutes: { pattern: string; re: RegExp; keys: string[]; authorize: ChannelAuthorize<any, any, any> }[];
  themes: ThemeResolver<any> | undefined;
  /** Platforms whose views this app shows as remote sections (sections §8), by namespace. */
  readonly remotes: Map<string, Remote>;
  /** Publishes a source batch (`app.publish`), for batches a platform forwards (sections §8.4). */
  publish: (channel: string, ops: SourceOp[]) => Promise<number>;
}

/** Serves an app's requests. Shared by `app.fetch` and the test client. */
export class Pipeline {
  /** Users the test client injects for requests it sends through `fetch` (no `auth` call). */
  readonly testUsers = new WeakMap<Request, { value: unknown }>();
  readonly cors: CorsPolicy | undefined;
  private readonly sealing: SealContext;
  private hubInstance: StreamHub<ConnContext> | undefined;
  private backendInstance: ChannelBackend | undefined;
  /** The last forward of each host and channel, while it runs: the next one waits for it. */
  private readonly forwards = new Map<string, Promise<void>>();
  /** Events running right now, by `identity\0idempotencyKey`: a retry waits for the first attempt (http.md §5). Only with a `dedupe` store. */
  private readonly inflight = new Map<string, Promise<{ body: string; ops: Op[] }>>();
  private readonly progressiveHost: ProgressiveHost;
  private readonly sectionHost: SectionEndpointHost;
  private readonly themeHost: ThemeHost<Context<any, any>>;

  constructor(private readonly app: Registry) {
    this.cors = app.opts.cors && new CorsPolicy(app.opts.cors);
    this.sealing = app.sealer ? { mode: "seal", sealer: app.sealer } : { mode: "off" };
    this.progressiveHost = {
      logger: this.app.logger,
      deferTimeout: this.app.deferTimeout,
      sealPath: (path) => (this.app.sealer ? routedPath(path) : null),
      encoder: (client, validate, sealPath) => this.encoder(client, validate, sealPath),
    };
    this.sectionHost = {
      sections: this.app.sections,
      catalog: this.app.catalog,
      mode: this.app.mode,
      logger: this.app.logger,
      maxBodyBytes: this.app.maxBodyBytes,
      authorize: this.app.opts.authorizePreview,
      validate: () => this.shouldValidate(),
      previewEncoder: (client) => this.encoder(client, undefined, null, true),
      context: async (request, url) => this.context(request, url, this.relPath(url), {}, undefined),
      respond: (request, status, body, headers, type) => this.respond(request, status, body, headers, false, type),
    };
    this.themeHost = {
      resolver: () => this.app.themes,
      info: this.app.info,
      mode: this.app.mode,
      context: async (request, url) => (await this.context(request, url, this.relPath(url), {}, undefined, true)).ctx as Context<any, any>,
      respond: (request, status, body, headers, head, type) => this.respond(request, status, body, headers, head, type),
    };
  }

  fetch(request: Request): Promise<Response> {
    return this.cors ? this.withCors(this.cors, request) : this.handle(request);
  }

  get backend(): ChannelBackend {
    return (this.backendInstance ??= this.app.opts.stream?.backend ?? new MemoryBackend({ logger: this.app.logger }));
  }

  drainStreams(): void {
    this.hubInstance?.closeAll();
  }

  get hub(): StreamHub<ConnContext> {
    return (this.hubInstance ??= new StreamHub<ConnContext>(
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

  private async authorizeChannel(ctx: Context<any, any>, channel: string): Promise<boolean> {
    for (const r of this.app.channelRoutes) {
      const m = r.re.exec(channel);
      if (!m) continue;
      const params: Record<string, string> = {};
      r.keys.forEach((k, i) => (params[k] = m[i + 1]!));
      return !!(await r.authorize(ctx, params as never));
    }
    return false;
  }

  private async renderForConnection(conn: Connection<ConnContext>, ops: SourceOp[], label: string): Promise<{ ops: Op[]; varies: Set<VariantKey> }> {
    const { env, client, ctx } = conn.context;
    const logger: Logger = { warn: (m) => this.app.logger.warn(`${label}: ${m}`), error: (m, e) => this.app.logger.error(`${label}: ${m}`, e) };
    // Every section this render expands (nested ones and ctx.section() calls included) reports its `varies`.
    const varies = new Set<VariantKey>();
    // A fresh sink per render: what this render's remote sections add goes to its own subscribers.
    const sink = this.app.remotes.size ? newSink() : undefined;
    // Production rules for every subscriber: failures are removed, too-new output stripped (streaming §2.2.2).
    const renv: ExpandEnv = {
      ...env,
      ...this.claims(sink),
      lenient: true,
      noSeal: true,
      logger,
      track: (v) => v.forEach((d) => varies.add(d)),
      ctx: (sid, depth) => ({ ...base, sectionId: sid, section: sectionMethod(() => renv, depth) }),
    };
    const base = { ...ctx, section: sectionMethod(() => renv), ...(sink && { [REMOTE_SINK]: sink }) } as Context<any, any>;
    const expanded = withSinkOps(await expandOps(ops, renv), sink);
    if (sink) {
      // The platform's answers say what they vary on; one it forbids storing is rendered per subscriber, guests too: the
      // platform may tell visitors apart that have no user here.
      for (const d of sink.varies) varies.add(d);
      if (sinkPersonal(sink)) varies.add("user").add("guest");
    }
    return {
      ops: new Encoder({
        catalog: this.app.catalog,
        version: client.catalog.version,
        mode: "production",
        validate: this.shouldValidate(),
        logger,
        sealing: this.sealing,
      }).ops(expanded),
      varies,
    };
  }

  /**
   * Posts a published batch, signed, to each host that shows this app's views as remote sections (sections §8.4):
   * expanded once with a context that has no user, encoded for this app's own catalog version. A host gets a channel's
   * batches one at a time, in the order they were published; the time a batch waits counts toward its timeout. It never
   * fails: the publish itself has already happened, so a failure (here or at a host) is logged.
   */
  async forwardBatch(channel: string, ops: SourceOp[], targets: readonly ForwardTarget[]): Promise<void> {
    const deadline = Date.now() + FORWARD_TIMEOUT_MS;
    const encoded = this.encodeForward(ops).catch((e) => this.app.logger.error(`forwarding a batch of "${channel}" failed`, e));
    await Promise.all(
      targets.map((t) => {
        const key = `${t.url} ${channel}`;
        const post = (this.forwards.get(key) ?? Promise.resolve()).then(async () => {
          const list = await encoded;
          if (list) await this.postBatch(channel, list, t, deadline);
        });
        this.forwards.set(key, post);
        return post.finally(() => this.forwards.get(key) === post && this.forwards.delete(key));
      }),
    );
  }

  private async encodeForward(ops: SourceOp[]): Promise<Op[]> {
    const url = new URL(`http://internal${this.app.basePath}/`);
    const { ctx, env, client } = await this.context(new Request(url), url, "/", {}, undefined, true);
    const renv: ExpandEnv = {
      ...env,
      lenient: true,
      noSeal: true,
      ctx: (sid, depth) => ({ ...ctx, sectionId: sid, section: sectionMethod(() => renv, depth) }),
    };
    return new Encoder({
      catalog: this.app.catalog,
      version: client.catalog.version,
      mode: "production",
      logger: this.app.logger,
      sealing: this.sealing,
    }).ops(await expandOps(ops, renv));
  }

  /** Posts an encoded batch to one host by `deadline`. */
  private async postBatch(channel: string, ops: Op[], t: ForwardTarget, deadline: number): Promise<void> {
    try {
      const left = deadline - Date.now();
      if (left <= 0) throw new Error("it waited too long behind the channel's earlier batches");
      const body = JSON.stringify({ channel, ops, path: t.path?.(channel) ?? "/" });
      const res = await (t.fetch ?? fetch)(t.url, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Viewdat-Signature": await signBatch(body, t.key) },
        body,
        redirect: "manual",
        signal: AbortSignal.timeout(left),
      });
      await res.body?.cancel();
      if (!res.ok) this.app.logger.error(`forwarding a batch of "${channel}" to ${t.url}: ${res.status}`);
    } catch (e) {
      this.app.logger.error(`forwarding a batch of "${channel}" to ${t.url} failed`, e);
    }
  }

  /** A preflight is answered before routing and authentication; every other response gets the CORS headers (http.md §9). */
  private async withCors(cors: CorsPolicy, request: Request): Promise<Response> {
    return cors.preflight(request) ?? cors.decorate(request, await this.handle(request));
  }

  private readonly handle = async (request: Request): Promise<Response> => {
    const method = request.method.toUpperCase();
    const where: { event?: string } = {};
    try {
      if (request.url.includes("/_viewdat/")) {
        const pathname = new URL(request.url).pathname;
        const sections = sectionsRoute(pathname, this.app.basePath);
        if (sections) return await handleSections(this.sectionHost, request, method, sections);
        if (pathname === `${this.app.basePath}/_viewdat/preview`) return await handlePreview(this.sectionHost, request, method);
        if (pathname === `${this.app.basePath}/_viewdat/themes` || pathname.startsWith(`${this.app.basePath}/_viewdat/themes/`)) {
          return await handleTheme(this.themeHost, request, method, themesRoute(pathname, this.app.basePath));
        }
        const publishTo = this.app.remotes.size ? remotePublishRoute(pathname, this.app.basePath) : undefined;
        const remote = publishTo === undefined ? undefined : this.app.remotes.get(publishTo);
        if (remote) {
          if (method !== "POST") throw new ViewdatError("method_not_allowed", { status: 405, headers: { Allow: "POST" } });
          const body = await readBody(request, this.app.maxBodyBytes);
          const batch = await remote.receiveBatch(request.headers.get("viewdat-signature"), body);
          await this.app.publish(batch.channel, batch.ops);
          return new Response(null, { status: 204, headers: { "Viewdat-Protocol": PROTOCOL_VERSION } });
        }
        if (this.app.channelRoutes.length && pathname === `${this.app.basePath}/_viewdat/stream`) {
          if (method !== "GET") throw new ViewdatError("method_not_allowed", { status: 405, headers: { Allow: "GET" } });
          return await this.openStream(request);
        }
      }
      if (method === "GET" || method === "HEAD") {
        const progressive = method === "GET" && acceptsNdjson(request.headers.get("accept"));
        const r = await this.runView(request, { progressive });
        const headers: Record<string, string> = { ...r.headers };
        if (r.etag !== undefined) headers.ETag = r.etag;
        if (r.status === 304 || r.status === 204)
          return new Response(null, { status: r.status, headers: { ...headers, "Viewdat-Protocol": PROTOCOL_VERSION } });
        if (r.parts)
          return progressiveResponse({ compress: this.app.opts.compress !== false, logger: this.app.logger }, request, r.document, r.parts, headers, r.cancel);
        return this.respond(request, 200, r.body, headers, method === "HEAD");
      }
      if (method === "POST") {
        if (!request.headers.get("viewdat-protocol")) {
          throw new ViewdatError("missing_protocol", { status: 400, message: "event requests must send Viewdat-Protocol (CSRF protection)" });
        }
        if (!/^application\/json\b/i.test(request.headers.get("content-type") ?? "")) {
          throw new ViewdatError("unsupported_media_type", { status: 415, message: "event requests must be application/json" });
        }
        const text = await readBody(request, this.app.maxBodyBytes);
        const body = parseEventRequest(text);
        where.event = body.event;
        const idempotencyKey = request.headers.get("viewdat-idempotency-key") ?? undefined;
        const r = await this.runEvent(request, body, { idempotencyKey });
        return this.respond(request, 200, r.body, { "Cache-Control": "no-store", Vary: "Accept-Encoding" }, false);
      }
      throw new ViewdatError("method_not_allowed", { status: 405, message: `${method} is not allowed`, headers: { Allow: "GET, HEAD, POST" } });
    } catch (e) {
      return this.errorResponse(request, e, method === "HEAD", where.event);
    }
  };

  // ── The stream endpoint (streaming §2.2) ──────────────────────────────────

  private async openStream(request: Request): Promise<Response> {
    const url = new URL(request.url);
    // URLSearchParams would decode %2C into a separator: read the raw parameter.
    const channels = parseChannels(rawQueryParam(url.search, "channels"));
    if (!channels) throw new ViewdatError("invalid_request", { status: 400, message: "the channels parameter isn't valid percent-encoding" });
    // Refuse on the process-wide limits before `auth` runs: no database calls under overload (the per-user cap is checked after).
    this.hub.admit("");
    // Authentication runs before the response starts: a rejected request gets the usual JSON error.
    const { ctx, env, client, identity } = await this.context(request, url, "/_viewdat/stream", {}, undefined);
    const owner = identity();
    const { body, compressed } = this.hub.open({
      user: owner,
      context: { ctx, env, client },
      parts: this.parts(client, owner),
      channels,
      lastEventId: parseLastEventId(request.headers.get("last-event-id")),
      gzip: (this.app.opts.stream?.compress ?? this.app.opts.compress) !== false && acceptsGzip(request.headers.get("accept-encoding")),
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

  /** A connection's value per variant dimension. */
  private parts(client: ClientInfo, user: string): Record<Dimension, string> {
    return {
      locale: client.locale ?? "",
      timezone: client.timezone ?? "",
      platform: client.platform ?? "",
      catalog: `${client.catalog.name}@${client.catalog.version}`,
      user,
    };
  }

  private respond(
    request: Request,
    status: number,
    body: string | Uint8Array<ArrayBuffer>,
    headers: Record<string, string>,
    head: boolean,
    type?: string,
  ): Promise<Response> {
    return respond({ compress: this.app.opts.compress !== false }, request, status, body, headers, head, type);
  }

  /**
   * The error response (http.md §6). A 5xx is logged with the method, path,
   * and event; in production its body carries only the code.
   */
  private errorResponse(request: Request, e: unknown, head: boolean, event?: string): Promise<Response> {
    const err = this.failure(request, e, event);
    // Errors are never cached, and compressed bodies vary by Accept-Encoding.
    const headers: Record<string, string> = { "Cache-Control": "no-store", Vary: "Accept-Encoding", ...err.headers };
    return this.respond(request, err.status, errorBody(err, this.app.dev), headers, head);
  }

  /** The ViewdatError for a failure, logged when it is a 5xx. */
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
      const what = `${request.method} ${path}${event !== undefined ? ` event "${event}"` : ""}`;
      this.app.logger.error(`${what}: ${err.status} ${err.code}: ${err.message}`, err.cause ?? (e instanceof ViewdatError ? undefined : e));
    }
    return err;
  }

  // ── Pipelines (shared by fetch and the test client) ───────────────────────

  relPath(url: URL): string {
    const p = url.pathname;
    if (!this.app.basePath) return p;
    if (p === this.app.basePath) return "/";
    if (p.startsWith(this.app.basePath + "/")) return p.slice(this.app.basePath.length);
    throw new ViewdatError("not_found", { status: 404, message: `${p} is outside ${this.app.basePath}` });
  }

  private shouldValidate(force?: boolean): boolean {
    if (force) return true;
    const v = this.app.opts.validateOutput;
    if (v === undefined) return this.app.dev;
    if (typeof v === "boolean") return v;
    return Math.random() < v.sample;
  }

  /**
   * Authenticates the request and builds its context. The identity is a function: it is resolved only where something
   * needs it (stream admission, the `user` variant, version ETags, single-flight), and fails there if the user has none.
   */
  async context(request: Request, url: URL, rel: string, params: Record<string, string>, user: { value: any } | undefined, anonymous = false) {
    // An anonymous context (the public theme endpoint) has no user and reads no `Viewdat-*` header.
    const client = parseClient(anonymous ? NO_HEADERS : request.headers, this.app.catalog, this.app.info) as ClientInfo<any>;
    const injected = user ?? this.testUsers.get(request);
    const u = anonymous ? undefined : injected ? injected.value : this.app.opts.auth ? await this.app.opts.auth(request) : undefined;
    let resolved: string | undefined;
    const identity = () => (resolved ??= identityOf(u, this.app.opts.identity));
    const env: ExpandEnv = {
      sections: this.app.sections,
      dev: this.app.dev,
      logger: this.app.logger,
      ctx: (sid, depth) => ({ ...ctx, sectionId: sid, section: sectionMethod(() => env, depth) }),
      defer: { timeout: this.app.deferTimeout },
      ...(this.app.dev ? { guard: guardContext as ExpandEnv["guard"], src: true } : {}),
    };
    const ctx: Context<any, any> = {
      request,
      url,
      path: rel + url.search,
      query: url.searchParams,
      params,
      user: u,
      client,
      mode: this.app.mode,
      section: sectionMethod(() => env),
    };
    // What remote sections add to the response (sections §8.1): shared by every section context made from this one.
    if (this.app.remotes.size) {
      const sink = newSink();
      (ctx as { [REMOTE_SINK]?: RemoteSink })[REMOTE_SINK] = sink;
      Object.assign(env, this.claims(sink));
    }
    return { ctx, env, client, identity };
  }

  /** The part of an expansion's env that keeps the remote ids of one response apart. */
  private claims(sink: RemoteSink | undefined): Pick<ExpandEnv, "ids"> {
    return sink ? { ids: new RemoteIds(this.app.remotes, this.app.logger) } : {};
  }

  private encoder(client: Pick<ClientInfo, "catalog">, validate?: boolean, sealPath: string | null = null, preview = false): Encoder {
    return new Encoder({
      catalog: this.app.catalog,
      version: client.catalog.version,
      mode: this.app.mode,
      validate: this.shouldValidate(validate),
      logger: this.app.logger,
      sealing: preview ? { mode: "preview" } : this.sealing,
      sealPath,
      ...(preview ? { src: true } : {}),
    });
  }

  async runView(request: Request, o: { user?: { value: any }; validate?: boolean; progressive?: boolean }): Promise<ViewRun> {
    const url = new URL(request.url);
    const rel = this.relPath(url);
    const m = match(this.app.views, rel);
    if (!m) throw new ViewdatError("not_found", { status: 404, message: `no view at ${rel}` });
    const { def } = m.value;
    const { ctx, env, client, identity } = await this.context(request, url, rel, m.params, o.user);
    // Development: reading a dimension the view didn't declare in `varies` fails (http.md §7).
    const sctx = (this.app.dev ? guardContext(ctx, def.varies, `view "${rel}"`) : ctx) as ViewContext<any, any, any>;
    const { vary, cacheControl } = cacheHeaders(def.varies, def.cache);
    const headers = { Vary: vary, "Cache-Control": cacheControl };
    const inm = request.headers.get("if-none-match");

    let versionTag: string | undefined;
    if (def.version) {
      const v = await def.version(sctx, m.params);
      if (v !== null && v !== undefined) {
        const variant = (def.varies ?? ALL_DIMENSIONS).map((k) =>
          k === "locale"
            ? client.locale
            : k === "timezone"
              ? client.timezone
              : k === "platform"
                ? client.platform
                : k === "catalog"
                  ? client.catalog.version
                  : identity(),
        );
        versionTag = etagOf(JSON.stringify([this.app.opts.buildId ?? "", String(v), client.protocol, rel + url.search, variant]));
        if (matchesEtag(inm, versionTag)) return { status: 304, etag: versionTag, headers };
      }
    }

    const sink = (ctx as { [REMOTE_SINK]?: RemoteSink })[REMOTE_SINK];
    const result = await def.render(sctx, m.params);
    /** The headers once the remote sections have rendered: no more shareable than what they loaded (sections §8.1). */
    const final = () => {
      if (!sinkUsed(sink)) return headers;
      const v = def.varies ? [...new Set([...def.varies, ...sink.varies])] : undefined;
      const c = cacheHeaders(v, mergedCache(def.cache, sink));
      return { Vary: c.vary, "Cache-Control": c.cacheControl };
    };
    // An empty view with nothing else (protocol §2.1): 204, with a document's ETag, Cache-Control, and Vary, whatever the Accept.
    const empty = () => {
      const etag = versionTag ?? EMPTY_ETAG;
      return !versionTag && matchesEtag(inm, etag) ? ({ status: 304, etag, headers } as const) : ({ status: 204, etag, headers } as const);
    };
    if (result === null) return { ...empty(), headers: final() };
    if (!result) throw new ViewdatError("not_found", { status: 404, message: `no view at ${rel}` });
    const source: SourceDocument = { ...result, path: result.path ?? ctx.path };
    let document: Document;
    if (o.progressive) {
      const p = await renderProgressive(this.progressiveHost, source, env, client, o.validate, sink);
      if (p.parts) return { status: 200, etag: versionTag, headers: final(), document: p.document, parts: p.parts, cancel: p.cancel };
      document = p.document; // nothing deferred: plain JSON, with its content-hash ETag
    } else {
      document = this.encoder(client, o.validate).document(withSink(await expandDocument(source, env), sink));
    }
    const out = final();
    // Decided after encoding, so fields equal to their defaults don't count (HTTP §3.2).
    if (isBareEmpty(document, ctx.path)) {
      const e = empty();
      return { ...e, headers: out };
    }
    // Encoded once: the content-hash ETag and the response share the bytes.
    const body = utf8.encode(JSON.stringify(document));
    const etag = versionTag ?? etagOf(body);
    if (!versionTag && matchesEtag(inm, etag)) return { status: 304, etag, headers: out };
    return { status: 200, etag, headers: out, document, body };
  }

  async runEvent(
    request: Request,
    req: EventRequest,
    o: { user?: { value: any }; idempotencyKey?: string | undefined; validate?: boolean },
  ): Promise<{ body: string; ops: Op[] }> {
    const url = new URL(request.url);
    const rel = this.relPath(url);
    // A remote's event (`ns/event`) goes to its platform, after the visitor is authenticated (sections §8.3).
    const slash = req.event.indexOf("/");
    const remote = slash > 0 ? this.app.remotes.get(req.event.slice(0, slash)) : undefined;
    if (remote) {
      const { ctx, client } = await this.context(request, url, rel, {}, o.user);
      const encode = (ops: SourceOp[]) => this.encoder(client, o.validate).ops(ops);
      try {
        const ops = encode(await remote.forward(ctx, req, o.idempotencyKey));
        return { body: JSON.stringify({ ops }), ops };
      } catch (e) {
        if (e instanceof ViewdatError && e.ops)
          throw new ViewdatError(e.code, { status: e.status, message: e.message, ops: encode(e.ops as SourceOp[]) as SourceOp[] });
        throw e;
      }
    }
    // The view at this path owns the event if it declares it; otherwise a global event of that name.
    const view = match(this.app.views, rel);
    const scoped = view?.value.events.get(req.event);
    const def = scoped ?? this.app.globalEvents.get(req.event);
    if (!def) throw new ViewdatError("unknown_event", { status: 400, message: `no handler for event "${req.event}" at ${rel}` });
    const { ctx: base, env, client, identity } = await this.context(request, url, rel, scoped ? view!.params : {}, o.user);
    const sealPath = this.app.sealer ? routedPath(rel) : null;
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
    if (o.idempotencyKey) ctx.idempotencyKey = o.idempotencyKey;

    const run = async () => {
      const sink = (base as { [REMOTE_SINK]?: RemoteSink })[REMOTE_SINK];
      const finish = async (list: OpList) => this.encoder(client, o.validate, sealPath).ops(withSinkOps(await expandOps(list, env), sink));
      let list: OpList;
      try {
        list = await def.handler(ctx, args);
      } catch (e) {
        // Encode recovery ops on an error in this client's context too.
        if (e instanceof ViewdatError && e.ops) {
          throw new ViewdatError(e.code, {
            status: e.status,
            message: e.message,
            ops: (await finish(e.ops)) as SourceOp[],
            ...(e.headers ? { headers: e.headers } : {}),
            cause: e.cause,
          });
        }
        throw e;
      }
      if (!Array.isArray(list)) throw new ViewdatError("internal", { status: 500, message: `event "${req.event}" must return an array of ops` });
      const ops = await finish(list);
      return { body: JSON.stringify({ ops }), ops };
    };

    const dedupe = o.idempotencyKey ? this.app.opts.dedupe : undefined;
    if (!dedupe) return run();
    // Single-flight (http.md §5): a retry that arrives while the first attempt runs waits for its result.
    const key = `${identity()}\0${o.idempotencyKey}`;
    const running = this.inflight.get(key);
    if (running) return running;
    const first = (async () => {
      const cached = await dedupe.get(o.idempotencyKey!, ctx as EventContext<any>);
      if (cached !== undefined) return { body: cached, ops: (JSON.parse(cached) as { ops: Op[] }).ops };
      const r = await run();
      try {
        await dedupe.set(o.idempotencyKey!, ctx as EventContext<any>, r.body);
      } catch (e) {
        // The event ran: failing it now would invite the user to run it again.
        this.app.logger.error(`dedupe.set failed for event "${req.event}"`, e);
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
}

// ── Helpers ─────────────────────────────────────────────────────────────────

function parseWith(schema: z.ZodType | undefined, value: Record<string, Json>, code: string, what: string): any {
  if (!schema) return value;
  const r = schema.safeParse(value);
  if (r.success) return r.data;
  const detail = r.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
  throw new ViewdatError(code, { status: 400, message: `invalid ${what}: ${detail}` });
}

function parseEventRequest(text: string): EventRequest {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new ViewdatError("invalid_request", { status: 400, message: "the request body is not JSON" });
  }
  const b = body as Partial<EventRequest> | null;
  const isObj = (v: unknown) => typeof v === "object" && v !== null && !Array.isArray(v);
  if (
    !isObj(b) ||
    typeof b!.event !== "string" ||
    !b!.event ||
    (b!.args !== undefined && !isObj(b!.args)) ||
    (b!.state !== undefined && !isObj(b!.state)) ||
    (b!.sectionId !== undefined && typeof b!.sectionId !== "string") ||
    (b!.sealed !== undefined && typeof b!.sealed !== "string")
  ) {
    throw new ViewdatError("invalid_request", { status: 400, message: "expected { event, args?, state?, sectionId?, sealed? }" });
  }
  return b as EventRequest;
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

/** `ctx.section(name, params, opts)`, expanding with the env `env()` returns, inside a section at `depth` (0: outside any). */
function sectionMethod(env: () => ExpandEnv, depth = 0): Context["section"] {
  return function (this: Context | undefined, name, p, o) {
    const ref: SectionRef = { section: name };
    if (p !== undefined) ref.params = p;
    if (o?.id !== undefined) ref.id = o.id;
    if (o?.fallback !== undefined) ref.fallback = o.fallback;
    return expandOne(ref, env(), this?.sectionId, depth + 1);
  };
}

interface ConnContext {
  ctx: Context<any, any>;
  env: ExpandEnv;
  client: ClientInfo;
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
