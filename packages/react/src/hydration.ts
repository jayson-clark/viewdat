import type { Document } from "@viewdat/protocol";
import type { Env } from "@viewdat/client";
import type { ViewdatRegistry } from "./types.js";

/**
 * The setup a document was server-rendered with, as far as it decides the markup: written next to the document in
 * development builds (`documentScript(doc, { render })`), and compared with the client's own setup when the
 * document hydrates, so a mismatch is reported as the setting that differs (`hydration_mismatch`) rather than only
 * as React's warning about a DOM node. Values that can be large are hashed.
 */
export interface RenderedWith {
  /** `"route"` (in the frame `ViewdatRouteScreen` renders) or `"region"`. */
  as: "route" | "region";
  /** `name@version` of the registry's catalog. */
  catalog: string;
  /** Hash of the catalog types the registry implements. */
  components: string;
  /** The `initialEnv` `$env` references read, as JSON. */
  env?: string;
  /** The breakpoint widths, as JSON. */
  breakpoints?: string;
  /** Hash of the built-in theme. */
  theme?: string;
  /** Hash of the server theme resource the document was rendered with. */
  initialTheme?: string;
  /** Hash of the URL allowlist (`"function"` for one given as a function). */
  allowUrls?: string;
}

/** What `renderedWith` reads: the render options on the server, the provider's and view's setup on the client. */
export interface RenderSetup {
  as: "route" | "region";
  registry: ViewdatRegistry<any>;
  initialEnv?: Partial<Env> | undefined;
  breakpoints?: Readonly<Record<string, number>> | undefined;
  theme?: unknown;
  initialTheme?: unknown;
  allowUrls?: unknown;
}

/** FNV-1a, as 8 hex digits: enough to tell two values apart in a development check. */
function hash(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  return (h >>> 0).toString(16).padStart(8, "0");
}

/** JSON with object keys sorted, so equal values print the same whatever their key order. */
function stable(value: unknown): string {
  return JSON.stringify(value, (_k, v) =>
    v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v,
  );
}

/** The fingerprint of a setup (`RenderedWith`). */
export function renderedWith(s: RenderSetup): RenderedWith {
  const info = s.registry.info;
  const implemented = Object.keys(info.json.components)
    .filter((t) => s.registry.get(t) !== undefined)
    .sort();
  const out: RenderedWith = { as: s.as, catalog: `${info.name}@${info.version}`, components: hash(implemented.join(",")) };
  if (s.initialEnv && Object.keys(s.initialEnv).length) out.env = stable(s.initialEnv);
  if (s.breakpoints && Object.keys(s.breakpoints).length) out.breakpoints = stable(s.breakpoints);
  if (s.theme) out.theme = hash(stable(s.theme));
  if (s.initialTheme) out.initialTheme = hash(stable(s.initialTheme));
  if (s.allowUrls) out.allowUrls = typeof s.allowUrls === "function" ? "function" : hash(stable(s.allowUrls));
  return out;
}

const HINTS: Record<keyof RenderedWith, string> = {
  as: 'the server rendered it as {server} and it hydrates as {client}: use `as: "region"` for a plain <ViewdatView>, and the default for ViewdatRouteScreen',
  catalog: "the registries are built from different catalogs ({server} on the server, {client} here)",
  components: "the registries implement different components: pass the same registry to renderDocumentToString",
  env: "`initialEnv` differs ({server} on the server, {client} here): pass the same value to renderDocumentToString and <ViewdatProvider initialEnv>",
  breakpoints: "the breakpoint widths differ ({server} on the server, {client} here): pass the client's `breakpoints` to renderDocumentToString",
  theme: "the built-in theme differs: pass the provider's `theme` to renderDocumentToString",
  initialTheme: "the server theme differs: pass the theme documentScript embedded to <ViewdatView initialTheme> (readDocumentScript returns it)",
  allowUrls: "`allowUrls` differs: pass the client's `allowUrls` to renderDocumentToString",
};

/** The settings that differ between the server's setup and the client's, each with what to do about it. */
export function hydrationDifferences(server: RenderedWith, client: RenderedWith): string[] {
  const out: string[] = [];
  for (const key of Object.keys(HINTS) as (keyof RenderedWith)[]) {
    if (server[key] === client[key]) continue;
    out.push(HINTS[key].replace("{server}", server[key] ?? "none").replace("{client}", client[key] ?? "none"));
  }
  return out;
}

/** Documents read from a page (`readDocumentScript`) and the setup the server rendered them with. */
const rendered = new WeakMap<Document, RenderedWith>();

/** Records the setup `document` was server-rendered with (from the page's document script). */
export function setRenderedWith(document: Document, setup: RenderedWith): void {
  rendered.set(document, setup);
}

/** The setup `document` was server-rendered with, if the page said. */
export function renderedWithOf(document: Document): RenderedWith | undefined {
  return rendered.get(document);
}
