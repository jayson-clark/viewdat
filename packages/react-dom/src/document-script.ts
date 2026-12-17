import type { ThemeResource } from "@viewdat/catalog/runtime";
import type { Document as ViewdatDocument } from "@viewdat/protocol";
import { isSnapshot, type Snapshot } from "@viewdat/client";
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

/** The id of the embedded snapshot `<script>`. */
export const DOCUMENT_SCRIPT_ID = "viewdat-doc";

/** JSON that is safe inside a `<script>` element: `<` (so `</script` and `<!--` can't occur) and the line separators U+2028/U+2029. */
export function escapeJsonForScript(json: string): string {
  return json.replace(/[<\u2028\u2029]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

const attr = (s: string) => s.replace(/[&"<>]/g, (c) => `&#${c.charCodeAt(0)};`);

/** A snapshot embedded in a page: it always holds a document (a page isn't rendered for an empty view). */
export type PageSnapshot = Snapshot & { document: ViewdatDocument };

/**
 * `<script type="application/json" id="viewdat-doc">` carrying the page's view as a snapshot (protocol §10.1): the
 * document, its `ETag`, and the `theme` the page was rendered with, for the client to hydrate from with
 * `readDocumentScript()`. Place it in the server-rendered HTML next to the markup.
 */
export function documentScript(
  document: ViewdatDocument,
  options: {
    etag?: string;
    theme?: ThemeResource;
    /**
     * The options the page was rendered with (`renderDocumentToString`'s). The snapshot records the registry's
     * catalog. In development builds the options are recorded too, and a development client that hydrates the page
     * reports any setting it has differently (`hydration_mismatch`). Production builds write nothing more.
     */
    render?: DocumentScriptRender;
  } = {},
): string {
  const r = options.render;
  const setup: RenderedWith | null = devBuild && r ? renderedWith({ ...r, as: r.as ?? "route", initialTheme: r.initialTheme ?? options.theme }) : null;
  const info = r?.registry.info;
  const snapshot: PageSnapshot = {
    path: document.path,
    document,
    ...(options.etag !== undefined && { etag: options.etag }),
    ...(info && { catalog: `${info.name}@${info.version}` }),
    ...(options.theme && { theme: options.theme }),
  };
  const rendered = setup ? ` data-rendered="${attr(JSON.stringify(setup))}"` : "";
  return `<script type="application/json" id="${DOCUMENT_SCRIPT_ID}"${rendered}>${escapeJsonForScript(JSON.stringify(snapshot))}</script>`;
}

/**
 * Reads the snapshot `documentScript()` embedded in the page: its `document`, `etag`, and `theme` are what
 * `<ViewdatView initialDocument initialEtag initialTheme>` takes. Null when the page has none, it is malformed, or it
 * holds no document.
 */
export function readDocumentScript(
  root: Pick<globalThis.Document, "getElementById"> | undefined = typeof document === "undefined" ? undefined : document,
): PageSnapshot | null {
  const el = root?.getElementById(DOCUMENT_SCRIPT_ID);
  if (!el) return null;
  try {
    const s: unknown = JSON.parse(el.textContent ?? "");
    if (!isSnapshot(s) || s.document === null) return null;
    const rendered = el.getAttribute("data-rendered");
    if (rendered) {
      try {
        setRenderedWith(s.document, JSON.parse(rendered) as RenderedWith);
      } catch {
        // Not ours to fail on: the check is advisory.
      }
    }
    return s as PageSnapshot;
  } catch {
    return null;
  }
}
