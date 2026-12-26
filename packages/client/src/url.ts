import { devBuild } from "./dev-build.js";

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

/**
 * True for a path of a view of this app: one that starts with a single `/` (not `//` or `/\\`, which leave it) and has
 * no control characters (browsers drop tabs and newlines, so `/<tab>/host` is `//host`).
 */
// biome-ignore lint/suspicious/noControlCharactersInRegex: refusing them is the point
export const isViewPath = (p: unknown): p is string => typeof p === "string" && /^\/(?![\\/])[^\0-\x1f\x7f]*$/.test(p);

/** True for a URL a web page can link to as is: `https:`, `http:`, `mailto:`, `tel:` (before the allowlist is asked). */
export const isLinkUrl = (u: unknown): u is string => typeof u === "string" && /^(https?:|mailto:|tel:)/i.test(u);

const SCHEME = /^[a-z][a-z0-9+.-]*:$/i;

/** Whether `raw` names its own scheme, read as URL parsers do: past leading spaces and control characters, and tabs and newlines. */
const hasScheme = (raw: string) => SCHEME_PREFIX.test(raw.replace(/^[\0-\x20]+/, "").replace(/[\t\n\r]/g, ""));

/**
 * `raw` as an absolute URL: as is, or relative to `baseUrl` (itself relative to the page, on the web).
 * A string with a scheme that does not parse is refused, never resolved relatively: some URL
 * polyfills throw on `javascript:...`, which would otherwise become `https://base/javascript:...`.
 */
function resolveUrl(raw: string, baseUrl: string): URL | null {
  try {
    if (hasScheme(raw)) return new URL(raw);
    const page = (globalThis as { location?: { href?: string } }).location?.href;
    // Joined here and not by `URL`: React Native's own appends every relative URL to the whole base.
    const [, scheme, host = "", path] = /^([a-z][a-z0-9+.-]*:)(\/\/[^/?#]*)?([^?#]*)/i.exec(new URL(baseUrl, page).href)!;
    const rel = raw.trim();
    if (rel.startsWith("//")) return new URL(scheme + rel);
    if (rel.startsWith("/")) return new URL(scheme + host + rel);
    return new URL(scheme! + host + (/^([?#]|$)/.test(rel) ? path : path!.replace(/[^/]*$/, "") || "/") + rel);
  } catch {
    return null;
  }
}

const DEFAULT_PORT: Readonly<Record<string, string>> = { "https:": "443", "http:": "80" };

/**
 * The parts of an absolute URL the allowlists compare, read here and not from `URL`: React Native's own `URL` takes
 * `www.example.com` for the host of `https://evil.com/@www.example.com`, and resolves no `..`. Null when a browser
 * could read the URL another way (a backslash, a space or control character, a dot segment left in the path).
 */
function partsOf(href: string): { protocol: string; host: string; port: string; path: string } | null {
  const [, scheme, authority = "", path] = /^([a-z][a-z0-9+.-]*:)(?:\/\/([^\\/?#]*))?([^?#]*)/i.exec(href) ?? [];
  const site = /^(?:[^@]*@)?(\[[^@[\]]*\]|[^:@[\]]*)(?::(\d*))?$/.exec(authority);
  if (!scheme || !site || /[\0-\x20\x7f\\]/.test(authority + path) || /(^|\/)(\.|%2e){1,2}(\/|$)/i.test(path!)) return null;
  const protocol = scheme.toLowerCase();
  const port = site[2] ?? "";
  return { protocol, host: site[1]!.toLowerCase(), port: port === DEFAULT_PORT[protocol] ? "" : port, path: path || "/" };
}

/** Whether `allow` lets the absolute `url` through. */
export function urlMatches(url: URL, allow: UrlAllowList): boolean {
  const u = partsOf(url.href);
  if (typeof allow === "function") {
    try {
      // The function reads `url`: it must say what the browser will.
      if (u && u.protocol in DEFAULT_PORT && (url.hostname.toLowerCase() !== u.host || url.pathname !== u.path)) return false;
      return (u !== null || !(url.protocol in DEFAULT_PORT)) && allow(url) === true;
    } catch {
      return false;
    }
  }
  for (const entry of allow) {
    if (SCHEME.test(entry)) {
      if (url.protocol.toLowerCase() === entry.toLowerCase()) return true;
      continue;
    }
    let e: ReturnType<typeof partsOf>;
    try {
      e = partsOf(new URL(entry).href);
    } catch {
      continue;
    }
    if (!u || !e || e.protocol !== u.protocol || e.host !== u.host || (e.port && e.port !== u.port)) continue;
    if (e.path === "/" || u.path === e.path || u.path.startsWith(e.path.endsWith("/") ? e.path : `${e.path}/`)) return true;
  }
  return false;
}

/**
 * What to hand the platform to open `raw`: an absolute URL as given, a relative one resolved against `baseUrl` (a
 * browser would resolve it against the page, and React Native can't open it). Null when `allow` doesn't let it be opened.
 */
export function urlToOpen(raw: string, baseUrl: string, allow: UrlAllowList = defaultAllowedUrls): string | null {
  const url = resolveUrl(raw, baseUrl);
  if (!url || !urlMatches(url, allow)) return null;
  return hasScheme(raw) ? raw : url.href;
}

/** Whether `allow` lets `raw` (relative URLs resolve against `baseUrl`) be opened. */
export function urlAllowed(raw: string, baseUrl: string, allow?: UrlAllowList): boolean {
  return urlToOpen(raw, baseUrl, allow) !== null;
}
