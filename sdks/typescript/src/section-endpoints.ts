/** The section manifest and preview endpoints for editors (sections §6). */
import type { Json } from "@viewdat/protocol";
import type { Catalog } from "@viewdat/catalog";
import { toJSONSchema } from "zod";
import { readBody } from "./body.js";
import { Encoder, type Mode } from "./encode.js";
import { ViewdatError, type Logger } from "./errors.js";
import { expandDocument, expandOne, type ExpandEnv, type SectionDef } from "./expand.js";
import { jcs } from "./jcs.js";
import type { SectionRef, SourceDocument } from "./types.js";

/** The section manifest (sections §6.1). */
export interface SectionsManifest {
  sections: Record<string, { params: Record<string, unknown>; meta?: Record<string, Json> }>;
}

/** What the endpoints need from the app. */
export interface SectionEndpointHost {
  sections: ReadonlyMap<string, SectionDef>;
  catalog: Catalog<any, any, any>;
  mode: Mode;
  logger: Logger;
  maxBodyBytes: number;
  /** The `authorizePreview` authorize function; absent means the endpoints are off. */
  authorize: ((ctx: any) => boolean | Promise<boolean>) | undefined;
  validate(): boolean;
  /** Authenticates and builds the request's context. */
  context(request: Request, url: URL): Promise<{ ctx: unknown; env: ExpandEnv; client: { catalog: { name: string; version: number } } }>;
  respond(request: Request, status: number, body: string, headers: Record<string, string>, type: string): Promise<Response>;
  /** An encoder for a whole-document preview: `$src` in every mode, nothing sealed (sections §6.3). */
  previewEncoder(client: { catalog: { name: string; version: number } }): Encoder;
}

/** The section manifest (sections §6.1), every object's keys sorted. */
export function sectionsManifest(sections: ReadonlyMap<string, SectionDef>): SectionsManifest {
  const out: SectionsManifest["sections"] = {};
  for (const [name, def] of sections) {
    const params = def.params ? (toJSONSchema(def.params, { io: "input", unrepresentable: "any" }) as Record<string, unknown>) : { type: "object" };
    out[name] = def.meta ? { params, meta: def.meta } : { params };
  }
  return JSON.parse(jcs({ sections: out }));
}

