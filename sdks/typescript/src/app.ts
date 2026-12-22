import type { Json } from "@viewdat/protocol";
import { takesChannel, type ForwardTarget } from "./remote/forward.js";
import { Remote, type RemoteOptions } from "./remote/remote.js";
import { infoOf, isClientCatalog } from "@viewdat/catalog/internal";
import type { Catalog } from "@viewdat/catalog";
import type { z } from "zod";
import type { ChannelBackend } from "./memory-backend.js";
import type { ClientInfo } from "./client.js";
import { processEnv, resolveMode } from "./config.js";
import type { Cors } from "./cors.js";
import type { Mode } from "./encode.js";
import { consoleLogger, type Logger } from "./errors.js";
import { DEFAULT_DEFER_TIMEOUT, type SectionDef } from "./expand.js";
import { internals } from "./internal.js";
import type { ServeHandle, ServeOptions } from "./node.js";
import { Pipeline, type EventDef, type Registry } from "./pipeline.js";
import { prepareBatch, type PublishHost } from "./publish.js";
import { add as addRoute, validChannel } from "./routes.js";
import { sectionsManifest, type SectionsManifest } from "./section-endpoints.js";
import type { ThemeResolver } from "./themes.js";
import { Sealer, type SealKey } from "./seal.js";
import type { StreamMetrics, StreamOptions } from "./stream.js";
import type { OpList, Source, SourceDocument, SourceNode } from "./types.js";
import type { Dimension } from "./varies.js";

// ── Public types ────────────────────────────────────────────────────────────

type ParamName<N extends string> = N extends `${infer R}*` ? R : N;
type ParamNames<P extends string> = P extends `${string}:${infer Rest}`
  ? Rest extends `${infer N}/${infer Tail}`
    ? ParamName<N> | ParamNames<`/${Tail}`>
    : ParamName<Rest>
  : never;
/** `{ slug: string }` for `"/p/:slug"`; `{ path: string }` for `"/docs/:path*"` (the rest of the path, `""` at `/docs`). */
export type PathParams<P extends string> = { [K in ParamNames<P>]: string };
/** `{ id: string }` for `"order/:id"`; a last `*` segment adds `"*"`. */
export type ChannelParams<P extends string> = PathParams<P> & (P extends "*" | `${string}/*` ? { "*": string } : {});

type Infer<S, D> = S extends z.ZodType ? z.output<S> : D;
type Schema = z.ZodType | undefined;
type JsonRecord = Record<string, Json>;

/** The request context passed to views, events, and sections. */
export interface Context<U = unknown, Cat = Catalog<any, any, any>> {
  request: Request;
  url: URL;
  /** The view path relative to `basePath`, with its query string. */
  path: string;
  query: URLSearchParams;
  params: Record<string, string>;
  /** From the `auth` hook; undefined without one. */
  user: U;
  client: ClientInfo<Cat>;
  mode: Mode;
  /**
   * In a section's render: the innermost enclosing reference id. In an event:
   * the `section` field of the request (untrusted, like args).
   */
  sectionId?: string;
  /** Renders a registered section now and returns its node (sections §4). Throws if it fails without a fallback. */
  section(name: string, params?: Record<string, Json>, opts?: { id?: string; fallback?: SourceNode }): Promise<SourceNode>;
}

export interface ViewContext<U, P, Cat = Catalog<any, any, any>> extends Context<U, Cat> {
  params: P & Record<string, string>;
}

/** The context of an event handler. `S` is the declared `state` schema's type. */
export interface EventContext<U, S = JsonRecord, Cat = Catalog<any, any, any>, P = {}> extends Context<U, Cat> {
  params: P & Record<string, string>;
  event: string;
  /** The state keys the action sent, validated against the event's `state` schema. */
  state: S;
  /** `Viewdat-Idempotency-Key` (http.md §5). */
  idempotencyKey?: string;
}

