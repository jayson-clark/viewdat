import { devBuild } from "./env.js";

/**
 * Which URLs `openUrl` may open. A list entry is either a scheme
 * (`"https:"`, `"mailto:"`) matching every URL with it, or a URL (`"https://example.com/docs/"`)
 * matching the same scheme and host (and port, when the entry has one) under its path.
 * A function decides for itself.
 */
export type UrlAllowList = readonly string[] | ((url: URL) => boolean);

/** `allowUrls` default: `https:`, `mailto:`, `tel:`; in development also `http:` on localhost. */
export const DEFAULT_ALLOWED_URLS: readonly string[] = Object.freeze(["https:", "mailto:", "tel:"]);
const DEV_ALLOWED_URLS: readonly string[] = Object.freeze(["http://localhost", "http://127.0.0.1", "http://[::1]"]);

/** The list in effect when `allowUrls` is not set. */
export const defaultAllowedUrls: readonly string[] = devBuild ? Object.freeze([...DEFAULT_ALLOWED_URLS, ...DEV_ALLOWED_URLS]) : DEFAULT_ALLOWED_URLS;

const SCHEME_PREFIX = /^[a-z][a-z0-9+.-]*:/i;

/**
 * True when `navigate`'s `to` leaves the app: an absolute URL with a scheme (`https:`, `mailto:`,
 * `javascript:`, ...) or a protocol-relative one (`//host`). Leading spaces and control
 * characters and embedded tabs/newlines are ignored, as URL parsers do. Navigation adapters
 * should use the same test, so the client checks everything they would open externally.
 */
export function isExternalUrl(to: string): boolean {
  let i = 0;
  while (i < to.length && to.charCodeAt(i) <= 0x20) i++;
  const t = to.slice(i).replace(/[\t\n\r]/g, "");
  return SCHEME_PREFIX.test(t) || /^[\\/]{2}/.test(t);
}

/** True for a path of a view of this app: one that starts with a single `/` (not `//` or `/\\`, which leave it). */
export const isViewPath = (p: unknown): p is string => typeof p === "string" && /^\/(?![\\/])/.test(p);

/** True for a URL a web page can link to as is: `https:`, `http:`, `mailto:`, `tel:` (before the allowlist is asked). */
export const isLinkUrl = (u: unknown): u is string => typeof u === "string" && /^(https?:|mailto:|tel:)/i.test(u);

const SCHEME = /^[a-z][a-z0-9+.-]*:$/i;

/**
 * `raw` as an absolute URL: as is, or relative to `baseUrl` (itself relative to the page, on the web).
 * A string with a scheme that does not parse is refused, never resolved relatively: some URL
 * polyfills (React Native) throw on `javascript:...`, which would otherwise become `https://base/javascript:...`.
 */
function resolveUrl(raw: string, baseUrl: string): URL | null {
  try {
    return new URL(raw);
  } catch {
    if (SCHEME_PREFIX.test(raw.replace(/^[\0-\x20]+/, "").replace(/[\t\n\r]/g, ""))) return null;
  }
  try {
    const page = (globalThis as { location?: { href?: string } }).location?.href;
    return new URL(raw, new URL(baseUrl, page));
  } catch {
    return null;
  }
}

/** Whether `allow` lets `raw` (relative URLs resolve against `baseUrl`) be opened. */
export function urlAllowed(raw: string, baseUrl: string, allow: UrlAllowList = defaultAllowedUrls): boolean {
  const url = resolveUrl(raw, baseUrl);
  if (!url) return false;
  if (typeof allow === "function") {
    try {
      return allow(url) === true;
    } catch {
      return false;
    }
  }
  for (const entry of allow) {
    if (SCHEME.test(entry)) {
      if (url.protocol === entry.toLowerCase()) return true;
      continue;
    }
    let e: URL;
    try {
      e = new URL(entry);
    } catch {
      continue;
    }
    if (e.protocol !== url.protocol || e.hostname !== url.hostname) continue;
    if (e.port && e.port !== url.port) continue;
    const base = e.pathname.endsWith("/") ? e.pathname : `${e.pathname}/`;
    if (e.pathname === "/" || url.pathname === e.pathname || url.pathname.startsWith(base)) return true;
  }
  return false;
}
