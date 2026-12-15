import { useEffect } from "react";
import { useDiagnostic } from "@viewdat/react/internal";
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
  if (typeof allow === "function") {
    try {
      return allow(url) === true;
    } catch {
      return false;
    }
  }
  for (const entry of allow) {
    if (/^[a-z][a-z0-9+.-]*:$/i.test(entry)) {
      if (url.protocol === entry.toLowerCase()) return true;
      continue;
    }
    let e: URL;
    try {
      e = new URL(entry);
    } catch {
      continue;
    }
    if (e.protocol !== url.protocol || e.hostname !== url.hostname || (e.port && e.port !== url.port)) continue;
    const base = e.pathname.endsWith("/") ? e.pathname : `${e.pathname}/`;
    if (e.pathname === "/" || url.pathname === e.pathname || url.pathname.startsWith(base)) return true;
  }
  return false;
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
