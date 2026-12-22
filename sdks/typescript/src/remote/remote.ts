/**
 * Remote sections (sections §8): a view of another Viewdat server (the platform), loaded server to server and shown
 * as a section of this one (the host). The platform's ids, state keys, events, and channels are put in the remote's
 * namespace on the way out, and its events and channel batches are forwarded back.
 */
import type { Json } from "@viewdat/protocol";
import { partVersion } from "@viewdat/catalog/runtime";
import type { ClientInfo } from "../client.js";
import { ViewdatError } from "../errors.js";
import { CONTENT_TYPE } from "../http.js";
import { validChannel } from "../routes.js";
import type { SourceNode, SourceOp } from "../types.js";
import { unguarded } from "../varies.js";
import { MAX_OPS, Rewriter, checkChannels, checkSize, failed, isObj, noSize } from "./rewrite.js";
import { verifySignature, type RemoteKey } from "./signature.js";
import { REMOTE_SINK, noteCaching, type RemoteSink } from "./sink.js";

/** A remote's namespace: `acme` puts the platform's ids, state keys, events, and channels under `acme/`. */
export const REMOTE_NAMESPACE = /^[a-z][a-z0-9-]*$/;

/** Options for `app.remote(ns, options)`. */
export interface RemoteOptions<C = any> {
  /** The platform's base URL, e.g. "https://menu.acme.com/ui". */
  baseUrl: string;
  /** The catalog part the platform's catalog is (catalog-format §4): the host sends the visitor's version of it. */
  part: string;
  /** Headers for every request to the platform, typically a short-lived token for the visitor (sections §8.5). */
  headers?: (ctx: C) => Record<string, string> | Promise<Record<string, string>>;
  /** Keys the platform signs forwarded channel batches with (sections §8.4). Without them, the publish endpoint refuses everything. */
  publishKeys?: readonly RemoteKey[];
  /** How long a request to the platform may take, in ms. Default 10,000 (`REMOTE_TIMEOUT_MS`). */
  timeout?: number;
  /** The fetch to use (tests, proxies). Default: the global fetch. */
  fetch?: typeof fetch;
}

interface RemoteHost {
  /** The host's catalog, for the part version (catalog-format §4). */
  catalog: { name: string; version: number; parts?: Record<string, Record<number, number>> };
}

/** What a remote reads from a request context. */
type RemoteCtx = { client: ClientInfo<any>; [REMOTE_SINK]?: RemoteSink };

/** A platform registered with `app.remote(ns, options)` (sections §8). */
export class Remote<C = any> {
  readonly baseUrl: string;
  /** @internal */
  constructor(
    readonly ns: string,
    private readonly options: RemoteOptions<C>,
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
    const c = unguarded(ctx) as unknown as RemoteCtx;
    if (!isPlatformPath(path)) throw new Error(`remote "${this.ns}": "${path}" isn't a platform path (sections §8.3)`);
    const headers = await this.headers(c);
    const sink = c[REMOTE_SINK];
    if (!headers) {
      // Another version of the app may have the part.
      sink?.varies.add("catalog");
      return null;
    }
    const res = await this.request(path, { method: "GET", headers: { ...headers, Accept: CONTENT_TYPE } });
    if (res.status !== 200 && res.status !== 204) {
      await res.body?.cancel();
      throw failed(`GET ${path} answered ${res.status}`);
    }
    // Only an answer that is shown counts: a failure's fallback is the host's own.
    if (res.status === 204) {
      if (sink) noteCaching(sink, res.headers, headers);
      return null;
    }
    const doc = await json(res, `GET ${path}`);
    if (!isObj(doc) || !("root" in doc)) throw failed(`GET ${path} answered something that isn't a document`);
    // Events post to the path the platform says the view is at, which must be a platform path too.
    const at = typeof doc.path === "string" ? doc.path : path;
    if (!isPlatformPath(at)) throw failed(`GET ${path} answered a document whose path "${at}" isn't a platform path`);
    const size = noSize();
    const rewritten = new Rewriter(this.ns, at).document(doc, size);
    if (doc.root !== null && rewritten.root === null) throw failed(`GET ${path} answered a document whose root isn't a node`);
    if (sink) {
      // Checked before anything is kept: a view that is too much leaves the page's other sections their room.
      const total = { nodes: sink.size.nodes + size.nodes, bytes: sink.size.bytes + size.bytes };
      const channels = new Set([...sink.channels, ...rewritten.channels]);
      checkSize(total);
      checkChannels(channels);
      sink.size = total;
      sink.channels = channels;
      noteCaching(sink, res.headers, headers);
      for (const k in rewritten.state) if (!(k in sink.state)) sink.state[k] = rewritten.state[k]!;
    }
    return rewritten.root;
  }

