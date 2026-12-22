/** The section manifest and preview endpoints for editors (sections §6). */
import type { Json } from "@viewdat/protocol";
import { toJSONSchema } from "zod";
import { readJson } from "./body.js";
import { ViewdatError } from "./errors.js";
import { expandDocument, expandOne, type SectionDef } from "./expand.js";
import { methodNotAllowed, notFound } from "./http.js";
import { jcs } from "./jcs.js";
import type { Pipeline } from "./pipeline.js";
import type { SectionRef, SourceDocument } from "./types.js";
import { isObject, issuesText } from "./util.js";

/** The section manifest (sections §6.1). */
export interface SectionsManifest {
  sections: Record<string, { params: Record<string, unknown>; meta?: Record<string, Json> }>;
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

/** The checks every endpoint starts with, in the order of sections §6.2: disabled, method, authentication, `authorize`. */
async function admit(pipeline: Pipeline, request: Request, method: string, want: string) {
  const authorize = pipeline.app.opts.authorizePreview;
  if (!authorize) throw notFound(request);
  if (method !== want) throw methodNotAllowed(method, want);
  const scope = await pipeline.context(request);
  if (!(await authorize(scope.ctx))) throw new ViewdatError("forbidden", { status: 403, message: "not allowed to use the section endpoints" });
  return scope;
}

const NO_STORE = { "Cache-Control": "no-store", Vary: "Accept-Encoding" };

export async function handleSections(pipeline: Pipeline, request: Request, method: string, route: { name?: string }): Promise<Response> {
  // A path under `/sections/` that isn't a preview is 404 like any unknown path. Nothing about a section is revealed before `authorize` has passed.
  if (route.name === "") throw notFound(request);
  const { app } = pipeline;
  const { ctx, env, encoder } = await admit(pipeline, request, method, route.name === undefined ? "GET" : "POST");
  if (route.name === undefined) return pipeline.respond(request, 200, JSON.stringify(sectionsManifest(app.sections)), NO_STORE, "application/json");

  const body = await readJson(request, app.maxBodyBytes, "section previews");
  const params = (body as { params?: unknown } | null)?.params;
  if (!isObject(body) || (params !== undefined && !isObject(params)))
    throw new ViewdatError("invalid_request", { status: 400, message: "expected { params?: object }" });
  const name = route.name;
  const def = app.sections.get(name);
  if (!def) throw new ViewdatError("not_found", { status: 404, message: `no section "${name}"` });
  if (def.params) {
    const r = def.params.safeParse(params ?? {});
    if (!r.success) throw new ViewdatError("invalid_params", { status: 400, message: `invalid params: ${issuesText(r.error)}` });
  }
  // Rendered as a reference in a document served to this request. No fallback exists, so the section's own failure is a 500.
  const ref: SectionRef = { section: name };
  if (params !== undefined) ref.params = params as Record<string, Json>;
  const node = encoder({ sealing: { mode: "preview" } }).node(await expandOne(ref, env, undefined, 1));
  if (!node)
    throw new ViewdatError("upgrade_required", {
      status: 426,
      message: `section "${name}" isn't available at ${ctx.client.catalog.name}@${ctx.client.catalog.version}`,
    });
  return pipeline.respond(request, 200, JSON.stringify({ node }), NO_STORE, "application/json");
}

/**
 * `POST {base}/_viewdat/preview` (sections §6.3): expands a whole source document as a view load would, with the request's
 * context, `$src` in every mode, and no sealing.
 */
export async function handlePreview(pipeline: Pipeline, request: Request, method: string): Promise<Response> {
  const { env, encoder } = await admit(pipeline, request, method, "POST");
  const body = await readJson(request, pipeline.app.maxBodyBytes, "previews");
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
  const expanded = await expandDocument(doc as unknown as SourceDocument, { ...env, src: true });
  const document = encoder({ sealing: { mode: "preview" }, src: true }).document(expanded);
  return pipeline.respond(request, 200, JSON.stringify({ document }), NO_STORE, "application/json");
}
