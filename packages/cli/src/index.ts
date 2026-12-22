import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { extname, resolve as resolvePath } from "node:path";
import { pathToFileURL } from "node:url";
// The zod-free entry: a module catalog brings its own zod, and catalog.json needs none.
import { catalogJsonErrors, catalogJsonOf, isCatalog } from "@viewdat/catalog/internal";
import { clientCatalog, checkCatalog, checkCatalogCompat, type CatalogJson } from "@viewdat/catalog/runtime";
import { runDevtools } from "./devtools.js";
import { generators } from "./gen/index.js";
import { takeSnapshots } from "./snapshot.js";

export { takeSnapshots, type SnapshotOptions, type SnapshotRecord } from "./snapshot.js";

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

/** Where `main` writes; defaults to the process's stdout and stderr. */
export interface CliIO {
  /** Writes command output (help, generated code, catalog.json, results). */
  out(s: string): void;
  /** Writes errors, violations, and status messages. */
  err(s: string): void;
}

const USAGE = `Usage:
  viewdat gen <catalog> [--lang python|rust] [--out <file>] [--sdk <module>] [--export <name>]
      Generate typed component and action builders for a server SDK (stdout unless --out).
      --lang is inferred from the --out extension (.py, .rs). --sdk is the module or crate path the
      generated code imports the SDK from (default: viewdat).
  viewdat check <catalog> [--export <name>]
      Check one catalog on its own: every since value and the $defs. Exits 1 on any violation.
  viewdat compat <old> <new> [--export <name>]
      Check that <new> evolves <old> compatibly (catalog-format §3). Exits 1 on any violation.
  viewdat export <catalog.ts|.js> [--client] [--out <catalog.json>] [--export <name>]
      Export a TypeScript catalog to catalog.json (stdout unless --out). --client writes only what clients read,
      for their bundle (catalogFromJson takes it): no schemas, so servers and the other commands refuse it.
  viewdat sections export --app <module.ts|.js> [--export <name>]
      Print the app's sections manifest (app.sectionsManifest()), for checking into a repository. The app is
      the module's --export, else its default export, then \`app\`, then the first export that is an app.
  viewdat devtools [--port 7357] [--host 127.0.0.1] [--allow-origin <origin>]...
      Serve the devtools web app (needs @viewdat/devtools); dev clients connect with connectDevtools() from
      @viewdat/devtools/bridge. Pages on localhost always connect; --allow-origin (repeatable) admits another dev
      host, e.g. http://192.168.1.5:5173.

  viewdat snapshot --base-url <url> --catalog <catalog> --locale <tag>... [--platform web] [--timezone UTC]
                   [--paths <file>] [--out <snapshots.json>] [--allow-private] [<path>...]
      Load each path from the server as a signed-out client of the catalog would, once per --locale, and write the
      snapshots (protocol §10.1) as a JSON array, for createClient({ seed }). --paths is a file of paths, one per
      line. Documents served private or no-store are refused unless --allow-private.
  viewdat render-worker init [--out render-worker.tsx] [--registry ./src/registry] [--export registry]
      Write a render worker script for a server in another language: it imports the app's registry (the --export of
      the --registry module) and serves HTML renders over stdin and stdout (serveRenderWorker). Never overwrites.

<catalog> is a catalog.json or a module (.ts, .js) exporting a catalog.`;

/** The flags each command accepts; anything else is an error. */
const COMMAND_FLAGS: Record<string, readonly string[]> = {
  gen: ["lang", "out", "sdk", "export"],
  check: ["export"],
  compat: ["export"],
  export: ["out", "export", "client"],
  sections: ["app", "export"],
  devtools: ["port", "host", "allow-origin"],
  "render-worker": ["out", "registry", "export"],
  snapshot: ["base-url", "catalog", "locale", "platform", "timezone", "paths", "out", "allow-private"],
};

/** Flags that take no value. */
const SWITCHES = new Set(["allow-private", "client"]);
/** Flags that may repeat; their values are kept comma-joined (none of them can hold a comma). */
const REPEATABLE = new Set(["allow-origin", "locale"]);

