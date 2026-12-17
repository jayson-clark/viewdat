/**
 * Remote sections (sections §8): a view of another Viewdat server (the platform), loaded server to server and shown
 * as a section of this one (the host). The platform's ids, state keys, events, and channels are put in the remote's
 * namespace on the way out, and its events and channel batches are forwarded back.
 */
import type { Json, Op } from "@viewdat/protocol";
import { partVersion } from "@viewdat/catalog/runtime";
import { ViewdatError } from "./errors.js";
import { unguarded } from "./varies.js";
import type { Dimension } from "./expand.js";
import type { ClientInfo } from "./client.js";
import type { SourceNode, SourceOp } from "./types.js";

/** A remote's namespace: `acme` puts the platform's ids, state keys, events, and channels under `acme/`. */
export const REMOTE_NAMESPACE = /^[a-z][a-z0-9-]*$/;

/** A key for publish signatures (sections §8.4): `kid` names it in `Viewdat-Signature`. */
export interface RemoteKey {
  kid: string;
  secret: string;
}

/** Options for `app.remote(ns, options)`. */
export interface RemoteOptions<Ctx = any> {
  /** The platform's base URL, e.g. "https://menu.acme.com/ui". */
  baseUrl: string;
  /** The catalog part the platform's catalog is (catalog-format §4): the host sends the visitor's version of it. */
  part: string;
  /** Headers for every request to the platform, typically a short-lived token for the visitor (sections §8.5). */
  headers?: (ctx: Ctx) => Record<string, string> | Promise<Record<string, string>>;
  /** Keys the platform signs forwarded channel batches with (sections §8.4). Without them, the publish endpoint refuses everything. */
  publishKeys?: readonly RemoteKey[];
  /** How long a request to the platform may take, in ms. Default 10,000. */
  timeout?: number;
  /** The fetch to use (tests, proxies). Default: the global fetch. */
  fetch?: typeof fetch;
}

/** Options for `createApp({ forwardPublishes })` on the platform: where its channel batches go (sections §8.4). */
export interface ForwardTarget {
  /** The host's publish endpoint, e.g. "https://shop.example.com/ui/_viewdat/remote/acme/publish". */
  url: string;
  /** The key to sign with; the host lists it in the remote's `publishKeys`. */
  key: RemoteKey;
  /** Which channels to forward: a name, or a prefix ending in `*`. Default: every channel. */
  channels?: readonly string[];
  /** The platform path actions in a forwarded batch post to. Default: "/". */
  path?: (channel: string) => string;
}

// ── Rewriting (sections §8.2) ───────────────────────────────────────────────

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

/** Rewrites platform output into namespace `ns`, for actions that post to platform path `p`. */
export class Rewriter {
  constructor(
    readonly ns: string,
    readonly path: string,
  ) {}

  private key = (k: string): string => `${this.ns}/${k}`;

  /** A Value: `$state` keys, recursively; `$literal` and `$env` untouched. */
  value(v: unknown): unknown {
    if (Array.isArray(v)) return v.map((x) => this.value(x));
    if (!isObj(v)) return v;
    if ("$literal" in v || "$env" in v) return v;
    if (typeof v.$state === "string") return { ...v, $state: this.key(v.$state) };
    const out: Obj = {};
    for (const k in v) out[k] = this.value(v[k]);
    return out;
  }

  private values(m: unknown): unknown {
    if (!isObj(m)) return m;
    const out: Obj = {};
    for (const k in m) out[this.key(k)] = this.value(m[k]);
    return out;
  }

  node(n: unknown): unknown {
    if (!isObj(n)) return n;
    const out: Obj = {};
    for (const k in n) {
      const v = n[k];
      if (k === "$src") continue;
      else if (k === "id" && typeof v === "string") out.id = this.key(v);
      else if (k === "props" || k === "visible") out[k] = this.value(v);
      else if (k === "on") out.on = this.handlers(v);
      else if (k === "children") out.children = Array.isArray(v) ? v.map((c) => this.node(c)) : v;
      else if (k === "slots" && isObj(v)) {
        const slots: Obj = {};
        for (const s in v) slots[s] = Array.isArray(v[s]) ? (v[s] as unknown[]).map((c) => this.node(c)) : v[s];
        out.slots = slots;
      } else if (k === "fallback") out.fallback = this.node(v);
      else out[k] = v;
    }
    return out;
  }

  private handlers(on: unknown): unknown {
    if (!isObj(on)) return on;
    const out: Obj = {};
    for (const e in on) out[e] = on[e] === null ? null : this.action(on[e]);
    return out;
  }

