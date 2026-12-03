import { ViewdatError } from "./errors.js";

export interface Route<T> {
  pattern: string;
  re: RegExp;
  keys: string[];
  value: T;
}

export function compile<T>(pattern: string, value: T): Route<T> {
  if (!pattern.startsWith("/")) throw new Error(`route "${pattern}" must start with "/"`);
  const keys: string[] = [];
  const src = pattern
    .split("/")
    .map((seg) => {
      if (seg.startsWith(":")) {
        keys.push(seg.slice(1));
        return "([^/]+)";
      }
      return seg.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    })
    .join("/");
  return { pattern, re: new RegExp(`^${src}/?$`), keys, value };
}

const shape = (pattern: string): string[] =>
  pattern
    .replace(/\/$/, "")
    .split("/")
    .map((s) => (s.startsWith(":") ? ":" : s));

/** Adds a route, keeping the list most-specific-first: segment by segment, a literal beats a `:param`. Two patterns of the same shape are a startup error. */
export function add<T>(routes: Route<T>[], pattern: string, value: T): void {
  const route = compile(pattern, value);
  const mine = shape(pattern);
  let at = routes.length;
  for (let i = 0; i < routes.length; i++) {
    const other = shape(routes[i]!.pattern);
    if (other.length !== mine.length) continue;
    let order = 0;
    for (let j = 0; j < mine.length && order === 0; j++) {
      if (mine[j] === other[j]) continue;
      order = mine[j] === ":" ? 1 : other[j] === ":" ? -1 : 0;
    }
    if (order === 0 && mine.every((s, j) => s === other[j])) throw new Error(`route "${pattern}" is registered twice (as "${routes[i]!.pattern}")`);
    if (order < 0 && at > i) at = i;
  }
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
  for (const r of routes) {
    const m = r.re.exec(path);
    if (!m) continue;
    const params: Record<string, string> = {};
    for (let i = 0; i < r.keys.length; i++) {
      try {
        params[r.keys[i]!] = decodeURIComponent(m[i + 1]!);
      } catch {
        throw new ViewdatError("invalid_request", { status: 400, message: `the path parameter "${r.keys[i]}" isn't valid percent-encoding` });
      }
    }
    return { value: r.value, params };
  }
  return undefined;
}
