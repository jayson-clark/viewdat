import { currentBreakpoint } from "@viewdat/catalog/internal";
import type { EnvKey, Env } from "./values.js";

/**
 * The client's environment (protocol §4.4): the facts `$env` references read, set by the platform package
 * (a resize, a rotation, a scheme change). Each fact notifies on its own, so a view re-resolves only the
 * references that read the fact that changed. `get()` returns a new object whenever a fact changes.
 */
export class EnvStore {
  private env: Env = Object.freeze({});
  private readonly all = new Set<() => void>();
  private readonly byKey = new Map<EnvKey, Set<() => void>>();

  constructor(private readonly breakpoints?: Readonly<Record<string, number>>) {}

  /** The current facts. A fact that is absent is unknown (`null` to a reference). */
  get = (): Env => this.env;

  /**
   * Sets facts; `undefined` (or `null`) forgets one. Listeners of the facts that changed run once, after all
   * of them are set.
   */
  set(facts: { [K in EnvKey]?: Env[K] | null }): void {
    const next: Record<string, unknown> = { ...this.env };
    const changed: EnvKey[] = [];
    for (const key of Object.keys(facts) as EnvKey[]) {
      const value = facts[key] ?? undefined;
      if (next[key] === value) continue;
      if (value === undefined) delete next[key];
      else next[key] = value;
      changed.push(key);
    }
    if (!changed.length) return;
    this.env = Object.freeze(next) as Env;
    const run = new Set<() => void>();
    for (const key of changed) for (const fn of this.byKey.get(key) ?? []) run.add(fn);
    for (const fn of this.all) run.add(fn);
    for (const fn of run) fn();
  }

  /**
   * Sets `breakpoint` (from the configured `breakpoints`, when there are any) and `orientation` from a
   * viewport size in px: `"landscape"` when it is wider than tall (§4.4).
   */
  setViewport(size: { width: number; height: number }): void {
    const facts: { breakpoint?: string; orientation?: "portrait" | "landscape" } = {};
    if (this.breakpoints && Number.isFinite(size.width)) facts.breakpoint = currentBreakpoint(this.breakpoints, size.width);
    if (Number.isFinite(size.width) && Number.isFinite(size.height)) facts.orientation = size.width > size.height ? "landscape" : "portrait";
    this.set(facts);
  }

  /** Calls `fn` when any fact changes, or only when `key` changes. */
  subscribe(fn: () => void, key?: EnvKey): () => void {
    if (key === undefined) {
      this.all.add(fn);
      return () => void this.all.delete(fn);
    }
    let set = this.byKey.get(key);
    if (!set) this.byKey.set(key, (set = new Set()));
    set.add(fn);
    return () => {
      set.delete(fn);
      if (!set.size && this.byKey.get(key) === set) this.byKey.delete(key);
    };
  }
}
