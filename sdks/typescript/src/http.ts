import { MEDIA_TYPE, PROTOCOL_VERSION } from "@viewdat/protocol";
import { COMPRESS_THRESHOLD, compress, pickEncoding } from "./compress.js";
import { ViewdatError } from "./errors.js";
import { ALL_DIMENSIONS, VARY_HEADER, type Dimension } from "./varies.js";

// ── Caching (http.md §7) ────────────────────────────────────────────────────

/** `Vary` and `Cache-Control` for a view. No `varies` means it varies on everything, including the user. */
export function cacheHeaders(varies: readonly Dimension[] | undefined, cache: string | undefined): { Vary: string; "Cache-Control": string } {
  const v = varies ?? ALL_DIMENSIONS;
  const vary = ["Accept", "Viewdat-Protocol", "Accept-Encoding"];
  for (const k of v) if (k !== "user") vary.push(VARY_HEADER[k]);
  const personal = v.includes("user");
  let cacheControl: string;
  if (!cache) cacheControl = personal ? "private, no-cache" : "no-cache";
  else if (personal) {
    // Personalized output is never shared-cacheable, whatever the view asked for.
    const rest = cache
      .split(",")
      .map((d) => d.trim())
      .filter((d) => d && !/^(public|private|s-maxage=.*)$/i.test(d));
    cacheControl = ["private", ...rest].join(", ");
  } else cacheControl = cache;
  return { Vary: vary.join(", "), "Cache-Control": cacheControl };
}

// ── Responses ───────────────────────────────────────────────────────────────

const utf8 = new TextEncoder();

/**
 * A complete response: `Content-Type` and `Viewdat-Protocol` set, the body compressed above the threshold when the
 * client takes it (brotli or gzip, http.md §8). `body` is the text or its UTF-8 bytes; a HEAD gets the headers alone.
 */
export async function respond(
  o: { compress: boolean },
  request: Request,
  status: number,
  body: string | Uint8Array<ArrayBuffer>,
  headers: Record<string, string>,
  type: string = MEDIA_TYPE,
): Promise<Response> {
  const h = new Headers(headers);
  h.set("Content-Type", type);
  h.set("Viewdat-Protocol", PROTOCOL_VERSION);
  if (request.method.toUpperCase() === "HEAD") return new Response(null, { status, headers: h });
  if (!o.compress || body.length <= COMPRESS_THRESHOLD / 3) return new Response(body, { status, headers: h });
  const bytes = typeof body === "string" ? utf8.encode(body) : body;
  const encoding = bytes.byteLength > COMPRESS_THRESHOLD ? pickEncoding(request.headers.get("accept-encoding"), bytes.byteLength) : undefined;
  if (!encoding) return new Response(bytes, { status, headers: h });
  h.set("Content-Encoding", encoding);
  return new Response((await compress(bytes, encoding)) as Uint8Array<ArrayBuffer>, { status, headers: h });
}

export const notFound = (request: Request): ViewdatError =>
  new ViewdatError("not_found", { status: 404, message: `no view at ${new URL(request.url).pathname}` });

export const methodNotAllowed = (method: string, allow: string): ViewdatError =>
  new ViewdatError("method_not_allowed", { status: 405, message: `${method} is not allowed`, headers: { Allow: allow } });