  action(a: unknown): unknown {
    if (!isObj(a)) return a;
    const out: Obj = {};
    for (const k in a) out[k] = k === "do" ? a[k] : this.value(a[k]);
    switch (a.do) {
      case "server": {
        if (typeof a.event === "string") out.event = this.key(a.event);
        if (Array.isArray(a.send)) out.send = a.send.map((k) => (typeof k === "string" ? this.key(k) : k));
        else if (a.send !== undefined) out.send = a.send;
        if (typeof a.pending === "string") out.pending = this.key(a.pending);
        out.sectionId = typeof a.sectionId === "string" ? `${this.path}#${a.sectionId}` : this.path;
        if (Array.isArray(a.optimistic)) out.optimistic = this.ops(a.optimistic);
        if (a.onError !== undefined) out.onError = this.action(a.onError);
        for (const k of ["sealed", "concurrency", "concurrencyKey", "debounce", "once"]) if (k in a) out[k] = a[k];
        break;
      }
      case "setState":
        out.values = this.values(a.values);
        break;
      case "toggleState":
        if (typeof a.key === "string") out.key = this.key(a.key);
        break;
      case "refresh":
        if (Array.isArray(a.keep)) out.keep = a.keep.map((k) => (typeof k === "string" ? this.key(k) : k));
        if ("within" in a) out.within = a.within;
        break;
      case "apply":
        if (Array.isArray(a.ops)) out.ops = this.ops(a.ops);
        break;
      case "sequence":
        if (Array.isArray(a.actions)) out.actions = a.actions.map((x) => this.action(x));
        break;
    }
    if ("once" in a) out.once = a.once;
    return out;
  }

  private at(at: unknown): unknown {
    if (!isObj(at)) return at;
    if (typeof at.before === "string") return { before: this.key(at.before) };
    if (typeof at.after === "string") return { after: this.key(at.after) };
    return at;
  }

  /** One op; `null` for the ops the host owns (`meta`, `theme`, `root`). */
  op(o: unknown): unknown {
    if (!isObj(o)) return o;
    const out: Obj = { ...o };
    switch (o.op) {
      case "meta":
      case "theme":
      case "root":
        return null;
      case "replace":
        out.id = this.key(String(o.id));
        out.node = this.node(o.node);
        break;
      case "update":
        out.id = this.key(String(o.id));
        if ("props" in o) out.props = this.value(o.props);
        if ("visible" in o) out.visible = this.value(o.visible);
        if ("on" in o) out.on = this.handlers(o.on);
        break;
      case "insert":
        out.parent = this.key(String(o.parent));
        if ("at" in o) out.at = this.at(o.at);
        if (Array.isArray(o.nodes)) out.nodes = o.nodes.map((n) => this.node(n));
        break;
      case "remove":
        out.id = this.key(String(o.id));
        break;
      case "move":
        out.id = this.key(String(o.id));
        out.parent = this.key(String(o.parent));
        if ("at" in o) out.at = this.at(o.at);
        break;
      case "setState":
        out.values = this.values(o.values);
        break;
      case "run":
        out.action = this.action(o.action);
        break;
      case "subscribe":
      case "unsubscribe":
        out.channel = this.key(String(o.channel));
        break;
    }
    return out;
  }

  ops(list: readonly unknown[]): unknown[] {
    return list.map((o) => this.op(o)).filter((o) => o !== null);
  }

  /** A document's parts the host keeps: its root, and its state and channels. */
  document(doc: Obj): { root: unknown; state: Record<string, Json>; channels: string[] } {
    const state = isObj(doc.state) ? (this.values(doc.state) as Record<string, Json>) : {};
    const channels = Array.isArray(doc.channels) ? doc.channels.filter((c): c is string => typeof c === "string").map(this.key) : [];
    return { root: doc.root === null || doc.root === undefined ? null : this.node(doc.root), state, channels };
  }
}

