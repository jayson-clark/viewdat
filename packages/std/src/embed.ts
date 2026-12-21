import { useEffect } from "react";
import { urlMatches, useDiagnostic } from "@viewdat/react/internal";
import type { EmbedAllowList } from "./types.js";

/**
 * Whether `allow` lets `Embed` show `raw`: an absolute `https:` or `http:` URL that an entry allows (its scheme, or
 * its scheme and host, its port if it has one, and a path under its own), the same rules as the client's URL allowlist.
 */
export function embedAllowed(raw: unknown, allow: EmbedAllowList | undefined): boolean {
  if (typeof raw !== "string" || !allow) return false;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return false;
  return urlMatches(url, allow);
}

/** Whether an `Embed` may show `url`; when it may not, reports `url_blocked` (once per URL) so the app can see why it is empty. */
export function useEmbedAllowed(url: unknown, allow: EmbedAllowList | undefined): boolean {
  const allowed = embedAllowed(url, allow);
  const report = useDiagnostic();
  useEffect(() => {
    if (allowed) return;
    const shown = typeof url === "string" ? JSON.stringify(url.slice(0, 200)) : String(url);
    report({ code: "url_blocked", message: `Embed of ${shown} blocked: not in the registry's embeds`, detail: { url, component: "Embed" } });
  }, [allowed, url, report]);
  return allowed;
}
