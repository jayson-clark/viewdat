/**
 * The CORS helper (http.md §9). Viewdat's CSRF defense (the `Viewdat-Protocol` header and a JSON content type)
 * holds exactly when CORS is strict, so the helper allows exact origins only and never reflects an unlisted one.
 */

export interface Cors {
  /** Exact origins as browsers send them: `scheme://host[:port]`, lower-case, no path, no default port. Never `*`. */
  origins: string[];
  /** Adds `Access-Control-Allow-Credentials: true`, for apps that authenticate with cookies. Default false. */
  credentials?: boolean;
  /** Extra request header names the app's own clients send (a tenant or API-key header). */
  headers?: string[];
}

const ALLOW_HEADERS = [
  "Content-Type",
  "Authorization",
  "Viewdat-Protocol",
  "Viewdat-Catalog",
  "Viewdat-Platform",
  "Viewdat-App-Version",
  "Viewdat-Locale",
  "Viewdat-Timezone",
  "Viewdat-Idempotency-Key",
  "If-None-Match",
  "Last-Event-ID",
];
const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

function checkOrigin(o: unknown): string {
  const bad = (why: string) => new Error(`cors.origins: ${JSON.stringify(o)} ${why}`);
  if (typeof o !== "string") throw bad("is not a string");
  if (o === "*" || o === "null") throw bad(`isn't allowed: list exact origins (an API that really is public and credential-free writes its own middleware)`);
  const m = /^(https?):\/\/([^/?#@:\s]+|\[[0-9a-f:.]+\])(?::(\d{1,5}))?$/.exec(o);
  if (!m) throw bad("must be an exact origin like https://app.example.com: a scheme, a host, an optional port, and no path or trailing slash");
  if (o !== o.toLowerCase()) throw bad("must be lower-case, as browsers send it");
  if (m[3] !== undefined && m[3] === (m[1] === "https" ? "443" : "80")) throw bad("spells out its scheme's default port, which a browser never sends");
  return o;
}

/** A configured CORS helper: `preflight` answers before routing, `decorate` adds headers to every other response. */
export class CorsPolicy {
  private readonly origins: Set<string>;
  private readonly credentials: boolean;
  private readonly allowHeaders: string;

  /** Throws on `*`, `null`, an empty list, an origin with a path or a default port, and a header name that isn't a token. */
  constructor(opts: Cors) {
    if (!opts || !Array.isArray(opts.origins) || opts.origins.length === 0) throw new Error("cors.origins must be a non-empty list of exact origins");
    this.origins = new Set(opts.origins.map(checkOrigin));
    this.credentials = opts.credentials === true;
    for (const h of opts.headers ?? [])
      if (typeof h !== "string" || !TOKEN.test(h)) throw new Error(`cors.headers: ${JSON.stringify(h)} isn't an HTTP header name`);
    this.allowHeaders = [...ALLOW_HEADERS, ...(opts.headers ?? [])].join(", ");
  }

  /** Whether `origin` (as a browser sends it) is one of the allowed origins. */
  allows(origin: string): boolean {
    return this.origins.has(origin);
  }

  /** The preflight response for an allowed origin's `OPTIONS` with `Access-Control-Request-Method`, else undefined (the app answers). */
  preflight(request: Request): Response | undefined {
    if (request.method !== "OPTIONS") return undefined;
    const origin = request.headers.get("origin");
    if (origin === null || !this.origins.has(origin) || !request.headers.has("access-control-request-method")) return undefined;
    const h = new Headers({
      Vary: "Origin",
      "Access-Control-Allow-Origin": origin,
      "Access-Control-Allow-Methods": "GET, HEAD, POST",
      "Access-Control-Allow-Headers": this.allowHeaders,
      "Access-Control-Max-Age": "600",
    });
    if (this.credentials) h.set("Access-Control-Allow-Credentials", "true");
    return new Response(null, { status: 204, headers: h });
  }

  /** Adds `Vary: Origin` to a response, and the allow headers when the request's origin is listed. */
  decorate(request: Request, response: Response): Response {
    const h = response.headers;
    const vary = h.get("vary");
    if (vary === null) h.set("Vary", "Origin");
    else if (!/(^|,)\s*(origin|\*)\s*(,|$)/i.test(vary)) h.set("Vary", `${vary}, Origin`);
    const origin = request.headers.get("origin");
    if (origin !== null && this.origins.has(origin)) {
      h.set("Access-Control-Allow-Origin", origin);
      h.set("Access-Control-Expose-Headers", "ETag, Viewdat-Protocol, Retry-After");
      if (this.credentials) h.set("Access-Control-Allow-Credentials", "true");
    }
    return response;
  }
}