/** `{}` for `/_viewdat/sections`, `{ name }` for `/_viewdat/sections/{name}/preview`, `{ name: "" }` for anything else under it, undefined elsewhere. */
export function sectionsRoute(pathname: string, basePath: string): { name?: string } | undefined {
  const base = `${basePath}/_viewdat/sections`;
  if (pathname === base) return {};
  if (!pathname.startsWith(`${base}/`)) return undefined;
  const m = /^([^/]+)\/preview$/.exec(pathname.slice(base.length + 1));
  if (m) {
    try {
      return { name: decodeURIComponent(m[1]!) };
    } catch {
      /* not a name: 404 below */
    }
  }
  return { name: "" };
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The checks every endpoint starts with, in the order of sections §6.2: disabled, method, authentication, `authorize`. */
async function admit(host: SectionEndpointHost, request: Request, method: string, want: string) {
  if (!host.authorize) throw new ViewdatError("not_found", { status: 404, message: `no view at ${new URL(request.url).pathname}` });
  if (method !== want) throw new ViewdatError("method_not_allowed", { status: 405, message: `${method} is not allowed`, headers: { Allow: want } });
  const c = await host.context(request, new URL(request.url));
  if (!(await host.authorize(c.ctx))) throw new ViewdatError("forbidden", { status: 403, message: "not allowed to use the section endpoints" });
  return c;
}

/** The envelope of an event request: `Viewdat-Protocol`, `Content-Type`, the size limit, and a JSON body. */
async function readEnvelope(host: SectionEndpointHost, request: Request, what: string): Promise<unknown> {
  if (!request.headers.get("viewdat-protocol"))
    throw new ViewdatError("missing_protocol", { status: 400, message: `${what} must send Viewdat-Protocol (CSRF protection)` });
  if (!/^application\/json\b/i.test(request.headers.get("content-type") ?? ""))
    throw new ViewdatError("unsupported_media_type", { status: 415, message: `${what} must be application/json` });
  try {
    return JSON.parse(await readBody(request, host.maxBodyBytes));
  } catch (e) {
    if (e instanceof ViewdatError) throw e;
    throw new ViewdatError("invalid_request", { status: 400, message: "the request body is not JSON" });
  }
}

const NO_STORE = { "Cache-Control": "no-store", Vary: "Accept-Encoding" };

export async function handleSections(host: SectionEndpointHost, request: Request, method: string, route: { name?: string }): Promise<Response> {
  // A path under `/sections/` that isn't a preview is 404 like any unknown path. Nothing about a section is revealed before `authorize` has passed.
  if (route.name === "") throw new ViewdatError("not_found", { status: 404, message: `no view at ${new URL(request.url).pathname}` });
  const { env, client } = await admit(host, request, method, route.name === undefined ? "GET" : "POST");
  const headers = NO_STORE;
  if (route.name === undefined) return host.respond(request, 200, JSON.stringify(sectionsManifest(host.sections)), headers, "application/json");

  const body = await readEnvelope(host, request, "section previews");
  const params = (body as { params?: unknown } | null)?.params;
  if (!isObject(body) || (params !== undefined && !isObject(params)))
    throw new ViewdatError("invalid_request", { status: 400, message: "expected { params?: object }" });
  const name = route.name;
  const def = host.sections.get(name);
  if (!def) throw new ViewdatError("not_found", { status: 404, message: `no section "${name}"` });
  if (def.params) {
    const r = def.params.safeParse(params ?? {});
    if (!r.success) {
      throw new ViewdatError("invalid_params", {
        status: 400,
        message: `invalid params: ${r.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ")}`,
      });
    }
  }
  // Rendered as a reference in a document served to this request. No fallback exists, so the section's own failure is a 500.
  const ref: SectionRef = { section: name };
  if (params !== undefined) ref.params = params as Record<string, Json>;
  const node = new Encoder({
    catalog: host.catalog,
    version: client.catalog.version,
    mode: host.mode,
    validate: host.validate(),
    logger: host.logger,
    sealing: { mode: "preview" },
  }).node(await expandOne(ref, env, undefined, 1));
  if (!node)
    throw new ViewdatError("upgrade_required", {
      status: 426,
      message: `section "${name}" isn't available at ${client.catalog.name}@${client.catalog.version}`,
    });
  return host.respond(request, 200, JSON.stringify({ node }), headers, "application/json");
}

/**
 * `POST {base}/_viewdat/preview` (sections §6.3): expands a whole source document as a view load would, with the request's
 * context, `$src` in every mode, and no sealing.
 */
export async function handlePreview(host: SectionEndpointHost, request: Request, method: string): Promise<Response> {
  const { env, client } = await admit(host, request, method, "POST");
  const body = await readEnvelope(host, request, "previews");
  const doc = isObject(body) ? body.document : undefined;
  const root = isObject(doc) && "root" in doc ? doc.root : undefined;
  if (
    !isObject(body) ||
    Object.keys(body).length !== 1 ||
    !isObject(doc) ||
    typeof doc.path !== "string" ||
    !doc.path.startsWith("/") ||
    (root !== null && (!isObject(root) || (typeof root.type !== "string" && typeof root.section !== "string")))
  ) {
    throw new ViewdatError("invalid_request", {
      status: 400,
      message: "expected { document: { path, root } } where path starts with / and root is a node, a section reference, or null",
    });
  }
  const document = host.previewEncoder(client).document(await expandDocument(doc as unknown as SourceDocument, { ...env, src: true }));
  return host.respond(request, 200, JSON.stringify({ document }), NO_STORE, "application/json");
}
