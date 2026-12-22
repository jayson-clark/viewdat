/** Loading what a command reads: a catalog from a module or catalog.json, and an app's sections manifest. */
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { resolve as resolvePath } from "node:path";
import { pathToFileURL } from "node:url";
// The zod-free entry: a module catalog brings its own zod, and catalog.json needs none.
import { catalogJsonErrors, catalogJsonOf, isCatalog } from "@viewdat/catalog/internal";
import { checkCatalog, type CatalogJson } from "@viewdat/catalog/runtime";

/** Options for `loadCatalog` and `loadChecked`. */
export interface LoadOptions {
  /** Module export holding the catalog. Default: `catalog`, then `default`, then the only export that is a catalog. */
  exportName?: string;
}

/** Loads a catalog from a JS/TS module or from catalog.json, which is checked structurally first. */
export async function loadCatalog(file: string, { exportName }: LoadOptions = {}): Promise<CatalogJson> {
  const path = resolvePath(file);
  if (path.endsWith(".json")) {
    let json: unknown;
    try {
      json = JSON.parse(await readFile(path, "utf8"));
    } catch (e) {
      throw new Error(`${file}: not valid JSON (${(e as Error).message})`);
    }
    const errors = catalogJsonErrors(json);
    if (errors.length) throw new Error(`${file}: not a catalog.json:\n  ${errors.join("\n  ")}`);
    return json as CatalogJson;
  }
  const mod = await importModule(path);
  let found: unknown = exportName ? mod[exportName] : (mod.catalog ?? mod.default);
  if (!found && !exportName) {
    const candidates = Object.values(mod).filter(isCatalog);
    if (candidates.length === 1) found = candidates[0];
  }
  if (!isCatalog(found)) throw new Error(`${file}: no catalog export${exportName ? ` named "${exportName}"` : ""} (use --export <name>)`);
  return catalogJsonOf(found);
}

/**
 * Imports a user module. TypeScript and JSX go through tsx: Node alone can strip types, but not resolve the
 * imports between a project's own files (`./tokens.js` for tokens.ts, or no extension).
 */
async function importModule(path: string): Promise<Record<string, unknown>> {
  const url = pathToFileURL(path).href;
  if (!/\.([cm]?ts|[jt]sx)$/.test(path)) return (await import(url)) as Record<string, unknown>;
  const { tsImport } = await import("tsx/esm/api");
  const mod = (await tsImport(url, import.meta.url)) as Record<string, unknown>;
  // In a project without `"type": "module"`, the file is CommonJS and its exports are on `default`.
  const inner = mod.default as Record<string, unknown> | undefined;
  return inner?.__esModule ? inner : mod;
}

/** Whatever has `sectionsManifest()`: a Viewdat server app. */
const isApp = (v: unknown): v is { sectionsManifest(): unknown } => typeof (v as { sectionsManifest?: unknown } | null)?.sectionsManifest === "function";

/** The manifest text of the app a module exports: `exportName`, else `default`, then `app`, then the first export that is an app. */
export async function sectionsManifest(file: string, exportName?: string): Promise<string> {
  const path = resolvePath(file);
  if (!existsSync(path)) throw new Error(`${file}: module not found`);
  const mod = await importModule(path);
  const app = exportName ? mod[exportName] : [mod.default, mod.app, ...Object.values(mod)].find(isApp);
  if (!isApp(app))
    throw new Error(
      `${file}: no app export${exportName ? ` named "${exportName}"` : ""} (an export with sectionsManifest(); use --app <module> --export <name>)`,
    );
  return JSON.stringify(app.sectionsManifest());
}

/** catalog.json as the CLI writes it: two-space indented, with a trailing newline. */
export const stringifyCatalog = (json: CatalogJson) => `${JSON.stringify(json, null, 2)}\n`;

/** Loads a catalog (module or catalog.json) and checks it on its own (every `since`, `$defs`). `issues` is empty when valid. */
export async function loadChecked(file: string, options: LoadOptions = {}): Promise<{ json: CatalogJson; issues: string[] }> {
  const json = await loadCatalog(file, options);
  return { json, issues: checkCatalog(json) };
}