/** What a view returns: the document body. */
export interface ViewResult {
  /** `null`: an empty view (protocol §2.1). With nothing else it is answered `204`. */
  root: Source | null;
  state?: SourceDocument["state"];
  meta?: SourceDocument["meta"];
  channels?: string[];
  options?: SourceDocument["options"];
  /** The id of the view's theme, served by `app.themes` (protocol §15). */
  theme?: string;
  /** Canonical path; default: the request path. */
  path?: string;
}

/**
 * Produces a view's document. `null` is an empty view with nothing else (protocol §2.1): `204 No Content`, with the `ETag`,
 * `Cache-Control`, and `Vary` of a document, as is a result with `root: null` and nothing else. An empty view with state,
 * channels, or anything else returns `root: null` with them. `undefined` (a missing return) is `404`.
 */
export type ViewHandler<U, P, Cat> = (ctx: ViewContext<U, P, Cat>, params: P) => ViewResult | null | undefined | Promise<ViewResult | null | undefined>;

/** Handles an event: `args` are validated against the event's `args` schema, the state keys are in `ctx.state`. */
export type EventHandler<U, A, S, Cat, P = {}> = (ctx: EventContext<U, S, Cat, P>, args: A) => OpList | Promise<OpList>;

/** The schemas and seal requirement of an event, without its handler. */
export interface EventOptions<A extends Schema, S extends Schema> {
  /** Validates the action's `args`; the handler's second parameter is typed from it. */
  args?: A;
  /** Validates the state keys the action sends (`send`); `ctx.state` is typed from it. */
  state?: S;
  /**
   * Accept the event only with the `sealed` args the server put in the action (protocol §7.3.1): the handler gets
   * those args, and a missing or bad seal is `400 invalid_seal`. Needs `sealKeys`.
   */
  sealed?: boolean;
}

/** An event with its schemas: what `events` takes besides a bare handler. Build it with `event(...)` to type the handler. */
export interface EventSpec<U, A extends Schema, S extends Schema, Cat, P = {}> extends EventOptions<A, S> {
  handler: EventHandler<U, Infer<A, JsonRecord>, Infer<S, JsonRecord>, Cat, P>;
}

/** What a view's `events` map holds per event name: a handler, or an `event({ args, state, sealed, handler })`. */
export type EventEntry<U, Cat, P = {}> = EventHandler<U, JsonRecord, JsonRecord, Cat, P> | EventSpec<U, any, any, Cat, P>;

/**
 * Declares an event with schemas in a view's `events`; the handler's `args` and `ctx.state` are typed from them:
 *
 *     events: { "cart.remove": event({ args: z.object({ sku: z.string() }), handler: (ctx, { sku }) => [ops.remove(sku)] }) }
 *
 * It returns its argument; only the types change.
 */
export function event<const A extends Schema = undefined, const S extends Schema = undefined, U = unknown, Cat = Catalog<any, any, any>, P = {}>(
  spec: EventSpec<U, A, S, Cat, P>,
): EventSpec<U, A, S, Cat, P> {
  return spec;
}

/** A view registered with `app.view(path, def)`: its render function and its caching and event options. */
export interface ViewDef<U, P, Cat> {
  render: ViewHandler<U, P, Cat>;
  /** A cheap version of the view's data. It becomes the ETag, and a match answers 304 before rendering (http.md §3.1). */
  version?: (ctx: ViewContext<U, P, Cat>, params: P) => string | number | null | undefined | Promise<string | number | null | undefined>;
  /**
   * What the output depends on (http.md §7). Default: everything, including the user. In development a render that
   * reads a dimension it didn't declare (`ctx.user`, `ctx.client.locale`, ...) fails with `500 undeclared_varies`.
   */
  varies?: Dimension[];
  /** `Cache-Control`; forced `private` when `varies` includes `user`. Default `private, no-cache` (or `no-cache` with `varies`). */
  cache?: string;
  /** The events this view's actions send (they POST to the view's path), by name. */
  events?: Record<string, EventEntry<U, Cat, P>>;
}