/** Splits the `sectionId` of a forwarded event into the platform path and the platform's own sectionId (sections §8.3). */
export function parseEnvelope(sectionId: string | undefined): { path: string; sectionId?: string } {
  if (typeof sectionId !== "string") throw invalid("a remote event carries its platform path in sectionId, and this one has none");
  const hash = sectionId.indexOf("#");
  const path = hash < 0 ? sectionId : sectionId.slice(0, hash);
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it refuses.
  if (!path.startsWith("/") || path.startsWith("//") || /[\\#\u0000-\u001f\u007f]/.test(path))
    throw invalid(`a remote event's platform path must start with a single "/" and hold no "#", "\\", or control characters`);
  return hash < 0 ? { path } : { path, sectionId: sectionId.slice(hash + 1) };
}

const invalid = (message: string) => new ViewdatError("invalid_request", { status: 400, message });

// ── What a request's remote sections add (sections §8.1) ────────────────────

/** Collected on the request context while sections render; merged into the response once they have. */
export interface RemoteSink {
  state: Record<string, Json>;
  channels: string[];
  noStore: boolean;
  /** The smallest `max-age` of the platform answers; 0 for `no-cache` or none. Undefined until one was loaded. */
  maxAge: number | undefined;
  varies: Set<Dimension>;
  /** The state keys and channels already in the response (`s:key`, `c:channel`), so each is sent once. */
  sent: Set<string>;
}

/** The request context's sink (shared by the copies each section's context is made from). */
export const REMOTE_SINK = Symbol.for("viewdat.remoteSink");

export const newSink = (): RemoteSink => ({ state: {}, channels: [], noStore: false, maxAge: undefined, varies: new Set(), sent: new Set() });

/** Whether a sink holds anything for the response. */
export const sinkUsed = (s: RemoteSink | undefined): s is RemoteSink => s !== undefined && (s.maxAge !== undefined || s.noStore);

/** The state and channels of a sink not yet in the response, marked as sent. */
export function drainSink(s: RemoteSink): { state: Record<string, Json>; channels: string[] } {
  const state: Record<string, Json> = {};
  for (const [k, v] of Object.entries(s.state)) if (!s.sent.has(`s:${k}`)) s.sent.add(`s:${k}`), (state[k] = v);
  const channels = s.channels.filter((c) => !s.sent.has(`c:${c}`));
  for (const c of channels) s.sent.add(`c:${c}`);
  return { state, channels };
}

/** The ops a sink adds after the ops of an event answer, published batch, or deferred part: state, then channels. */
export function sinkOps(s: RemoteSink | undefined): SourceOp[] {
  if (!s) return [];
  const { state, channels } = drainSink(s);
  const out: SourceOp[] = [];
  if (Object.keys(state).length) out.push({ op: "setState", values: state } as SourceOp);
  for (const channel of channels) out.push({ op: "subscribe", channel } as SourceOp);
  return out;
}

/** Merges a sink's state and channels into a document (the document's own keys win). */
export function withSink<D extends { state?: Record<string, any>; channels?: string[] }>(doc: D, s: RemoteSink | undefined): D {
  if (!s) return doc;
  const { state, channels } = drainSink(s);
  if (!Object.keys(state).length && !channels.length) return doc;
  const out = { ...doc };
  if (Object.keys(state).length) out.state = { ...state, ...doc.state };
  const own = doc.channels ?? [];
  if (channels.length) out.channels = [...own, ...channels.filter((c) => !own.includes(c))];
  return out;
}

const HEADER_DIMENSION: Record<string, Dimension> = {
  "viewdat-locale": "locale",
  "viewdat-timezone": "timezone",
  "viewdat-platform": "platform",
  "viewdat-catalog": "catalog",
  authorization: "user",
  cookie: "user",
};

/** Folds a platform answer's caching into the sink: no more shareable than the platform's answer. */
function noteCaching(sink: RemoteSink, headers: Headers): void {
  const cc = (headers.get("cache-control") ?? "").toLowerCase();
  const directives = cc.split(",").map((d) => d.trim());
  if (directives.includes("no-store")) sink.noStore = true;
  if (directives.includes("private")) sink.varies.add("user");
  const m = /(?:^|,)\s*max-age=(\d+)/.exec(cc);
  const age = directives.includes("no-cache") || !m ? 0 : Number(m[1]);
  sink.maxAge = sink.maxAge === undefined ? age : Math.min(sink.maxAge, age);
  for (const h of (headers.get("vary") ?? "").split(",")) {
    const d = HEADER_DIMENSION[h.trim().toLowerCase()];
    if (d) sink.varies.add(d);
  }
}

/** The host's `Cache-Control` value after its remote sections (sections §8.1). */
export function mergedCache(cache: string | undefined, sink: RemoteSink): string | undefined {
  if (sink.noStore) return "no-store";
  if (!cache) return cache;
  const limit = sink.maxAge ?? 0;
  if (limit === 0) return undefined; // the platform's answer is revalidated every time: so is the host's
  return cache.replace(/\b(s-maxage|max-age)=(\d+)/gi, (_, k: string, n: string) => `${k}=${Math.min(Number(n), limit)}`);
}

// ── The remote ──────────────────────────────────────────────────────────────

interface RemoteHost {
  /** The host's catalog, for the part version (catalog-format §4). */
  catalog: { name: string; version: number; parts?: Record<string, Record<number, number>> };
}

type Ctx = { client: ClientInfo<any>; request?: Request; [REMOTE_SINK]?: RemoteSink };

/** A platform registered with `app.remote(ns, options)` (sections §8). */
export class Remote<C = any> {
  readonly baseUrl: string;
  constructor(
    readonly ns: string,
    readonly options: RemoteOptions<C>,
    private readonly host: RemoteHost,
  ) {
    if (!REMOTE_NAMESPACE.test(ns)) throw new Error(`remote "${ns}": a namespace is a lowercase name (a-z, 0-9, -)`);
    if (!/^https?:\/\//.test(options.baseUrl)) throw new Error(`remote "${ns}": baseUrl must be an http(s) URL`);
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
  }

  /**
   * Loads the platform view at `path` and returns it as the section's output (sections §8.1), or null when there is
   * nothing to show: the platform view is empty, or the visitor's app doesn't have the platform's catalog part.
   */
  async view(ctx: C, path: string): Promise<SourceNode | null> {
    // What the host's response varies on comes from the platform's answer (its `Vary`), not from what is forwarded.
    const c = unguarded(ctx) as unknown as Ctx;
    if (!path.startsWith("/") || path.startsWith("//")) throw new Error(`remote "${this.ns}": a path starts with a single "/"`);
    const headers = await this.headers(c);
    if (!headers) return null;
    const res = await this.request(`${this.baseUrl}${path}`, { method: "GET", headers: { ...headers, Accept: "application/json" } });
    if (res.status !== 200 && res.status !== 204) throw failed(`GET ${path} answered ${res.status}`);
    // Only an answer that is shown counts: a failure's fallback is the host's own.
    const sink = c[REMOTE_SINK];
    if (sink) noteCaching(sink, res.headers);
    if (res.status === 204) return null;
    let doc: unknown;
    try {
      doc = await res.json();
    } catch {
      throw failed(`GET ${path} answered something that isn't JSON`);
    }
    if (!isObj(doc) || !("root" in doc)) throw failed(`GET ${path} answered something that isn't a document`);
    const rewritten = new Rewriter(this.ns, typeof doc.path === "string" ? doc.path : path).document(doc);
    if (sink) {
      for (const [k, v] of Object.entries(rewritten.state)) if (!(k in sink.state)) sink.state[k] = v;
      for (const ch of rewritten.channels) if (!sink.channels.includes(ch)) sink.channels.push(ch);
    }
    return rewritten.root as SourceNode | null;
  }

  /** The headers of every request to the platform, or null when the visitor's app doesn't have its part. */
  private async headers(c: Ctx): Promise<Record<string, string> | null> {
    const client = c.client;
    const version = partVersion(this.host.catalog, this.options.part, client.catalog.version);
    if (version === undefined) return null;
    const out: Record<string, string> = { "Viewdat-Protocol": client.protocol, "Viewdat-Catalog": `${this.options.part}@${version}` };
    if (client.platform !== undefined) out["Viewdat-Platform"] = client.platform;
    if (client.appVersion !== undefined) out["Viewdat-App-Version"] = client.appVersion;
    if (client.locale !== undefined) out["Viewdat-Locale"] = client.locale;
    if (client.timezone !== undefined) out["Viewdat-Timezone"] = client.timezone;
    return { ...out, ...(await this.options.headers?.(c as unknown as C)) };
  }

  private async request(url: string, init: RequestInit): Promise<Response> {
    const ms = this.options.timeout ?? 10_000;
    try {
      return await (this.options.fetch ?? fetch)(url, { ...init, signal: AbortSignal.timeout(ms) });
    } catch (e) {
      throw failed(`${init.method} ${url} failed: ${(e as Error)?.message ?? e}`, e);
    }
  }

  /**
   * Forwards an event of this remote (`ns/event`) to the platform and answers with its ops, rewritten (sections §8.3).
   * Errors are thrown as the platform answered them.
   */
  async forward(
    ctx: C,
    req: { event: string; args?: Record<string, Json>; sealed?: string; state?: Record<string, Json>; sectionId?: string },
    idempotencyKey: string | undefined,
  ): Promise<Op[]> {
    const c = ctx as unknown as Ctx;
    const where = parseEnvelope(req.sectionId);
    const headers = await this.headers(c);
    if (!headers) throw new ViewdatError("unknown_event", { status: 400, message: `this app version doesn't have ${this.options.part}` });
    const prefix = `${this.ns}/`;
    const state: Record<string, Json> = {};
    for (const [k, v] of Object.entries(req.state ?? {})) if (k.startsWith(prefix)) state[k.slice(prefix.length)] = v;
    const body: Record<string, unknown> = { event: req.event.slice(prefix.length), state };
    if (req.sealed !== undefined) body.sealed = req.sealed;
    else if (req.args !== undefined) body.args = req.args;
    if (where.sectionId !== undefined) body.sectionId = where.sectionId;
    const res = await this.request(`${this.baseUrl}${where.path}`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json", ...(idempotencyKey ? { "Viewdat-Idempotency-Key": idempotencyKey } : {}) },
      body: JSON.stringify(body),
    });
    let answer: unknown;
    try {
      answer = await res.json();
    } catch {
      throw failed(`POST ${where.path} answered ${res.status} with something that isn't JSON`);
    }
    const rw = new Rewriter(this.ns, where.path);
    const ops = isObj(answer) && Array.isArray(answer.ops) ? (rw.ops(answer.ops) as Op[]) : undefined;
    if (res.ok) {
      if (!ops) throw failed(`POST ${where.path} answered without ops`);
      return ops;
    }
    const error = isObj(answer) && isObj(answer.error) ? answer.error : {};
    throw new ViewdatError(typeof error.code === "string" ? error.code : `http_${res.status}`, {
      status: res.status,
      message: typeof error.message === "string" ? error.message : `the platform answered ${res.status}`,
      ...(ops ? { ops: ops as SourceOp[] } : {}),
    });
  }

  /** Checks a forwarded batch's signature and rewrites it (sections §8.4): the host's channel and ops to publish. */
  async received(request: Request): Promise<{ channel: string; ops: SourceOp[] }> {
    const body = await request.text();
    const keys = this.options.publishKeys ?? [];
    if (!(await verifySignature(request.headers.get("viewdat-signature"), body, keys))) {
      throw new ViewdatError("invalid_signature", { status: 401, message: "the batch isn't signed with a key of this remote, or the signature is too old" });
    }
    let batch: unknown;
    try {
      batch = JSON.parse(body);
    } catch {
      throw invalid("the batch isn't JSON");
    }
    if (!isObj(batch) || typeof batch.channel !== "string" || !Array.isArray(batch.ops)) throw invalid("a batch is { channel, ops, path? }");
    const path = typeof batch.path === "string" ? batch.path : "/";
    parseEnvelope(path); // the same rules as an event's platform path
    return { channel: `${this.ns}/${batch.channel}`, ops: new Rewriter(this.ns, path).ops(batch.ops) as SourceOp[] };
  }
}

const failed = (message: string, cause?: unknown) => new ViewdatError("remote_failed", { status: 502, message, cause });

// ── Signatures (sections §8.4) ──────────────────────────────────────────────

const SIGNATURE_WINDOW_S = 300;
const enc = new TextEncoder();

async function hmac(secret: string, text: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(text)));
  return btoa(String.fromCharCode(...sig))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

/** `Viewdat-Signature` for a forwarded batch: `t=<unix seconds>,k=<kid>,v1=<base64url HMAC-SHA256 of "t.body">`. */
export async function signBatch(body: string, key: RemoteKey, now = Date.now()): Promise<string> {
  const t = Math.floor(now / 1000);
  return `t=${t},k=${key.kid},v1=${await hmac(key.secret, `${t}.${body}`)}`;
}

/** Whether `header` signs `body` with one of `keys`, within 300 seconds of now. */
export async function verifySignature(header: string | null, body: string, keys: readonly RemoteKey[], now = Date.now()): Promise<boolean> {
  if (!header) return false;
  const parts = Object.fromEntries(header.split(",").map((p) => p.trim().split("=", 2) as [string, string]));
  const t = Number(parts.t);
  const key = keys.find((k) => k.kid === parts.k);
  if (!key || !Number.isInteger(t) || Math.abs(now / 1000 - t) > SIGNATURE_WINDOW_S || typeof parts.v1 !== "string") return false;
  const want = await hmac(key.secret, `${t}.${body}`);
  return want.length === parts.v1.length && timingSafeEqual(want, parts.v1);
}

function timingSafeEqual(a: string, b: string): boolean {
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/** Whether a forward target takes `channel`: listed by name, or by a prefix ending in `*`. */
export function forwards(target: ForwardTarget, channel: string): boolean {
  if (!target.channels) return true;
  return target.channels.some((p) => (p.endsWith("*") ? channel.startsWith(p.slice(0, -1)) : p === channel));
}
