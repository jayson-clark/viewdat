import type { Document, Node } from "@viewdat/protocol";
import type { UrlAllowList } from "@viewdat/client";
import { isLinkUrl, isViewPath, urlAllowed } from "@viewdat/client/internal";
import type { ViewdatRegistry } from "@viewdat/react";

/** Whether a server-rendered page needs the client, and why (`needsClient`). */
export interface ClientNeed {
  needed: boolean;
  /** What needs it, one entry per kind (`"/root/children/0 (Button): on.press is a server action"`), at most 10. */
  reasons: string[];
}

const MAX_REASONS = 10;

/**
 * Whether a page rendered from `document` needs the client to work, or is complete as HTML. It needs one for live
 * updates (`channels`, `refreshOnFocus`), state (`$state` references and bindings), `$env` references other than
 * `breakpoint` (which CSS handles), events and actions other than `navigate` and `openUrl` the component renders as
 * links (`staticBehavior`), `appear`/`disappear`, a component whose markup needs a script, and progressive parts
 * still to come. Pass the `allowUrls` the client uses, if it sets one.
 */
export function needsClient(document: Document, registry: ViewdatRegistry<any>, options: { allowUrls?: UrlAllowList } = {}): ClientNeed {
  const reasons: string[] = [];
  const add = (r: string) => {
    if (reasons.length < MAX_REASONS) reasons.push(r);
  };
  if (document.channels?.length) add(`channels: ${document.channels.join(", ")}`);
  if (document.options?.refreshOnFocus) add("options.refreshOnFocus");
  if (document.deferred?.length) add("deferred parts still to come");
  const linkable = (action: unknown): boolean => {
    const a = action as { do?: unknown; url?: unknown; to?: unknown } | null;
    if (a?.do === "openUrl") return isLinkUrl(a.url) && urlAllowed(a.url, ".", options.allowUrls);
    return a?.do === "navigate" && isViewPath(a.to);
  };
  /** Scans a prop value: references, and actions (objects with `do`) that aren't links of a linking prop. */
  const scan = (v: unknown, where: string, links: boolean): void => {
    if (Array.isArray(v)) {
      v.forEach((x, i) => scan(x, `${where}/${i}`, links));
      return;
    }
    if (typeof v !== "object" || v === null) return;
    const o = v as Record<string, unknown>;
    if ("$literal" in o) return;
    if (typeof o.$state === "string") {
      add(`${where}: reads state ${o.$state}`);
      return;
    }
    if (typeof o.$env === "string") {
      if (o.$env !== "breakpoint") add(`${where}: reads $env.${o.$env}`);
      return;
    }
    if (typeof o.do === "string") {
      if (!(links && linkable(o))) add(`${where}: a ${o.do} action`);
      return;
    }
    for (const k in o) scan(o[k], `${where}/${k}`, links);
  };
  const visit = (node: Node | undefined, at: string): void => {
    if (!node || reasons.length >= MAX_REASONS) return;
    const entry = registry.get(node.type);
    if (!entry) {
      visit(node.fallback, `${at}/fallback`);
      return;
    }
    const here = `${at} (${node.type})`;
    const links = new Set(entry.staticBehavior.links ?? []);
    if (entry.staticBehavior.needsScript) add(`${here}: the component needs a script`);
    scan(node.visible, `${here}.visible`, false);
    for (const k in node.props) scan(node.props[k], `${here}.props.${k}`, links.has(k));
    for (const ev in node.on) {
      const action = node.on[ev];
      if (ev === "appear" || ev === "disappear") add(`${here}: on.${ev}`);
      else if (!(links.has(ev) && linkable(action))) add(`${here}: on.${ev} is ${actionKind(action)}`);
    }
    node.children?.forEach((c, i) => visit(c, `${at}/children/${i}`));
    for (const s in node.slots) node.slots[s]!.forEach((c, i) => visit(c, `${at}/slots/${s}/${i}`));
  };
  visit(document.root ?? undefined, "/root");
  return { needed: reasons.length > 0, reasons };
}

/** "a server action", or "an action" for one without a kind. */
function actionKind(action: unknown): string {
  const kind = (action as { do?: unknown } | null)?.do;
  return typeof kind === "string" ? `a ${kind} action` : "an action";
}
