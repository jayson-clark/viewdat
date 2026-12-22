import { ViewdatError } from "./errors.js";

export interface Route<T> {
  pattern: string;
  re: RegExp;
  keys: string[];
  /** The last key is a rest segment (`:name*`), whose value is every remaining segment. */
  rest: boolean;
  /** Per segment, 0 for a literal, 1 for a parameter, 2 for a rest segment: the most specific pattern sorts first. */
  rank: number[];
  /** The pattern with its parameter names erased: two patterns of one shape match the same paths. */
  shape: string;
  value: T;
}

/** `text` as a regular expression that matches just it. */
const literal = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A rest segment: `:name*`, the last segment of a pattern. */
const REST = /^:([^/]+)\*$/;

export function compile<T>(pattern: string, value: T): Route<T> {
  if (!pattern.startsWith("/")) throw new Error(`route "${pattern}" must start with "/"`);
  const keys: string[] = [];
  const rank: number[] = [];
  const segs = pattern.replace(/(.)\/$/, "$1").split("/");
  let rest = false;
  let src = "";
  segs.forEach((seg, i) => {
    const r = REST.exec(seg);
    if (r) {
      if (i !== segs.length - 1) throw new Error(`route "${pattern}": a rest segment (${seg}) must be the last`);
      keys.push(r[1]!);
      rank.push(2);
      rest = true;
      // Zero or more segments: `/docs/:path*` matches `/docs` too.
      src += "(?:/(.+?))?";
      return;
    }
    if (i > 0) src += "/";
    if (seg.startsWith(":")) {
      keys.push(seg.slice(1));
      rank.push(1);
      src += "([^/]+)";
    } else {
      rank.push(0);
      src += literal(seg);
    }
  });
  const shape = segs.map((s) => (REST.test(s) ? ":*" : s.startsWith(":") ? ":" : s)).join("/");
  return { pattern, re: new RegExp(`^${src}/?$`), keys, rest, rank, shape, value };
}

/** Negative when `a` is more specific: segment by segment, a literal beats a parameter, which beats a rest segment. */
function specificity(a: number[], b: number[]): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i]! - b[i]!;
  return a.length - b.length;
}

/** Adds a route, keeping the list most-specific-first (http.md §1). Two patterns of the same shape are a startup error. */
export function add<T>(routes: Route<T>[], pattern: string, value: T): void {
  const route = compile(pattern, value);
  const twin = routes.find((r) => r.shape === route.shape);
  if (twin) throw new Error(`route "${pattern}" is registered twice (as "${twin.pattern}")`);
  let at = routes.length;
  while (at > 0 && specificity(route.rank, routes[at - 1]!.rank) < 0) at--;
  routes.splice(at, 0, route);
}

/**
 * Patterns are written decoded (`/café`), and a request may spell them with escapes. `%2F` never separates segments, and `%25` is
 * left for the parameter decoding: each escape is decoded exactly once.
 */
const decodeEscapes = (path: string): string =>
  path.replace(/(?:%(?!2[5Ff])[0-9A-Fa-f]{2})+/g, (m) => {
    try {
      return decodeURIComponent(m);
    } catch {
      return m; // not UTF-8: left for the parameter decoding to reject
    }
  });

export function match<T>(routes: Route<T>[], path: string): { value: T; params: Record<string, string> } | undefined {
  if (path.includes("%")) path = decodeEscapes(path);
  next: for (const r of routes) {
    const m = r.re.exec(path);
    if (!m) continue;
    const params: Record<string, string> = {};
    for (let i = 0; i < r.keys.length; i++) {
      const raw = m[i + 1] ?? "";
      const isRest = r.rest && i === r.keys.length - 1;
      try {
        if (!isRest) {
          params[r.keys[i]!] = decodeURIComponent(raw);
          continue;
        }
        // Each remaining segment decoded once and joined with "/". A segment that is empty or holds an encoded "/"
        // doesn't match, so two paths never give one value.
        const segs = raw === "" ? [] : raw.split("/").map((seg) => decodeURIComponent(seg));
        if (segs.some((seg) => seg === "" || seg.includes("/"))) continue next;
        params[r.keys[i]!] = segs.join("/");
      } catch {
        throw new ViewdatError("invalid_request", { status: 400, message: `the path parameter "${r.keys[i]}" isn't valid percent-encoding` });
      }
    }
    return { value: r.value, params };
  }
  return undefined;
}

// ── Channels (streaming §2) ─────────────────────────────────────────────────

export interface ChannelRoute<T> {
  pattern: string;
  re: RegExp;
  keys: string[];
  value: T;
}

/** Adds a channel pattern after the others: the first one that matches a name decides. */
export function addChannel<T>(routes: ChannelRoute<T>[], pattern: string, value: T): void {
  if (typeof pattern !== "string" || !pattern) throw new Error("channel pattern must be a non-empty string");
  if (routes.some((r) => r.pattern === pattern)) throw new Error(`channel "${pattern}" is registered twice`);
  const keys: string[] = [];
  const segs = pattern.split("/").map((seg, i, all) => {
    if (seg.startsWith(":") && seg.length > 1) {
      keys.push(seg.slice(1));
      return "([^/]+)";
    }
    if (seg === "*" && i === all.length - 1) {
      keys.push("*");
      return "(.+)";
    }
    return literal(seg);
  });
  routes.push({ pattern, re: new RegExp(`^${segs.join("/")}$`), keys, value });
}

/** The first pattern that matches `channel`, and what its `:param` and `*` segments hold, as written in the name. */
export function matchChannel<T>(routes: ChannelRoute<T>[], channel: string): { value: T; params: Record<string, string> } | undefined {
  for (const r of routes) {
    const m = r.re.exec(channel);
    if (m) return { value: r.value, params: Object.fromEntries(r.keys.map((k, i) => [k, m[i + 1]!])) };
  }
  return undefined;
}

/** Channel names are identifiers: non-empty, at most 256 characters (protocol §1). */
export const validChannel = (c: unknown): c is string => typeof c === "string" && c.length > 0 && c.length <= 256;