  /** The headers of every request to the platform, or null when the visitor's app doesn't have its part. */
  private async headers(c: RemoteCtx): Promise<Record<string, string> | null> {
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

  /** A request to platform path `path`. Redirects aren't followed: the visitor's token stays with the platform. */
  private async request(path: string, init: RequestInit): Promise<Response> {
    const url = this.baseUrl + path;
    try {
      return await (this.options.fetch ?? fetch)(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(this.options.timeout ?? REMOTE_TIMEOUT_MS) });
    } catch (e) {
      throw failed(`${init.method} ${path} failed: ${(e as Error)?.message ?? e}`, e);
    }
  }

  /**
   * Forwards an event of this remote (`ns/event`) to the platform and answers with its ops, rewritten (sections §8.3).
   * Errors are thrown as the platform answered them, with a status that says nothing about the host itself
   * (`errorStatus`). A `401` refuses the host's credentials, which is the host's failure (`502 remote_failed`).
   * @internal
   */
  async forward(
    ctx: C,
    req: { event: string; args?: Record<string, Json>; sealed?: string; state?: Record<string, Json>; sectionId?: string },
    idempotencyKey: string | undefined,
  ): Promise<SourceOp[]> {
    const c = ctx as unknown as RemoteCtx;
    const where = splitSectionId(req.sectionId);
    const headers = await this.headers(c);
    if (!headers)
      throw new ViewdatError("unknown_event", {
        status: 400,
        message: `event "${req.event}": this app version doesn't have the catalog part "${this.options.part}"`,
      });
    const prefix = `${this.ns}/`;
    const state: Record<string, Json> = {};
    for (const k in req.state) if (k.startsWith(prefix)) state[k.slice(prefix.length)] = req.state[k]!;
    const body: Record<string, unknown> = { event: req.event.slice(prefix.length), state };
    if (req.sealed !== undefined) body.sealed = req.sealed;
    else if (req.args !== undefined) body.args = req.args;
    if (where.sectionId !== undefined) body.sectionId = where.sectionId;
    const res = await this.request(where.path, {
      method: "POST",
      headers: {
        ...headers,
        Accept: CONTENT_TYPE,
        "Content-Type": "application/json",
        ...(idempotencyKey ? { "Viewdat-Idempotency-Key": idempotencyKey } : {}),
      },
      body: JSON.stringify(body),
    });
    if (res.status === 401) {
      await res.body?.cancel();
      throw failed(`POST ${where.path}: the platform refused the host's credentials (401)`);
    }
    // Some runtimes answer a redirect that isn't followed with status 0.
    if (res.status < 200 || (res.status >= 300 && res.status < 400)) {
      await res.body?.cancel();
      throw failed(`POST ${where.path} answered a redirect (${res.status}), which isn't followed`);
    }
    const answer = await json(res, `POST ${where.path} (${res.status})`);
    const list = isObj(answer) && Array.isArray(answer.ops) ? answer.ops : undefined;
    const rw = new Rewriter(this.ns, where.path);
    if (res.ok) {
      if (!list) throw failed(`POST ${where.path} answered without ops`);
      return rw.batch(list);
    }
    // The platform's error is answered as it is: malformed ops of it are left out.
    let ops = list?.slice(0, MAX_OPS).flatMap((o) => {
      try {
        return rw.ops([o]);
      } catch {
        return [];
      }
    });
    if (ops) {
      try {
        ops = rw.fits(ops);
      } catch {
        ops = [];
      }
    }
    const error = isObj(answer) && isObj(answer.error) ? answer.error : {};
    throw new ViewdatError(typeof error.code === "string" ? error.code : `http_${res.status}`, {
      status: errorStatus(res.status),
      message: typeof error.message === "string" ? error.message : `the platform answered ${res.status}`,
      ...(ops ? { ops } : {}),
    });
  }

