import type { ThemeResource } from "@viewdat/catalog/runtime";
import type { Scheduler } from "./dispatcher.js";
import type { ClientRuntime } from "./client.js";
import type { ViewStore } from "./store.js";
import { isSnapshot, type Snapshot } from "./snapshot.js";
import { setKey } from "./values.js";

/**
 * Where offline documents are kept (protocol §10). Values are opaque strings: the client does the
 * JSON. Adapters: `memoryPersistence` and `webStoragePersistence` from `@viewdat/client/persistence`,
 * `asyncStoragePersistence` from `@viewdat/react-native`. `set` may reject (storage full, entry too
 * large); the client reports a `persist_failed` diagnostic and carries on.
 */
export interface Persistence {
  /** The stored value, or `null` when there is none. */
  get(key: string): Promise<string | null>;
  /** Stores `value` under `key`. May reject (storage full, entry too large). */
  set(key: string, value: string): Promise<void>;
  /** Removes `key`; a missing key is not an error. */
  delete(key: string): Promise<void>;
  /** Every key in the store (the client filters to its own, which start with `viewdat:`). */
  keys(): Promise<readonly string[]>;
}

const PREFIX = "viewdat:";
/** Themes are public and shared by every user: their keys can't collide with a document's (`%` is always escaped in an identity). */
const THEME = "%theme:";
/** Keys from before they named the server and catalog (`viewdat:identity:locale:path`, `viewdat:%theme:id`): never read again. */
const OLD_KEY = /^viewdat:(?!@)(%theme:|[^:]*:[^:]+:)/;

/**
 * What the persister writes for a view: its document (`null` for an empty view, protocol §2.1) and the ETag it was
 * served with, while the document is still exactly what was served (so a revalidation can be answered `304`).
 */
type Entry = Pick<Snapshot, "document" | "etag">;
const DEBOUNCE_MS = 500;

type Browser = {
  addEventListener?: (t: string, f: () => void) => void;
  document?: { addEventListener?: (t: string, f: () => void) => void; visibilityState?: string };
};

/**
 * Reads and writes offline documents. Entries are namespaced by the server and catalog, so that clients sharing a
 * storage (a vendor's in another app's page) keep apart, then by the app's `identity()` (e.g. the
 * user id) and the locale, the way the in-memory document cache is. A document is written only while the
 * scope it was requested in (`ClientRuntime.scope`) is still the current one.
 */
export class Persister {
  private pending = new Map<string, { timer: unknown; path: string; locale: string; doc: () => Entry | null }>();
  private waiters = new Set<() => void>();
  private inflight = new Set<Promise<void>>();
  /** Keys whose last write failed and was reported: no repeat report until one succeeds. */
  private failing = new Set<string>();
  /** Bumped by `clear()`: writes started before it are dropped. */
  private cleared = 0;
  private listening = false;
  private unloadListening = false;

  constructor(
    private readonly store: Persistence,
    /** What this client's keys start with. */
    private readonly prefix: string,
    private readonly scope: () => string,
    private readonly locale: () => string,
    private readonly catalogId: string,
    private readonly sched: Scheduler,
    private readonly report: (message: string) => void,
    private readonly onPersist?: (snapshot: Snapshot) => void | Promise<void>,
  ) {
    // Best effort: what stays is only storage in use, and the next start tries again.
    this.deleteKeys((k) => OLD_KEY.test(k)).catch(() => {});
  }

  private async deleteKeys(which: (key: string) => boolean): Promise<void> {
    const keys = await this.store.keys();
    await Promise.all(keys.filter(which).map((k) => this.store.delete(k)));
  }

  /** The key of `path` in `scope`, without the scope's leading count of clears. */
  private key(scope: string, path: string): string {
    return this.prefix + scope.slice(scope.indexOf(":") + 1) + path;
  }

