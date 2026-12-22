/** The command line: its usage text, and how arguments and flags are read. */

export const USAGE = `Usage:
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

/** A mistake in how the CLI was called, which exits with 2. Without a message, the usage is shown. */
export class UsageError extends Error {}

/** Flags by name. A repeated flag's values are comma-joined (none of the flags that may repeat can hold a comma). */
export type Flags = ReadonlyMap<string, string>;

/** Flags that take no value. */
const SWITCHES = new Set(["allow-private", "client"]);
/** Flags that may repeat. */
const REPEATABLE = new Set(["allow-origin", "locale"]);

/** Splits `argv` into the arguments and the flags. Null when it asks for help. */
export function parseArgs(argv: readonly string[]): { args: string[]; flags: Flags } | null {
  const flags = new Map<string, string>();
  const args: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--help" || a === "-h") return null;
    if (!a.startsWith("--")) {
      args.push(a);
      continue;
    }
    const eq = a.indexOf("=");
    const name = eq < 0 ? a.slice(2) : a.slice(2, eq);
    if (SWITCHES.has(name)) {
      if (eq >= 0) throw new UsageError(`--${name} takes no value`);
      flags.set(name, "true");
      continue;
    }
    const value = eq < 0 ? argv[++i] : a.slice(eq + 1);
    if (!value || (eq < 0 && value.startsWith("--"))) throw new UsageError(`--${name} needs a value`);
    flags.set(name, REPEATABLE.has(name) && flags.has(name) ? `${flags.get(name)},${value}` : value);
  }
  return { args, flags };
}
