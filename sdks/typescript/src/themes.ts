/** The theme endpoint (http.md §10, protocol §15). */
import { PROTOCOL_VERSION, isThemeId } from "@viewdat/protocol";
import type { CatalogInfo, ThemeResource } from "@viewdat/catalog";
import { ViewdatError } from "./errors.js";
import { etagOf, matchesEtag } from "./etag.js";
import type { Mode } from "./encode.js";

export type { ThemeResource };

/**
 * Looks a theme up by id (protocol §15): the theme resource, or null for an id it doesn't know. The id is immutable
 * (a theme whose content changes gets a new id), and the answer may depend on nothing but the id: the response is
 * cached by id, and `ctx` is an anonymous request context (no user, no `Viewdat-*` headers read).
 */
export type ThemeResolver<Ctx> = (ctx: Ctx, id: string) => ThemeResource | null | undefined | Promise<ThemeResource | null | undefined>;

/** What the endpoint needs from the app. */
export interface ThemeHost<Ctx> {
  resolver(): ThemeResolver<Ctx> | undefined;
  info: CatalogInfo;
  mode: Mode;
  /** An anonymous context for this request (no `auth` call, no `Viewdat-*` headers parsed). */
  context(request: Request, url: URL): Promise<Ctx>;
  respond(request: Request, status: number, body: string, headers: Record<string, string>, head: boolean, type: string): Promise<Response>;
}

const CACHE_CONTROL = "public, max-age=31536000, immutable";

/** The id of `/_viewdat/themes/{id}` (undecoded), "" when there is none, or undefined for any other path under `/themes` (more than one segment). */
export function themesRoute(pathname: string, basePath: string): { id: string } | undefined {
  const base = `${basePath}/_viewdat/themes`;
  if (pathname === base) return { id: "" };
  if (!pathname.startsWith(`${base}/`)) return undefined;
  const id = pathname.slice(base.length + 1);
  return id.includes("/") ? undefined : { id };
}

const notFound = (request: Request) => new ViewdatError("not_found", { status: 404, message: `no view at ${new URL(request.url).pathname}` });

/** Serves `GET`/`HEAD` of a theme; the checks run in the order of http.md §10. `route` is undefined for a path with more segments. */
export async function handleTheme<Ctx>(host: ThemeHost<Ctx>, request: Request, method: string, route: { id: string } | undefined): Promise<Response> {
  const resolver = host.resolver();
  if (!resolver || !route || route.id === "") throw notFound(request);
  if (method !== "GET" && method !== "HEAD") {
    throw new ViewdatError("method_not_allowed", { status: 405, message: `${method} is not allowed`, headers: { Allow: "GET, HEAD" } });
  }
  let id: string | undefined;
  try {
    id = decodeURIComponent(route.id);
  } catch {
    /* not a valid escape: no theme has this id */
  }
  const unknown = () => new ViewdatError("unknown_theme", { status: 404, message: `no theme "${route.id}"` });
  if (id === undefined || !isThemeId(id)) throw unknown();
  const theme = await resolver(await host.context(request, new URL(request.url)), id);
  if (theme === null || theme === undefined) throw unknown();
  if (host.mode === "development") checkTheme(host.info, theme);

  const body = JSON.stringify(canonical(theme));
  const etag = etagOf(body);
  const headers = { "Cache-Control": CACHE_CONTROL, ETag: etag, Vary: "Accept-Encoding" };
  if (matchesEtag(request.headers.get("if-none-match"), etag))
    return new Response(null, { status: 304, headers: { ...headers, "Viewdat-Protocol": PROTOCOL_VERSION } });
  return host.respond(request, 200, body, headers, method === "HEAD", "application/json");
}

/** Canonical encoding (protocol §15.2): an empty `tokens`, `dark`, or `fonts` is omitted. */
function canonical(t: ThemeResource): ThemeResource {
  const out: ThemeResource = {};
  if (t.tokens && hasKeys(t.tokens)) out.tokens = t.tokens;
  if (t.dark && hasKeys(t.dark)) out.dark = t.dark;
  if (t.fonts && hasKeys(t.fonts)) out.fonts = t.fonts;
  return out;
}

const hasKeys = (o: object) => Object.keys(o).length > 0;
const HTTPS_URL = /^https:\/\/[^\s/]\S*$/;

/** Development (protocol §15.2): the groups and values must be the catalog's (whatever their `since`), and font files absolute `https:` URLs. */
function checkTheme(info: CatalogInfo, t: ThemeResource): void {
  const bad = (what: string) => new ViewdatError("invalid_output", { status: 500, message: `theme: ${what}` });
  const groups = info.json.tokens ?? {};
  for (const part of ["tokens", "dark"] as const) {
    for (const [group, values] of Object.entries(t[part] ?? {})) {
      const declared = Object.hasOwn(groups, group) ? groups[group] : undefined;
      if (group === "breakpoint") throw bad(`${part}.breakpoint: breakpoint widths are client configuration, not theme values (protocol §15.2)`);
      if (!declared) throw bad(`${part}.${group} is not a token group of ${info.name}`);
      for (const value in values)
        if (!Object.hasOwn(declared, value)) throw bad(`${part}.${group}.${value} is not a value of the ${group} group of ${info.name}`);
    }
  }
  for (const [name, font] of Object.entries(t.fonts ?? {})) {
    for (const [weight, url] of Object.entries(font.files ?? {})) {
      if (typeof url !== "string" || !HTTPS_URL.test(url)) throw bad(`fonts.${name}.files.${weight} must be an absolute https: URL`);
    }
  }
}
