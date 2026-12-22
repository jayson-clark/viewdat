import type { ClientRuntime } from "./client.js";
import type { ViewStore } from "./store.js";
import { isViewPath } from "./url.js";

/** How long after a view is shown its prefetch hints wait, so its own images and requests go first. */
const DELAY_MS = 1000;
/** The most paths one document's `meta.prefetch` prefetches. */
const MAX_PATHS = 8;

/**
 * Prefetches the paths a view's document names in `meta.prefetch` (the views it most likely leads to), a moment after
 * it is shown and one at a time, into the client's prefetch cache. A hidden view waits until it is shown again.
 * Nothing is fetched when the cache is off (`cache.size` 0), or the device asks to save data.
 */
export class PrefetchHints {
  private timer: unknown = null;
  /** The paths not asked for yet. */
  private paths: readonly string[] = [];
  private stopped = false;

  constructor(private readonly client: ClientRuntime) {}

  /** Takes the hints of a document the view now shows, instead of the last one's. */
  replace(store: ViewStore, visible: boolean): void {
    this.pause();
    this.paths = this.client.prefetched && !savesData() ? hintedPaths(store.getMeta().prefetch, store.getPath()) : [];
    if (visible) this.start();
  }

  /** The view is visible: fetches what is left after the delay. */
  start(): void {
    const paths = this.paths;
    if (!paths.length || this.timer !== null) return;
    this.timer = this.client.scheduler.setTimeout(async () => {
      this.timer = null;
      this.paths = [];
      for (const path of paths) {
        if (this.stopped) return;
        await this.client.prefetch(path);
      }
    }, DELAY_MS);
  }

  /** The view is hidden: hints not yet sent wait for `start`. */
  pause(): void {
    if (this.timer !== null) this.client.scheduler.clearTimeout(this.timer);
    this.timer = null;
  }

  /** The view closed. */
  stop(): void {
    this.stopped = true;
    this.pause();
  }
}

/** The view paths in a `meta.prefetch` value, without `self`, duplicates, and anything that isn't a view path. */
function hintedPaths(value: unknown, self: string): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const p of value) {
    if (!isViewPath(p) || p === self || out.includes(p)) continue;
    out.push(p);
    if (out.length === MAX_PATHS) break;
  }
  return out;
}

/** Whether the device asks apps to use less data (`navigator.connection.saveData`, where the platform has it). */
const savesData = (): boolean => (globalThis as { navigator?: { connection?: { saveData?: boolean } } }).navigator?.connection?.saveData === true;