  /**
   * Checks a forwarded batch's signature and rewrites it (sections §8.4): the host's channel and ops to publish.
   * @internal
   */
  async receiveBatch(signature: string | null, body: string): Promise<{ channel: string; ops: SourceOp[] }> {
    if (!(await verifySignature(signature, body, this.options.publishKeys ?? []))) {
      throw new ViewdatError("invalid_signature", { status: 401, message: "the batch isn't signed with a key of this remote, or the signature is too old" });
    }
    let batch: unknown;
    try {
      batch = JSON.parse(body);
    } catch {
      throw invalid("the batch isn't JSON");
    }
    if (!isObj(batch) || typeof batch.channel !== "string" || !Array.isArray(batch.ops)) throw invalid("a batch is { channel, ops, path? }");
    const channel = `${this.ns}/${batch.channel}`;
    if (!validChannel(channel)) throw invalid(`the channel "${channel}" is longer than 256 characters`);
    const path = batch.path === undefined ? "/" : batch.path;
    if (typeof path !== "string" || !isPlatformPath(path)) throw invalid(`"${path}" isn't a platform path (sections §8.3)`);
    try {
      return { channel, ops: new Rewriter(this.ns, path).batch(batch.ops) };
    } catch (e) {
      throw invalid(`the batch's ops: ${(e as Error).message}`);
    }
  }
}

/**
 * The status an event's error is answered with. Those about the event itself are the platform's; any other `4xx` is
 * `422`, since a client takes some of them to be about the host (`403` its session, `426` the app's version); the rest is `502`.
 */
function errorStatus(status: number): number {
  if ([400, 404, 409, 422, 429, 503].includes(status)) return status;
  return status >= 400 && status < 500 ? 422 : 502;
}

/** How long a request to a platform may take by default, in ms. */
const REMOTE_TIMEOUT_MS = 10_000;

/** A platform answer's JSON body, or `remote_failed`. */
async function json(res: Response, what: string): Promise<unknown> {
  const bytes = await body(res, what);
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw failed(`${what} answered something that isn't JSON`);
  }
}

/** The largest platform answer read: 16 MiB, as in the other SDKs. */
const MAX_ANSWER_BYTES = 16 * 1024 * 1024;

/** A platform answer's body, read only up to `MAX_ANSWER_BYTES` (after decompression). */
async function body(res: Response, what: string): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = res.body?.getReader();
  try {
    for (let r = await reader?.read(); r && !r.done; r = await reader!.read()) {
      size += r.value.length;
      if (size > MAX_ANSWER_BYTES) break;
      chunks.push(r.value);
    }
  } catch {
    throw failed(`${what}: the answer broke off`);
  }
  if (size > MAX_ANSWER_BYTES) {
    void reader!.cancel().catch(() => {});
    throw failed(`${what}: the answer is larger than ${MAX_ANSWER_BYTES} bytes`);
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}

// ── Platform paths (sections §8.3) ──────────────────────────────────────────

/** In UTF-8 bytes. A platform path is copied into every action of its view. */
const MAX_PATH = 2048;
const utf8 = new TextEncoder();

/**
 * Whether `path` is a platform path (sections §8.3): it has at most 2,048 bytes, starts with a single `/`, holds
 * no `#`, `\\`, or control character, and no segment of it is `.` or `..`, percent-encoded or not, so the host's requests never leave the
 * platform's base URL.
 */
export function isPlatformPath(path: string): boolean {
  if (path.length > MAX_PATH || utf8.encode(path).length > MAX_PATH) return false;
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what it refuses.
  if (!path.startsWith("/") || path.startsWith("//") || /[\\#\u0000-\u001f\u007f]/.test(path)) return false;
  const q = path.indexOf("?");
  let decoded: string;
  try {
    decoded = decodeURIComponent(q < 0 ? path : path.slice(0, q));
  } catch {
    return false;
  }
  return !decoded.split(/[/\\]/).some((s) => s === "." || s === "..");
}

/** Splits the `sectionId` of a forwarded event into the platform path and the platform's own sectionId (sections §8.3). */
export function splitSectionId(sectionId: string | undefined): { path: string; sectionId?: string } {
  if (typeof sectionId !== "string") throw invalid("a remote event carries its platform path in sectionId, and this one has none");
  const hash = sectionId.indexOf("#");
  const path = hash < 0 ? sectionId : sectionId.slice(0, hash);
  if (!isPlatformPath(path)) throw invalid(`"${path}" isn't a platform path (sections §8.3)`);
  return hash < 0 ? { path } : { path, sectionId: sectionId.slice(hash + 1) };
}

const invalid = (message: string) => new ViewdatError("invalid_request", { status: 400, message });