/** A section registered with `app.section(name, def)` (spec/sections.md). */
export interface SectionOptions<U, P extends Schema, Cat> {
  /** Validates the reference's `params`; `render`'s second parameter is typed from it. */
  params?: P;
  /** What the output depends on (sections §2). Default: everything. Checked in development like a view's `varies`. */
  varies?: Dimension[];
  /** For editors: label, category, icon (sections §6). */
  meta?: Record<string, Json>;
  /** Produces the section's output for a reference, given its validated params; null shows nothing. */
  render: (ctx: Context<U, Cat>, params: Infer<P, Record<string, Json>>) => Source | null | Promise<Source | null>;
}

/**
 * Remembers event responses by `Viewdat-Idempotency-Key` so retried requests aren't applied twice (http.md §5).
 *
 * `get` runs before the handler and `set` after it. A retry that arrives while the first attempt is still running
 * doesn't reach the store: the app waits for the first attempt's result instead (single-flight, keyed by user
 * identity and idempotency key), so the handler runs once per key in this process. Across processes, make `get` claim the key
 * atomically (Redis `SET NX`, a unique row) and wait for the first attempt's response, or make the handler idempotent.
 */
export interface DedupeStore<U = unknown> {
  /** A stored response body for this idempotency key and user, if any. Scope keys by user: idempotency keys come from clients. */
  get(idempotencyKey: string, ctx: EventContext<U>): string | undefined | Promise<string | undefined>;
  /** Stores the response body of a handled event under this idempotency key and user. */
  set(idempotencyKey: string, ctx: EventContext<U>, body: string): void | Promise<void>;
}

/** Options for `createApp`. */
export interface AppOptions<Cat extends Catalog<any, any, any>, U> {
  catalog: Cat;
  /**
   * Default: `VIEWDAT_MODE` if set (`development` | `production`, whitespace
   * trimmed; anything else throws), else "development" when `NODE_ENV` is
   * "development", else "production". The resolved mode is logged once.
   */
  mode?: Mode;
  /** Path prefix the app is mounted at (e.g. "/ui"). */
  basePath?: string;
  /**
   * Resolves the user for a request. Throw a ViewdatError (401/403) to reject it. Null or undefined means anonymous.
   * It gets the raw request: the client's catalog and locale are in `ctx.client` from then on.
   */
  auth?: (request: Request) => U | Promise<U>;
  /**
   * A stable key for a user, for stream admission, the `user` variant, and
   * version ETags. Default: `user.id`, else `user.sub`, else the user itself
   * when it is a string or integer. It is resolved only where one of those
   * needs it; otherwise the request fails with `500 internal` and a logged configuration error.
   */
  identity?: (user: NonNullable<U>) => string;
  logger?: Logger;
  /** Full Zod validation of output. Default: on in development. `{ sample: 0.01 }` validates 1% of production responses. */
  validateOutput?: boolean | { sample: number };
  /** Maximum event request body size. Default 1 MiB. */
  maxBodyBytes?: number;
  /** brotli/gzip responses over 1 KiB (gzip under 4 KiB when the client takes it). Default true; turn off when a proxy compresses. */
  compress?: boolean;
  dedupe?: DedupeStore<U>;
  /** Mixed into version-function ETags, so a deploy that changes rendering invalidates them. */
  buildId?: string;
  /** Default timeout of a `defer` render, in ms (streaming §1.3). Default 30,000. */
  deferTimeout?: number;
  /** Live channels: backend, SSE timing, metrics (streaming §2). */
  stream?: StreamOptions;
  /**
   * Sealed args (protocol §7.3.1): the first key seals `server` actions that ask for it (`seal: true`), and every
   * key opens events of handlers registered `{ sealed: true }`. To rotate: add the new key second and deploy, then move it first and deploy.
   */
  sealKeys?: SealKey[];
  /** The CORS helper (http.md §9): exact origins only, off by default. */
  cors?: Cors;
  /**
   * The section manifest and preview endpoints for editors (sections §6): `GET {base}/_viewdat/sections` and
   * `POST {base}/_viewdat/sections/{name}/preview`, and the whole-document `POST {base}/_viewdat/preview` (sections §6.3),
   * off unless this is set. It is the `authorize` function: it decides who
   * may use them, after the app's `auth`, and a falsy result is `403 forbidden`.
   */
  authorizePreview?: (ctx: Context<U, Cat>) => boolean | Promise<boolean>;
  /**
   * On a platform whose views other servers show as remote sections (sections §8.4): every batch published on a
   * channel a target takes is also posted, signed, to that host.
   */
  forwardPublishes?: readonly ForwardTarget[];
}

