import type { ComponentType } from "react";
import type { Json } from "@viewdat/protocol";
import type { ThemeResource } from "@viewdat/catalog/runtime";
import type { AppActionContext, Diagnostic, Env, NavigateRequest, UrlAllowList, ViewHost } from "@viewdat/client";
import { urlAllowed, type ClientRuntime, type EnvStore } from "@viewdat/client/internal";
import type { Animator } from "./animation.js";
import type { ViewdatPlatform } from "./platform.js";
import type { AppActions, DiagnosticHandler, NavigationAdapter, PresentedKind, ViewdatRegistry } from "./types.js";

declare const process: { env: { NODE_ENV?: string } };

/** True in development builds: the literal `process.env.NODE_ENV` that bundlers replace (false when unreplaced and `process` is missing). */
export const devBuild = (() => {
  try {
    return process.env.NODE_ENV !== "production";
  } catch {
    return false;
  }
})();

export interface PresentedEntry {
  key: number;
  path: string;
  presentation: PresentedKind;
}

/** Views presented as modal/sheet by the provider's presentation layer. */
export class PresentationStack {
  private entries: readonly PresentedEntry[] = [];
  private listeners = new Set<() => void>();
  private nextKey = 1;

  getSnapshot = (): readonly PresentedEntry[] => this.entries;
  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };
  get size(): number {
    return this.entries.length;
  }
  push(path: string, presentation: PresentedKind): void {
    this.set([...this.entries, { key: this.nextKey++, path, presentation }]);
  }
  /** Replaces the top entry's path (a `replace` navigation inside a presented view). The entry keeps its key, so its presenter stays mounted. */
  replaceTop(path: string, presentation?: PresentedKind): void {
    const top = this.entries[this.entries.length - 1];
    if (!top) return;
    this.set([...this.entries.slice(0, -1), { key: top.key, path, presentation: presentation ?? top.presentation }]);
  }
  pop(): void {
    if (this.entries.length) this.set(this.entries.slice(0, -1));
  }
  /** Dismisses the entry with `key` and everything above it. */
  dismiss(key: number): void {
    const i = this.entries.findIndex((e) => e.key === key);
    if (i >= 0) this.set(this.entries.slice(0, i));
  }
  clear(): void {
    if (this.entries.length) this.set([]);
  }
  private set(next: readonly PresentedEntry[]) {
    this.entries = next;
    for (const fn of [...this.listeners]) fn();
  }
}

/**
 * The provider's stable runtime. Props that may change every render
 * (callbacks, adapters) are written into fields and read at call time, so the
 * context value never changes because of them.
 */
export class Runtime {
  client: ClientRuntime | null = null;
  /** `ViewdatView`, set by the provider, for nested views (`NestedView`) to render without importing it. */
  View: ComponentType<{ path: string }> | null = null;
  registry!: ViewdatRegistry<any>;
  actions: AppActions | undefined;
  navigation: NavigationAdapter | undefined;
  onDiagnostic: DiagnosticHandler | undefined;
  animator: Animator | undefined;
  /** Fixed at creation, like `animator`. */
  platform: ViewdatPlatform | undefined;
  /** The environment server rendering and hydration use for `$env` references (fixed at creation). */
  initialEnv: Env | undefined;
  /** The URL allowlist where there is no client (fixed at creation). */
  allowUrls: UrlAllowList | undefined;
  /** The provider's `theme` and `breakpoints` (fixed at creation), for the development hydration check. */
  setup: { theme?: unknown; breakpoints?: Readonly<Record<string, number>> | undefined } = {};
  /** The environment without a client. */
  ownEnv!: EnvStore;
  /** Theme ids whose ignored overrides were reported, and resources whose fonts were checked. */
  readonly reportedThemes = new Set<string>();
  readonly checkedThemes = new WeakSet<ThemeResource>();
  readonly presented = new PresentationStack();

  /** Whether the app's allowlist lets `url` be opened or loaded. */
  allowsUrl(url: string): boolean {
    return this.client ? this.client.allowsUrl(url) : urlAllowed(url, ".", this.allowUrls);
  }

  get env(): EnvStore {
    return this.client?.env ?? this.ownEnv;
  }

  get validate(): boolean {
    return this.client ? this.client.validate : devBuild;
  }

  /** What every view and view uses for navigation and app actions. */
  readonly host: ViewHost = {
    navigate: (req) => this.navigate(req),
    back: () => this.back(),
    openUrl: (url) => this.openUrl(url),
    hasAppAction: (name) => this.actions !== undefined && Object.hasOwn(this.actions, name),
    runAppAction: (name: string, params: Record<string, Json>, ctx: AppActionContext) => this.actions![name]!(params, ctx),
  };

  navigate(req: NavigateRequest): void | Promise<void> {
    const nav = this.requireNav("navigate");
    const p = req.presentation;
    if (p === "modal" || p === "sheet") {
      if (nav.presents?.includes(p)) return nav.navigate(req);
      if (nav.Presenter) {
        if (req.replace && this.presented.size) this.presented.replaceTop(req.to, p);
        else this.presented.push(req.to, p);
        return;
      }
      // No presentation support: fall back to push (§7.2).
      const { presentation: _, ...push } = req;
      return nav.navigate(push);
    }
    if (this.presented.size) {
      if (req.replace) {
        this.presented.replaceTop(req.to);
        return;
      }
      this.presented.clear();
    }
    return nav.navigate(req);
  }

  back(): void | Promise<void> {
    if (this.presented.size) {
      this.presented.pop();
      return;
    }
    return this.requireNav("back").back();
  }

  openUrl(url: string): void | Promise<void> {
    return this.requireNav("openUrl").openUrl(url);
  }

  diagnostic(d: Diagnostic, path?: string): void {
    if (this.onDiagnostic) this.onDiagnostic(path ? { ...d, path } : d);
    else if (this.client) this.client.diagnostic(d, path);
    else if (devBuild) console.warn(`[viewdat] ${d.code}: ${d.message}`);
  }

  private requireNav(what: string): NavigationAdapter {
    if (!this.navigation) {
      const message = `${what}: no navigation adapter (pass \`navigation\` to <ViewdatProvider>)`;
      this.diagnostic({ code: "no_navigation", message });
      throw new Error(message);
    }
    return this.navigation;
  }
}
