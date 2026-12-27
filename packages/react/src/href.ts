import type { Action } from "@viewdat/protocol";
import { isLinkUrl, isViewPath } from "@viewdat/client/internal";
import type { Runtime } from "./runtime.js";

/**
 * The URL an action goes to, for a real link on the web: an `openUrl` the app's allowlist permits, or a `navigate` to
 * a path, as the app's router spells it. Undefined for every other action, a relative `openUrl` included: what it opens
 * depends on the client's `baseUrl` and the page, which a server render may not know, so it stays a press.
 */
export function actionHref(action: Action | { do: string; [param: string]: unknown } | undefined, rt: Runtime): string | undefined {
  const a = action as { do: string; url?: unknown; to?: unknown } | undefined;
  if (a?.do === "openUrl") return isLinkUrl(a.url) && rt.allowsUrl(a.url) ? a.url : undefined;
  if (a?.do !== "navigate" || !isViewPath(a.to)) return undefined;
  return rt.navigation?.href?.(a.to) ?? a.to;
}