const LANG_BY_EXTENSION: Record<string, string> = { ".py": "python", ".rs": "rust" };

/** Runs the CLI. Returns the exit code. */
export async function main(argv: string[], io: CliIO = { out: (s) => process.stdout.write(s), err: (s) => process.stderr.write(s) }): Promise<number> {
  const flags = new Map<string, string>();
  const args: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--help" || a === "-h") {
      io.out(`${USAGE}\n`);
      return 0;
    }
    if (a.startsWith("--") && SWITCHES.has(a.slice(2).split("=")[0]!)) {
      if (a.includes("=")) {
        io.err(`${a.slice(0, a.indexOf("="))} takes no value\n`);
        return 2;
      }
      flags.set(a.slice(2), "true");
    } else if (a.startsWith("--")) {
      const eq = a.indexOf("=");
      const name = eq < 0 ? a.slice(2) : a.slice(2, eq);
      const value = eq < 0 ? argv[i + 1] : a.slice(eq + 1);
      if (value === undefined || value === "" || (eq < 0 && value.startsWith("--"))) {
        io.err(`--${name} needs a value\n`);
        return 2;
      }
      if (eq < 0) i++;
      flags.set(name, REPEATABLE.has(name) && flags.has(name) ? `${flags.get(name)},${value}` : value);
    } else args.push(a);
  }
  const [command, ...rest] = args;
  const allowed = command ? COMMAND_FLAGS[command] : undefined;
  if (!command || !allowed) {
    io.err(`${USAGE}\n`);
    return 2;
  }
  for (const name of flags.keys()) {
    if (!allowed.includes(name)) {
      io.err(`viewdat ${command}: unknown option --${name}\n`);
      return 2;
    }
  }
  const exportName = flags.get("export");
  const usage = (): number => {
    io.err(`${USAGE}\n`);
    return 2;
  };
  const invalid = (issues: string[]) => `catalog is invalid:\n${issues.map((x) => `  ${x}`).join("\n")}\n`;
  try {
    switch (command) {
      case "export":
      case "gen": {
        if (rest.length !== 1) return usage();
        const out = flags.get("out");
        let generate: ((json: CatalogJson) => string) | undefined;
        let lang = "";
        if (command === "gen") {
          lang = flags.get("lang") ?? (out ? (LANG_BY_EXTENSION[extname(out)] ?? "") : "");
          const gen = generators[lang];
          if (!gen) {
            io.err(
              `viewdat gen: pass --lang (${Object.keys(generators).join(", ")}), or an --out file ending in ${Object.keys(LANG_BY_EXTENSION).join(" or ")}\n`,
            );
            return 2;
          }
          generate = (json) => gen(json, { sdk: flags.get("sdk") });
        }
        const { json, issues } = await loadChecked(rest[0]!, { exportName });
        if (issues.length) {
          io.err(invalid(issues));
          return 1;
        }
        // The client's part goes into bundles, so it isn't indented.
        const text = generate ? generate(json) : flags.has("client") ? `${JSON.stringify(clientCatalog(json))}\n` : stringifyCatalog(json);
        if (out) {
          await writeFile(out, text);
          io.err(`wrote ${out} (${lang ? `${lang}, ` : ""}${json.name}@${json.version})\n`);
        } else io.out(text);
        return 0;
      }
      case "check": {
        if (rest.length !== 1) return usage();
        const { json, issues } = await loadChecked(rest[0]!, { exportName });
        if (issues.length) return violations(io, issues);
        io.out(`✓ ${json.name}@${json.version} is valid\n`);
        return 0;
      }
      case "compat": {
        if (rest.length !== 2) return usage();
        const [old, next] = await Promise.all(rest.map((f) => loadCatalog(f, { exportName })));
        const issues = checkCatalogCompat(old!, next!);
        if (issues.length) return violations(io, issues);
        io.out(`✓ ${next!.name}@${next!.version} is compatible with @${old!.version}\n`);
        return 0;
      }
      case "sections": {
        if (rest.length !== 1 || rest[0] !== "export") return usage();
        const file = flags.get("app");
        if (!file) {
          io.err("viewdat sections export: --app <module> is required\n");
          return 2;
        }
        io.out(`${await sectionsManifest(file, exportName)}\n`);
        return 0;
      }
      case "devtools":
        return rest.length === 0 ? await runDevtools(flags, io) : usage();
      case "snapshot":
        return await runSnapshot(flags, rest, io);
      case "render-worker": {
        if (rest.length !== 1 || rest[0] !== "init") return usage();
        const out = flags.get("out") ?? "render-worker.tsx";
        try {
          // "wx": never overwrite, even a file that appears between a check and the write.
          await writeFile(out, renderWorkerScript(out, flags.get("registry") ?? "./src/registry", exportName ?? "registry"), { flag: "wx" });
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
          io.err(`viewdat render-worker init: ${out} exists; pass another --out\n`);
          return 1;
        }
        io.err(`wrote ${out}\n`);
        return 0;
      }
    }
  } catch (e) {
    io.err(`${(e as Error).message}\n`);
    return 1;
  }
  return usage();
}

