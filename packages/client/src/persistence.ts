import type { Persistence } from "./persister.js";

export type { Persistence } from "./persister.js";

/** In-memory persistence: tests, SSR, or a session-long offline cache. */
export function memoryPersistence(): Persistence {
  const m = new Map<string, string>();
  return {
    get: async (k) => m.get(k) ?? null,
    set: async (k, v) => void m.set(k, v),
    delete: async (k) => void m.delete(k),
    keys: async () => [...m.keys()],
  };
}

/** Options for `webStoragePersistence`. */
export interface WebStoragePersistenceOptions {
  /** Largest entry written, in UTF-16 code units. Bigger documents aren't persisted. Default 512 KiB. */
  maxEntryChars?: number;
}

/**
 * `localStorage` persistence: one key per document, JSON. Blocked or missing storage reads as empty;
 * `set` rejects when the entry is over the cap or the storage is full, and the client reports it.
 */
export function webStoragePersistence(options: WebStoragePersistenceOptions = {}): Persistence {
  const max = options.maxEntryChars ?? 512 * 1024;
  const store = (): Storage | null => {
    try {
      return (globalThis as { localStorage?: Storage }).localStorage ?? null;
    } catch {
      return null; // access itself can throw (blocked storage)
    }
  };
  return {
    async get(k) {
      try {
        return store()?.getItem(k) ?? null;
      } catch {
        return null;
      }
    },
    async set(k, v) {
      if (v.length > max) throw new RangeError(`entry is ${v.length} chars, over the ${max} cap`);
      const s = store();
      if (!s) throw new Error("storage unavailable");
      s.setItem(k, v);
    },
    async delete(k) {
      try {
        store()?.removeItem(k);
      } catch {
        // blocked storage: nothing to remove
      }
    },
    async keys() {
      try {
        const s = store();
        const out: string[] = [];
        for (let i = 0; s && i < s.length; i++) out.push(s.key(i)!);
        return out;
      } catch {
        return [];
      }
    },
  };
}
