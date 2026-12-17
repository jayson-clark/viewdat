import { useEffect, useRef, useState } from "react";
import type { Json } from "@viewdat/protocol";
import type { Diagnostic, View } from "@viewdat/client";
import { useClientFor, useViewdatContext } from "./context.js";

/*
 * App menu as data: the app's tabs or drawer come from an ordinary view, so a white-label shell or a generic
 * viewer can change its menu without a release. The view (any path the app chooses; usually `root: null`) carries
 * the menu in `meta.menu` and the badges in `meta.badges`, and a channel's `meta` op updates either live.
 * Caching, offline use, and refreshes are the view's. The app decides what the menu may contain and renders it
 * with its own components: only the configuration is data.
 */

/** How the shell shows the menu: a tab bar or a drawer. */
export type AppMenuKind = "tabs" | "drawer";

/** One menu entry. */
export interface AppMenuItem {
  /** Stable id: what `meta.badges` keys on. */
  readonly id: string;
  /** The path the item opens (a Viewdat view or an app route; the navigation adapter decides). */
  readonly path: string;
  /** Localized by the server, like any text. */
  readonly label: string;
  /** One of the app's `icons`; absent when the server named none or one the app doesn't allow. */
  readonly icon?: string;
  /** A count or short text from `meta.badges`, absent without one. */
  readonly badge?: number | string;
}

/** An app menu: its kind, its items, and the path to open first. */
export interface AppMenu {
  readonly kind: AppMenuKind;
  /** The path to open first. */
  readonly initial?: string;
  readonly items: readonly AppMenuItem[];
}

/** What the app accepts from the server's menu, and its built-in fallback. */
export interface AppMenuRules {
  /** The app's built-in menu: used until the view loads, and when the server's isn't usable. */
  fallback: AppMenu;
  /** The kinds the shell can render. Default: the fallback's kind only. */
  kinds?: readonly AppMenuKind[];
  /** The most items the shell shows. Default: 5. */
  maxItems?: number;
  /** The icon names the shell has. Default: none (icons are dropped). */
  icons?: readonly string[];
}

/** What `parseAppMenu` returns. */
export interface ParsedAppMenu {
  /** The server's menu as the rules allow it, or null when it isn't usable (then the app uses its fallback). */
  readonly menu: AppMenu | null;
  /** What was dropped, by path into `meta` (`menu.items[3].icon`, `menu.kind`, ...). */
  readonly ignored: readonly string[];
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isPath = (v: unknown): v is string => typeof v === "string" && v.startsWith("/") && !v.startsWith("//");

/** Reads a view's `meta` as the app menu under the app's rules. Pure: for tests and non-React shells. */
export function parseAppMenu(meta: Readonly<Record<string, Json>> | undefined, rules: AppMenuRules): ParsedAppMenu {
  const ignored: string[] = [];
  const nav = meta?.menu;
  if (!isObj(nav)) return { menu: null, ignored: nav === undefined ? [] : ["menu"] };
  const kinds = rules.kinds ?? [rules.fallback.kind];
  if (typeof nav.kind !== "string" || !kinds.includes(nav.kind as AppMenuKind)) return { menu: null, ignored: ["menu.kind"] };
  const max = rules.maxItems ?? 5;
  const icons = new Set(rules.icons ?? []);
  const badges = isObj(meta?.badges) ? meta.badges : {};
  const items: AppMenuItem[] = [];
  const ids = new Set<string>();
  const list = Array.isArray(nav.items) ? nav.items : [];
  if (!Array.isArray(nav.items)) ignored.push("menu.items");
  list.forEach((raw, i) => {
    const at = `menu.items[${i}]`;
    if (!isObj(raw) || typeof raw.id !== "string" || !raw.id || ids.has(raw.id) || !isPath(raw.path) || typeof raw.label !== "string") {
      ignored.push(at);
      return;
    }
    if (items.length >= max) {
      ignored.push(at);
      return;
    }
    ids.add(raw.id);
    let item: AppMenuItem = { id: raw.id, path: raw.path, label: raw.label };
    if (raw.icon !== undefined) {
      if (typeof raw.icon === "string" && icons.has(raw.icon)) item = { ...item, icon: raw.icon };
      else ignored.push(`${at}.icon`);
    }
    const badge = badges[raw.id];
    if (typeof badge === "number" || (typeof badge === "string" && badge !== "")) item = { ...item, badge };
    items.push(item);
  });
  if (!items.length) return { menu: null, ignored: [...ignored, "menu.items"] };
  let menu: AppMenu = { kind: nav.kind as AppMenuKind, items };
  if (nav.initial !== undefined) {
    if (isPath(nav.initial)) menu = { ...menu, initial: nav.initial };
    else ignored.push("menu.initial");
  }
  return { menu, ignored };
}

/** What `useAppMenu` returns: the menu to render and where it came from. */
export interface AppMenuState {
  /** The server's menu when it is usable, else the app's fallback. */
  readonly menu: AppMenu;
  /** `server`: from the view; `fallback`: loading, failed, or not usable. */
  readonly source: "server" | "fallback";
}

/**
 * The app's menu from the view at `path`, kept live (channels, refreshes) like any view, under the app's
 * rules. What the rules drop is reported once per change as `menu_ignored`. Render the result with the
 * shell's own tab bar or drawer; open items with the navigation adapter.
 */
export function useAppMenu(path: string, rules: AppMenuRules): AppMenuState {
  const client = useClientFor("useAppMenu");
  const { rt } = useViewdatContext();
  const rulesRef = useRef(rules);
  rulesRef.current = rules;
  const [state, setState] = useState<AppMenuState>(() => ({ menu: rules.fallback, source: "fallback" }));
  useEffect(() => {
    const view: View = client.openView(path, rt.host);
    let last = "";
    let reported = "";
    const read = () => {
      const store = view.getSnapshot().store;
      const meta = store?.getMeta();
      const key = JSON.stringify(meta ?? null);
      if (key === last) return;
      last = key;
      const { menu, ignored } = parseAppMenu(meta, rulesRef.current);
      const report = ignored.join(",");
      if (ignored.length && report !== reported) {
        const d: Diagnostic = { code: "menu_ignored", message: `app menu at ${path}: dropped ${ignored.join(", ")}`, detail: { path, ignored } };
        rt.diagnostic(d, path);
      }
      reported = report;
      setState(menu ? { menu, source: "server" } : { menu: rulesRef.current.fallback, source: "fallback" });
    };
    // `meta` ops commit to the store; a refresh may install another store: follow the view to the current one.
    let store: ReturnType<View["getSnapshot"]>["store"] = null;
    let storeOff: (() => void) | undefined;
    const sync = () => {
      const next = view.getSnapshot().store;
      if (next !== store) {
        storeOff?.();
        store = next;
        storeOff = store?.subscribe(read);
      }
      read();
    };
    const off = view.subscribe(sync);
    void view.load().then(sync, sync);
    return () => {
      off();
      storeOff?.();
      view.dispose();
    };
  }, [client, path, rt]);
  return state;
}
