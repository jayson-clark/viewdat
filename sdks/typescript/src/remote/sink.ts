/** What a request's remote sections add to the response (sections §8.1): state, channels, and limits on its caching. */
import type { Json } from "@viewdat/protocol";
import type { SourceOp } from "../types.js";
import { HEADER_DIMENSION, type Dimension } from "../varies.js";
import { checkChannels, checkSize, noSize, type RewrittenDocument, type Size } from "./rewrite.js";

/** Collected on the request context while sections render; merged into the response once they have. */
export interface RemoteSink {
  /** State and channels not yet in the response: taken by `withSinkOps`/`withSink`. */
  state: Record<string, Json>;
  channels: Set<string>;
  noStore: boolean;
  /** The smallest `max-age` of the platform answers; 0 for `no-cache` or none. Undefined until one was loaded. */
  maxAge: number | undefined;
  varies: Set<Dimension>;
  /** What the platform answers loaded so far come to. */
  size: Size;
}

/** The request context's sink, set only in apps with remotes (shared by the copies each section's context is made from). */
export const REMOTE_SINK = Symbol("viewdat.remoteSink");

export const newSink = (): RemoteSink => ({
  state: {},
  channels: new Set(),
  noStore: false,
  maxAge: undefined,
  varies: new Set(),
  size: noSize(),
});

/** Whether a sink holds anything for the response's caching. */
export const sinkUsed = (s: RemoteSink | undefined): s is RemoteSink => s !== undefined && (s.maxAge !== undefined || s.noStore || s.varies.size > 0);

/** Whether a platform answer in the sink was for one visitor only. */
export const sinkPersonal = (s: RemoteSink): boolean => s.noStore || s.varies.has("user");

/** Adds a platform view's state and channels. One that is too much for the page is refused, and takes no room of the page's other sections. */
export function addDocument(sink: RemoteSink, doc: RewrittenDocument): void {
  const size = { nodes: sink.size.nodes + doc.size.nodes, bytes: sink.size.bytes + doc.size.bytes };
  const channels = new Set([...sink.channels, ...doc.channels]);
  checkSize(size);
  checkChannels(channels);
  sink.size = size;
  sink.channels = channels;
  for (const k in doc.state) if (!(k in sink.state)) sink.state[k] = doc.state[k]!;
}

/** Takes the state and channels a sink holds, so each goes into the response once. */
function takeSink(s: RemoteSink): { state: Record<string, Json>; channels: string[] } {
  const taken = { state: s.state, channels: [...s.channels] };
  s.state = {};
  s.channels = new Set();
  return taken;
}

/**
 * Appends what a sink holds to the ops of an event answer, published batch, or deferred part: its state, then its
 * channels. `ops` itself is returned when there is nothing to add.
 */
export function withSinkOps(ops: SourceOp[], s: RemoteSink | undefined): SourceOp[] {
  if (!s || (!s.channels.size && !hasKeys(s.state))) return ops;
  const { state, channels } = takeSink(s);
  const out = [...ops];
  if (hasKeys(state)) out.push({ op: "setState", values: state } as SourceOp);
  for (const channel of channels) out.push({ op: "subscribe", channel } as SourceOp);
  return out;
}

/** Merges a sink's state and channels into a document (the document's own keys win). */
export function withSink<D extends { state?: Record<string, any>; channels?: string[] }>(doc: D, s: RemoteSink | undefined): D {
  if (!s || (!s.channels.size && !hasKeys(s.state))) return doc;
  const { state, channels } = takeSink(s);
  const out = { ...doc };
  if (hasKeys(state)) out.state = { ...state, ...doc.state };
  const own = doc.channels ?? [];
  const added = channels.filter((c) => !own.includes(c));
  if (added.length) out.channels = [...own, ...added];
  return out;
}

const hasKeys = (o: object): boolean => {
  for (const _ in o) return true;
  return false;
};

/** Folds a platform answer's caching into the sink: no more shareable than the platform's answer to the headers `sent`. */
export function noteCaching(sink: RemoteSink, headers: Headers, sent: Record<string, string>): void {
  const custom = new Set(Object.keys(sent).map((h) => h.toLowerCase()));
  // Every response of the host's varies on the protocol itself.
  custom.delete("viewdat-protocol");
  const cc = (headers.get("cache-control") ?? "").toLowerCase();
  const directives = cc.split(",").map((d) => d.trim().split("=")[0]);
  if (directives.includes("no-store")) sink.noStore = true;
  if (directives.includes("private")) sink.varies.add("user");
  const m = /(?:^|,)\s*max-age=(\d+)/.exec(cc);
  const age = directives.includes("no-cache") || !m ? 0 : Number(m[1]);
  sink.maxAge = sink.maxAge === undefined ? age : Math.min(sink.maxAge, age);
  for (const h of (headers.get("vary") ?? "").split(",")) {
    const name = h.trim().toLowerCase();
    const d = HEADER_DIMENSION.get(name);
    if (d) sink.varies.add(d);
    // Nothing the host could name covers it: no cache may share the response.
    else if (name === "*") sink.noStore = true;
    else if (custom.has(name)) sink.varies.add("user");
  }
}

/** The host's `Cache-Control` value after its remote sections (sections §8.1). */
export function mergedCache(cache: string | undefined, sink: RemoteSink): string | undefined {
  if (sink.noStore) return "no-store";
  // Without an answer (the visitor's app doesn't have the part), there is nothing to cap it by.
  if (!cache || sink.maxAge === undefined) return cache;
  const limit = sink.maxAge;
  if (limit === 0) return undefined; // the platform's answer is revalidated every time: so is the host's
  return cache.replace(/\b(s-maxage|max-age)=(\d+)/gi, (_, k: string, n: string) => `${k}=${Math.min(Number(n), limit)}`);
}
