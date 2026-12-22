// Development builds only: what the server rendered a document with, compared with the client's setup as it hydrates.
// `platform.tsx` loads it with `import()`, so production bundles don't carry it.
import type { Document } from "@viewdat/protocol";
import type { Diagnostic } from "@viewdat/client";
import type { RenderSetup } from "@viewdat/react/internal";
import { renderedWith, renderedWithOf, type RenderedWith } from "./rendered-with.js";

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
function hydrationDifferences(server: RenderedWith, client: RenderedWith): string[] {
  const out: string[] = [];
  for (const key of Object.keys(HINTS) as (keyof RenderedWith)[]) {
    if (server[key] === client[key]) continue;
    out.push(HINTS[key].replace("{server}", server[key] ?? "none").replace("{client}", client[key] ?? "none"));
  }
  return out;
}

/**
 * When a server-rendered document hydrates, compares the setup the server rendered it with (if the page said,
 * through `documentScript(doc, { render })`) with this client's, and reports each setting that differs.
 */
export function checkHydration(doc: Document, setup: RenderSetup, report: (d: Diagnostic) => void): void {
  const server = renderedWithOf(doc);
  if (!server) return;
  const client = renderedWith(setup);
  const differences = hydrationDifferences(server, client);
  if (differences.length === 0) return;
  report({
    code: "hydration_mismatch",
    message: `${doc.path} was server-rendered with another setup, so its markup may not match: ${differences.join("; ")}`,
    detail: { server, client },
  });
}
