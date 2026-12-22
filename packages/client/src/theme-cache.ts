import type { ThemeResource } from "@viewdat/catalog/runtime";

/**
 * The client's themes (protocol §15.3): in memory by id for the life of the client, one fetch per id in flight
 * at a time (shared by every view). The fetching code is its own chunk, loaded with the first theme id.
 * A failure isn't cached.
 */
export class ThemeCache {
  /** The themes that have arrived. One that came with the page is put here directly. */
  readonly ready = new Map<string, ThemeResource>();
  private readonly inflight = new Map<string, Promise<ThemeResource | null>>();

  constructor(private readonly fetchTheme: (id: string) => Promise<ThemeResource | null>) {}

  /** The theme if it has arrived. */
  get(id: string): ThemeResource | undefined {
    return this.ready.get(id);
  }

  /** The theme, fetching it unless cached; null when it couldn't be had (`theme_failed` was reported). */
  load(id: string): Promise<ThemeResource | null> {
    const hit = this.ready.get(id);
    if (hit) return Promise.resolve(hit);
    let p = this.inflight.get(id);
    if (!p) {
      p = this.fetchTheme(id).then(
        (t) => {
          if (t) this.ready.set(id, t);
          return t;
        },
        () => null,
      );
      this.inflight.set(id, p);
      void p.then(() => this.inflight.delete(id));
    }
    return p;
  }
}
