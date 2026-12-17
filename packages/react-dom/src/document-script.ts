import type { ThemeResource } from "@viewdat/catalog/runtime";
import type { Document as ViewdatDocument } from "@viewdat/protocol";
import { renderedWith, setRenderedWith, type RenderSetup, type RenderedWith } from "@viewdat/react/internal";

declare const process: { env: { NODE_ENV?: string } };

const devBuild = (() => {
  try {
    return process.env.NODE_ENV !== "production";
  } catch {
    return false;
  }
})();

/** What `documentScript` reads from the options the page was rendered with (`RenderDocumentOptions`). */
export type DocumentScriptRender = Omit<RenderSetup, "as" | "initialTheme"> & { as?: "route" | "region" | undefined; initialTheme?: unknown };

/** The id of the embedded document `<script>`. */
export const DOCUMENT_SCRIPT_ID = "viewdat-doc";

const THEME_SCRIPT_ID = "viewdat-theme";

/** JSON that is safe inside a `<script>` element: `<` (so `</script` and `<!--` can't occur) and the line separators U+2028/U+2029. */
export function escapeJsonForScript(json: string): string {
  return json.replace(/[<\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

const attr = (s: string) => s.replace(/[&"<>]/g, (c) => `&#${c.charCodeAt(0)};`);

/**
 * `<script type="application/json" id="viewdat-doc">` carrying the document (and its `ETag` as
 * `data-etag`), and a second one with the `theme` the page was rendered with, if any, for the client to hydrate from with `readDocumentScript()`. Place it in the
 * server-rendered HTML next to the markup.
 */
export function documentScript(
  document: ViewdatDocument,
  options: {
    etag?: string;
    theme?: ThemeResource;
    /**
     * The options the page was rendered with (`renderDocumentToString`'s). In development builds they are recorded
     * next to the document, and a development client that hydrates it reports any setting it has differently
     * (`hydration_mismatch`). Production builds write nothing.
     */
    render?: DocumentScriptRender;
  } = {},
): string {
  const r = options.render;
  const setup: RenderedWith | null = devBuild && r ? renderedWith({ ...r, as: r.as ?? "route", initialTheme: r.initialTheme ?? options.theme }) : null;
  const etag = (options.etag === undefined ? "" : ` data-etag="${attr(options.etag)}"`) + (setup ? ` data-rendered="${attr(JSON.stringify(setup))}"` : "");
  const script = (id: string, json: unknown) => `<script type="application/json" id="${id}>${escapeJsonForScript(JSON.stringify(json))}</script>`;
  return script(`${DOCUMENT_SCRIPT_ID}"${etag}`, document) + (options.theme ? script(`${THEME_SCRIPT_ID}"`, options.theme) : "");
}

/**
 * Reads the document `documentScript()` embedded in the page, with its `ETag` and theme, for
 * `<ViewdatView initialDocument initialEtag initialTheme>`. Null when the page has none or it is malformed.
 */
export function readDocumentScript(
  root: Pick<globalThis.Document, "getElementById"> | undefined = typeof document === "undefined" ? undefined : document,
): { document: ViewdatDocument; etag?: string; theme?: ThemeResource } | null {
  const el = root?.getElementById(DOCUMENT_SCRIPT_ID);
  if (!el) return null;
  try {
    const doc = JSON.parse(el.textContent ?? "") as ViewdatDocument;
    if (typeof doc !== "object" || doc === null || typeof doc.viewdat !== "string" || typeof doc.path !== "string") return null;
    const etag = el.getAttribute("data-etag");
    const rendered = el.getAttribute("data-rendered");
    if (rendered) {
      try {
        setRenderedWith(doc, JSON.parse(rendered) as RenderedWith);
      } catch {
        // Not ours to fail on: the check is advisory.
      }
    }
    const theme = root?.getElementById(THEME_SCRIPT_ID)?.textContent;
    return { document: doc, ...(etag !== null && { etag }), ...(theme && { theme: JSON.parse(theme) as ThemeResource }) };
  } catch {
    return null;
  }
}