  /** The persisted snapshot of `path` (protocol §10.1): entries are snapshots without their theme, which is stored once by id. */
  async load(path: string, scope: string): Promise<Snapshot | null> {
    const key = this.key(scope, path);
    try {
      const raw = await this.store.get(key);
      const e: unknown = raw ? JSON.parse(raw) : null;
      if (isSnapshot(e) && e.catalog === this.catalogId && e.path === path) return e;
      // A copy from another catalog version (or an older format) is never loadable again: drop it.
      if (raw) this.remove(key);
    } catch (err) {
      this.report(`read failed: ${(err as Error)?.message ?? err}`);
    }
    return null;
  }

  /**
   * Keeps `path` persisted while `store`'s document has `options.offline`: saves after every change
   * (debounced), and drops the entry when the document isn't (or stops being) offline: a stale entry
   * from an earlier version of the view is deleted once, when watching starts. `owner` returns the
   * scope the store's document was requested in: nothing is written once that or the current scope is another
   * one (the user or locale changed, or saved copies were cleared). `etag` is read at each write: the served ETag while the store is unchanged since it was served, else
   * undefined. `pending` lists the `pending` keys of outstanding events: whoever opens the copy isn't waiting for them, so it
   * has them false. The returned function stops watching and writes what is pending.
   */
  watch(store: ViewStore, path: string, owner: () => string, etag: () => string | undefined, pending: () => Iterable<string> = () => []): () => void {
    const scope = owner();
    const key = this.key(scope, path);
    const current = () => owner() === scope && this.scope() === scope;
    // An entry may exist from before: the first check that finds the document not offline deletes it.
    let saved = true;
    const save = () => {
      if (!current()) return;
      if (store.getOptions()?.offline) {
        // A copy holds only what the server confirmed: wait for pending previews to end (protocol §7.3.2).
        if (store.hasPreviews()) return;
        saved = true;
        this.schedule(key, path, () => {
          if (!current()) return null;
          const tag = etag();
          const document = store.toDocument();
          for (const k of pending()) if (document.state) setKey(document.state, k, false);
          return tag ? { document, etag: tag } : { document };
        });
      } else if (saved) {
        saved = false;
        this.remove(key);
      }
    };
    save();
    const off = store.subscribe(save);
    return () => {
      off();
      this.flush(key);
    };
  }

  /** Persists an empty view with its ETag (protocol §2.1): opening it offline shows nothing, and a later load can be answered `304`. */
  saveEmpty(path: string, scope: string, etag: string | undefined): void {
    const entry: Entry = { document: null, etag };
    if (this.scope() === scope) this.schedule(this.key(scope, path), path, () => (this.scope() === scope ? entry : null));
  }

  /** A persisted theme (ids are immutable, so there is nothing to revalidate). */
  async loadTheme(id: string): Promise<ThemeResource | null> {
    try {
      const raw = await this.store.get(this.prefix + THEME + id);
      const t = raw ? (JSON.parse(raw) as ThemeResource) : null;
      return typeof t === "object" && t !== null ? t : null;
    } catch (err) {
      this.report(`read failed: ${(err as Error)?.message ?? err}`);
      return null;
    }
  }

  saveTheme(id: string, theme: ThemeResource): void {
    const key = this.prefix + THEME + id;
    const gen = this.cleared;
    this.run(
      async () => {
        if (gen === this.cleared) await this.store.set(key, JSON.stringify(theme));
      },
      "write failed",
      key,
    );
  }

  /** Calls `fn` when the runtime reports connectivity (the `online` event). */
  online(fn: () => void): () => void {
    if (!this.listening) {
      this.listening = true;
      (globalThis as Browser).addEventListener?.("online", () => this.waiters.forEach((f) => f()));
    }
    this.waiters.add(fn);
    return () => this.waiters.delete(fn);
  }

  /** Writes every pending change now; resolves when all writes have settled. */
  async flushAll(): Promise<void> {
    for (const key of [...this.pending.keys()]) this.flush(key);
    await Promise.all(this.inflight);
  }

