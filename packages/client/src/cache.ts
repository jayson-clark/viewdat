import type { Document } from "@viewdat/protocol";

/** A prefetched document (null: an empty view, protocol §2.1) and the ETag to revalidate it with. Views that opened it keep it current. */
export interface CacheEntry {
  document: Document | null;
  etag: string | undefined;
  /** A newer document exists but was loaded in parts: prefetch again. */
  outdated?: boolean;
}

/** A small LRU (a Map keeps insertion order; a hit moves the entry to the end). */
export class DocCache {
  private map = new Map<string, CacheEntry>();
  constructor(private readonly size: number) {}

  get(key: string): CacheEntry | undefined {
    const e = this.map.get(key);
    if (!e) return undefined;
    this.map.delete(key);
    if (e.outdated) return undefined;
    this.map.set(key, e);
    return e;
  }
  set(key: string, e: CacheEntry): void {
    this.map.delete(key);
    this.map.set(key, e);
    while (this.map.size > this.size) this.map.delete(this.map.keys().next().value as string);
  }
  clear(): void {
    this.map.clear();
  }
}