/** Authorizes a subscription to channels matching a pattern (`"order/:id"`). */
export type ChannelAuthorize<U, P, Cat> = (ctx: Context<U, Cat>, params: P) => boolean | Promise<boolean>;

export type { SectionsManifest, ThemeResolver };
export type { ThemeResource } from "./themes.js";

// ── App ─────────────────────────────────────────────────────────────────────

/** A Viewdat server app: register views, events, sections, and channels on it, then serve it with `fetch` or `serve()`. Create one with `createApp`. */
export class App<Cat extends Catalog<any, any, any>, U = undefined> {
  readonly catalog: Cat;
  readonly mode: Mode;
  readonly basePath: string;
  /** Largest event request body accepted, in bytes. */
  readonly maxBodyBytes: number;

  /** Where the app logs (also used by `toNodeListener`). */
  readonly logger: Logger;
  /** Default timeout of a `defer` render, in ms. */
  readonly deferTimeout: number;
  private readonly registry: Registry;
  private readonly pipeline: Pipeline;
  private readonly publishHost: PublishHost;

  constructor(opts: AppOptions<Cat, U>) {
    this.catalog = opts.catalog;
    this.logger = opts.logger ?? consoleLogger;
    const resolved = opts.mode ? { mode: opts.mode, source: "the mode option" } : resolveMode(processEnv());
    this.mode = resolved.mode;
    this.logger.info?.(`mode: ${resolved.mode} (from ${resolved.source})`);
    this.maxBodyBytes = opts.maxBodyBytes ?? 1024 * 1024;
    this.basePath = (opts.basePath ?? "").replace(/\/+$/, "");
    this.deferTimeout = opts.deferTimeout ?? DEFAULT_DEFER_TIMEOUT;
    if (opts.authorizePreview !== undefined && typeof opts.authorizePreview !== "function") {
      throw new Error("`authorizePreview` is the `authorize(ctx)` function, so the endpoints can't be published unauthenticated by accident");
    }
    opts.stream?.backend?.useLogger?.(this.logger);

    const { catalog, logger, mode, basePath, maxBodyBytes, deferTimeout } = this;
    const dev = mode === "development";
    const info = infoOf(catalog);
    if (isClientCatalog(info.json))
      throw new Error("createApp: this is a client catalog (`viewdat export --client`), which has no schemas: pass the full catalog");
    this.registry = {
      opts,
      catalog,
      info,
      mode,
      dev,
      basePath,
      maxBodyBytes,
      logger,
      deferTimeout,
      sealer: opts.sealKeys && new Sealer(opts.sealKeys),
      views: [],
      globalEvents: new Map(),
      sections: new Map(),
      channelRoutes: [],
      themes: undefined,
      remotes: new Map(),
      publish: (channel, ops) => this.publish(channel, ops),
    };
    this.pipeline = new Pipeline(this.registry);
    this.publishHost = { dev, logger, info, deferTimeout };
    internals.set(this, this.pipeline);
  }

  /**
   * Registers a view at a path pattern (`/p/:slug`): a render function, or `{ render, varies?, cache?, version?, events? }`.
   * The view's `events` are the ones its actions send (they POST to its path).
   */
  view<P extends string>(path: P, def: ViewHandler<U, PathParams<P>, Cat> | ViewDef<U, PathParams<P>, Cat>): this {
    const d: ViewDef<U, any, Cat> = typeof def === "function" ? { render: def } : def;
    if (typeof d.render !== "function") throw new Error(`view "${path}": missing render`);
    const events = new Map<string, EventDef>();
    for (const [name, entry] of Object.entries(d.events ?? {})) {
      events.set(name, this.eventDef(name, entry));
    }
    addRoute(this.registry.views, path, { def: d, events });
    return this;
  }

