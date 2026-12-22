import type { Document } from "@viewdat/protocol";
import type { ClientRuntime } from "./client.js";

/** A prefetched document (null: an empty view, protocol §2.1) and the ETag to revalidate it with. Views that opened it keep it current. */
export interface CacheEntry {
  document: Document | null;
  etag: string | undefined;
  /** A newer document exists but was loaded in parts: prefetch again. */
  outdated?: boolean;
}

/**
 * The documents `client.prefetch` loaded, for the scope they were requested in (`client.scope()`): the `size` most
 * recently used ones (a Map keeps insertion order; a hit moves the entry to the end).
 */
export class PrefetchCache {
  private readonly entries = new Map<string, CacheEntry>();
  private readonly inflight = new Map<string, Promise<void>>();

  constructor(
    private readonly client: ClientRuntime,
    private readonly size: number,
  ) {}

  private key(path: string): string {
    return this.client.scope() + path;
  }

  get(path: string): CacheEntry | undefined {
    const key = this.key(path);
    const e = this.entries.get(key);
    if (!e) return undefined;
    this.entries.delete(key);
    if (e.outdated) return undefined;
    this.entries.set(key, e);
    return e;
  }

  /** The load of `path` still in flight, if any. */
  loading(path: string): Promise<void> | undefined {
    return this.inflight.get(this.key(path));
  }

  /** Loads `path` unless it is cached or loading. Never rejects: a failure is a `prefetch_failed` diagnostic. */
  load(path: string): Promise<void> {
    if (this.get(path)) return Promise.resolve();
    const key = this.key(path);
    const joined = this.inflight.get(key);
    if (joined) return joined;
    const fail = (why: string) => this.client.diagnostic({ code: "prefetch_failed", message: `prefetch ${path}: ${why}` }, path);
    const p = this.client.transport.loadDocument(path, {}).then(
      (r) => {
        if (r.kind === "document" || r.kind === "empty") {
          // A `clear` meanwhile dropped this load: its answer is from before the change.
          if (this.inflight.get(key) === p) this.set(key, { document: r.kind === "document" ? r.document : null, etag: r.etag });
        } else if (r.kind !== "not_modified") fail(r.kind === "error" ? `HTTP ${r.status}` : r.message);
      },
      (e: unknown) => fail(`${(e as Error)?.message ?? e}`),
    );
    this.inflight.set(key, p);
    void p.then(() => this.inflight.get(key) === p && this.inflight.delete(key));
    return p;
  }

  /** Forgets everything, and what the loads in flight will bring. */
  clear(): void {
    this.entries.clear();
    this.inflight.clear();
  }

  private set(key: string, e: CacheEntry): void {
    this.entries.delete(key);
    this.entries.set(key, e);
    while (this.entries.size > this.size) this.entries.delete(this.entries.keys().next().value as string);
  }
}
