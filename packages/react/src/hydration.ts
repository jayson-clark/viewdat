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