  /** Drops every document and theme this client's server and catalog persisted (all identities and locales), and pending writes. */
  async clear(): Promise<void> {
    this.cleared++;
    for (const p of this.pending.values()) this.sched.clearTimeout(p.timer);
    this.pending.clear();
    try {
      await Promise.all(this.inflight); // a write already underway would land after the listing
      await this.deleteKeys((k) => k.startsWith(this.prefix) || OLD_KEY.test(k));
      this.failing.clear();
    } catch (err) {
      this.report(`clear failed: ${(err as Error)?.message ?? err}`);
    }
  }

  private schedule(key: string, path: string, doc: () => Entry | null): void {
    this.listenForUnload();
    const prev = this.pending.get(key);
    if (prev) this.sched.clearTimeout(prev.timer);
    this.pending.set(key, { timer: this.sched.setTimeout(() => this.write(key), DEBOUNCE_MS), path, locale: this.locale(), doc });
  }

  private flush(key: string): void {
    const p = this.pending.get(key);
    if (p) {
      this.sched.clearTimeout(p.timer);
      this.write(key);
    }
  }

  private remove(key: string): void {
    const p = this.pending.get(key);
    if (p) this.sched.clearTimeout(p.timer);
    this.pending.delete(key);
    this.run(() => this.store.delete(key), `delete failed`);
  }

  private write(key: string): void {
    const p = this.pending.get(key);
    if (!p) return;
    this.pending.delete(key);
    const gen = this.cleared;
    this.run(
      async () => {
        const entry = p.doc();
        if (!entry) return;
        const snapshot: Snapshot = { path: p.path, ...entry, catalog: this.catalogId, locale: p.locale };
        await this.store.set(key, JSON.stringify(snapshot));
        this.failing.delete(key);
        // Not awaited: the app's work (downloading images, say) mustn't hold up `flushAll` on page hide, or `clear`.
        if (this.onPersist && gen === this.cleared) void this.notify(this.onPersist, snapshot);
      },
      "write failed",
      key,
    );
  }

  private async notify(onPersist: (snapshot: Snapshot) => void | Promise<void>, snapshot: Snapshot): Promise<void> {
    try {
      await onPersist(snapshot);
    } catch (err) {
      this.report(`onPersist failed: ${(err as Error)?.message ?? err}`);
    }
  }

  /** Runs `fn` now, tracking it; a failure is reported (for a write, once per key until one succeeds). */
  private run(fn: () => Promise<void>, what: string, key?: string): void {
    const task: Promise<void> = new Promise<void>((ok) => ok(fn())).catch((err) => {
      if (key !== undefined) {
        if (this.failing.has(key)) return;
        this.failing.add(key);
      }
      this.report(`${what}: ${(err as Error)?.message ?? err}`);
    });
    this.inflight.add(task);
    void task.then(() => this.inflight.delete(task));
  }

  /** A page that is hidden or going away may never run its debounce timers: write now. */
  private listenForUnload(): void {
    if (this.unloadListening) return;
    this.unloadListening = true;
    const g = globalThis as Browser;
    g.addEventListener?.("pagehide", () => void this.flushAll());
    g.document?.addEventListener?.("visibilitychange", () => {
      if (g.document?.visibilityState === "hidden") void this.flushAll();
    });
  }
}

/** The client's persister: namespaced by its server, catalog and scope, versioned by the catalog. */
export function createPersister(client: ClientRuntime, locale: () => string): Persister {
  const { options, catalogId } = client;
  // `@` is escaped in an identity, so no old key starts the same.
  const server = encodeURIComponent(options.baseUrl.replace(/\/+$/, ""));
  const catalog = encodeURIComponent(catalogId.slice(0, catalogId.lastIndexOf("@")));
  return new Persister(
    options.persistence!,
    `${PREFIX}@${server}:${catalog}:`,
    client.scope,
    locale,
    catalogId,
    client.scheduler,
    (msg) => client.diagnostic({ code: "persist_failed", message: `persistence: ${msg}` }),
    options.onPersist,
  );
}
