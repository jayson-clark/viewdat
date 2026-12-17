// Development builds only: what the server rendered a document with, compared with the client's setup as it hydrates.
// `view.tsx` loads it with `import()`, so production bundles don't carry it.
import type { Document } from "@viewdat/protocol";
import type { ThemeResource } from "@viewdat/catalog/runtime";
import type { ClientRuntime } from "@viewdat/client/internal";
import { renderedWithOf, type RenderedWith, type RenderSetup } from "./hydration.js";
import type { Runtime } from "./runtime.js";
import type { ViewdatRegistry } from "./types.js";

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

/**
 * When a server-rendered document hydrates, compares the setup the server rendered it with (if the page said,
 * through `documentScript(doc, { render })`) with this client's, and reports each setting that differs.
 */
export function checkHydration(
  rt: Runtime,
  client: ClientRuntime,
  registry: ViewdatRegistry<any>,
  doc: Document,
  route: boolean,
  initialTheme: ThemeResource | undefined,
): void {
  const server = renderedWithOf(doc);
  if (!server) return;
  const here = renderedWith({
    as: route ? "route" : "region",
    registry,
    initialEnv: rt.initialEnv,
    breakpoints: client.options.breakpoints ?? rt.hydrationSetup.breakpoints,
    theme: rt.hydrationSetup.theme,
    initialTheme,
    allowUrls: client.options.allowUrls,
  });
  const differences = hydrationDifferences(server, here);
  if (differences.length === 0) return;
  rt.diagnostic(
    {
      code: "hydration_mismatch",
      message: `${doc.path} was server-rendered with another setup, so its markup may not match: ${differences.join("; ")}`,
      detail: { server, client: here },
    },
    doc.path,
  );
}