  /**
   * Registers a global event, routed by name on any path (a section's actions send these). Names must be namespaced
   * (`"recs.dismiss"`). Events of one view go in its `events` instead.
   */
  event(name: string, handler: EventHandler<U, JsonRecord, JsonRecord, Cat>): this;
  event<const A extends Schema = undefined, const S extends Schema = undefined>(name: string, def: EventSpec<U, A, S, Cat>): this;
  event(name: string, def: EventEntry<U, Cat>): this {
    if (!name.includes(".")) throw new Error(`global event "${name}" must be namespaced (e.g. "recs.dismiss")`);
    if (this.registry.globalEvents.has(name)) throw new Error(`global event "${name}" is registered twice`);
    this.registry.globalEvents.set(name, this.eventDef(name, def));
    return this;
  }

  private eventDef(name: string, entry: EventEntry<U, Cat, any>): EventDef {
    const opts: EventOptions<any, any> & { handler?: unknown } = typeof entry === "function" ? { handler: entry } : entry;
    const { handler } = opts;
    if (typeof handler !== "function") throw new Error(`event "${name}": missing handler`);
    const def: EventDef = { handler: handler as EventDef["handler"] };
    if (opts.args) def.args = opts.args;
    if (opts.state) def.state = opts.state;
    if (opts.sealed) {
      if (!this.registry.sealer) throw new Error(`event "${name}" is registered as sealed, but the app has no \`sealKeys\``);
      def.sealed = true;
    }
    return def;
  }

  /**
   * Registers another Viewdat server, the platform, whose views this app shows as remote sections (sections §8). Its
   * ids, state keys, events, and channels go under `ns/`; events named `ns/...` are forwarded to it, and batches it
   * signs are published on `ns/{channel}`. Show one of its views from a section's render with `remote.view(ctx, path)`.
   */
  remote(ns: string, options: RemoteOptions<Context<U, Cat>>): Remote<Context<U, Cat>> {
    if (this.registry.remotes.has(ns)) throw new Error(`remote "${ns}" is registered twice`);
    const r = new Remote<Context<U, Cat>>(ns, options, { catalog: this.catalog as never });
    this.registry.remotes.set(ns, r);
    return r;
  }

  /** Registers a section that references can name (spec/sections.md). */
  section<const P extends Schema = undefined>(name: string, def: SectionOptions<U, P, Cat>): this {
    if (!/^[a-z][A-Za-z0-9]*(\.[a-z][A-Za-z0-9]*)*$/.test(name)) throw new Error(`section name "${name}" must be camelCase or namespace.name`);
    if (this.registry.sections.has(name)) throw new Error(`section "${name}" is registered twice`);
    const s: SectionDef = { render: def.render as SectionDef["render"] };
    if (def.params) s.params = def.params;
    if (def.varies) s.varies = def.varies;
    if (def.meta) s.meta = def.meta;
    this.registry.sections.set(name, s);
    return this;
  }

  /**
   * Registers the theme resolver (protocol §15, http.md §10) behind `GET {base}/_viewdat/themes/{id}`: it returns the theme
   * resource for an id, or null for one it doesn't know. The endpoint is public and shared-cacheable, so the resolver
   * gets an anonymous context and its answer must depend on nothing but the id. In development a theme the catalog
   * doesn't declare (an unknown token group or value, a font that isn't an absolute `https:` URL) is `500 invalid_output`.
   */
  themes(resolver: ThemeResolver<Context<undefined, Cat>>): this {
    if (typeof resolver !== "function") throw new TypeError("themes: the resolver must be a function (ctx, id) => theme | null");
    this.registry.themes = resolver;
    return this;
  }

  /** The section manifest (sections §6.1), every object's keys sorted: `JSON.stringify` gives the text the endpoint serves. */
  sectionsManifest(): SectionsManifest {
    return sectionsManifest(this.registry.sections);
  }