function violations(io: CliIO, issues: string[]): number {
  io.err(`✗ ${issues.length} violation(s):\n${issues.map((x) => `  ${x}`).join("\n")}\n`);
  return 1;
}

async function runSnapshot(flags: Map<string, string>, positional: string[], io: CliIO): Promise<number> {
  const baseUrl = flags.get("base-url");
  const catalogFile = flags.get("catalog");
  const locales = flags.get("locale")?.split(",") ?? [];
  if (!baseUrl || !catalogFile || locales.length === 0) {
    io.err("viewdat snapshot: --base-url, --catalog, and at least one --locale are required\n");
    return 2;
  }
  const listed = flags.has("paths")
    ? (await readFile(flags.get("paths")!, "utf8"))
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith("#"))
    : [];
  const paths = [...positional, ...listed];
  if (paths.length === 0) {
    io.err("viewdat snapshot: give the paths to load (arguments or --paths)\n");
    return 2;
  }
  const catalog = await loadCatalog(catalogFile);
  const snapshots = await takeSnapshots({
    baseUrl,
    catalog,
    paths,
    locales,
    platform: flags.get("platform") ?? "web",
    timezone: flags.get("timezone") ?? "UTC",
    allowPrivate: flags.has("allow-private"),
    warn: (m) => io.err(`warning: ${m}\n`),
  });
  const text = `${JSON.stringify(snapshots, null, 2)}\n`;
  const out = flags.get("out");
  if (out) {
    await writeFile(out, text);
    io.err(`wrote ${out} (${snapshots.length} snapshot${snapshots.length === 1 ? "" : "s"}, ${catalog.name}@${catalog.version})\n`);
  } else io.out(text);
  return 0;
}

/** The script `viewdat render-worker init` writes. */
function renderWorkerScript(out: string, registryModule: string, exportName: string): string {
  if (exportName !== "default" && !/^[A-Za-z_$][\w$]*$/.test(exportName)) throw new Error(`--export ${exportName} isn't a JavaScript name`);
  const binding = exportName === "default" ? "registry" : exportName;
  const from = JSON.stringify(registryModule);
  const imported = exportName === "default" ? `import registry from ${from};` : `import { ${exportName} } from ${from};`;
  return `// Renders this app's Viewdat pages for a server written in another language. The server starts it
// (for example \`npx tsx ${out}\`) and sends one JSON request per line on stdin; each answer is one line on
// stdout. Give it the setup the client hydrates with (wrap, breakpoints, theme, allowUrls), or the markup won't match.
// Docs: https://jayson-clark.github.io/viewdat/guide/client#servers-in-other-languages
import { serveRenderWorker } from "@viewdat/react-dom/server";
${imported}

await serveRenderWorker({ registry: ${binding} });
`;
}
