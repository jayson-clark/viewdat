import type { Document } from "@viewdat/protocol";
import type { RenderSetup } from "@viewdat/react/internal";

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