  // ── Channels (streaming §2) ───────────────────────────────────────────────

  /**
   * Authorizes subscriptions to the channels matching `pattern`: literal
   * segments and `:param` segments separated by `/` (`"order/:id"`), and
   * optionally a last `*` segment matching the rest of the name, slashes
   * included (`params["*"]`; `"*"` alone matches every channel). The first
   * matching pattern decides; a channel no pattern matches is forbidden.
   * Registering a channel turns on the `/_viewdat/stream` endpoint.
   */
  channel<P extends string>(pattern: P, authorize: ChannelAuthorize<U, ChannelParams<P>, Cat>): this {
    if (typeof pattern !== "string" || !pattern) throw new Error("channel pattern must be a non-empty string");
    if (this.registry.channelRoutes.some((r) => r.pattern === pattern)) throw new Error(`channel "${pattern}" is registered twice`);
    const keys: string[] = [];
    const segs = pattern.split("/");
    const src = segs
      .map((seg, i) => {
        if (seg.startsWith(":") && seg.length > 1) {
          keys.push(seg.slice(1));
          return "([^/]+)";
        }
        if (seg === "*" && i === segs.length - 1) {
          keys.push("*");
          return "(.+)";
        }
        return seg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      })
      .join("/");
    this.registry.channelRoutes.push({ pattern, re: new RegExp(`^${src}$`), keys, authorize });
    return this;
  }

  /** The channel backend (the `stream.backend` option, or an in-memory one). */
  get backend(): ChannelBackend {
    return this.pipeline.backend;
  }

  /**
   * Publishes a source batch to a channel and resolves with its seq
   * (streaming §2.1.1). The batch may contain section references, which the
   * server holding each subscriber's connection expands with that
   * subscriber's context, once per variant. Defers are awaited here, since a
   * published batch travels as JSON. Inline nodes go to every subscriber
   * unchanged: in development the SDK warns about string props on them.
   */
  async publish(channel: string, list: OpList): Promise<number> {
    if (!validChannel(channel)) throw new TypeError(`publish: the channel must be a string of 1 to 256 characters`);
    const ops = await prepareBatch(this.publishHost, channel, list);
    const seq = await this.backend.publish(channel, JSON.stringify(ops));
    const targets = this.registry.opts.forwardPublishes?.filter((t) => takesChannel(t, channel));
    // Not awaited: hosts that are slow to answer mustn't hold up publish() (sections §8.4); it never rejects.
    if (targets?.length) void this.pipeline.forwardBatch(channel, ops, targets);
    return seq;
  }

  /** Stream tier counters for this instance (docs/guide/performance.md, Measuring). */
  streamMetrics(): StreamMetrics {
    return this.pipeline.hub.metrics();
  }

  /** Closes every stream connection held by this instance (graceful shutdown). */
  drainStreams(): void {
    this.pipeline.drainStreams();
  }

  // ── Serving ───────────────────────────────────────────────────────────────

  /**
   * Fetch API handler (Bun, Deno, Workers, Next.js route handlers, Hono): `export default app.fetch`.
   * For Node, `app.serve()` or `toNodeListener(app)` (`@viewdat/server/node`).
   */
  readonly fetch = (request: Request): Promise<Response> => this.pipeline.fetch(request);

  /**
   * Serves the app with `node:http`: binds `host` (default `HOST`, else 127.0.0.1) and `port` (default `PORT`, else 8787),
   * and on SIGINT or SIGTERM closes the stream connections (their clients reconnect elsewhere), then stops accepting
   * and finishes open requests, within `shutdownTimeout` (default 10 s). Resolves once it is listening.
   */
  async serve(opts: ServeOptions = {}): Promise<ServeHandle> {
    const { serve } = await import("./node.js");
    return serve(this, opts);
  }
}

/** Creates an app: `const app = createApp({ catalog, auth: (req) => session(req) })`. */
export function createApp<Cat extends Catalog<any, any, any>, U = undefined>(opts: AppOptions<Cat, U>): App<Cat, U> {
  return new App(opts);
}
