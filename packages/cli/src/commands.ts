/** The CLI's commands: the flags each accepts, and what it does. */
import { readFile, writeFile } from "node:fs/promises";
import { extname } from "node:path";
import { checkCatalogCompat, clientCatalog, type CatalogJson } from "@viewdat/catalog/runtime";
import { UsageError, type Flags } from "./args.js";
import { runDevtools } from "./devtools.js";
import { generators } from "./gen/index.js";
import { loadCatalog, loadChecked, sectionsManifest, stringifyCatalog } from "./load.js";
import { renderWorkerScript } from "./render-worker.js";
import { takeSnapshots } from "./snapshot.js";

/** Where `main` writes; defaults to the process's stdout and stderr. */
export interface CliIO {
  /** Writes command output (help, generated code, catalog.json, results). */
  out(s: string): void;
  /** Writes errors, violations, and status messages. */
  err(s: string): void;
}

/** One run of a command: the arguments after its name, its flags, and where it writes. */
export interface Call {
  args: string[];
  flags: Flags;
  io: CliIO;
}

export interface Command {
  /** The flags it accepts; anything else is an error. */
  flags: readonly string[];
  /** Returns the exit code. What it throws is printed: a `UsageError` exits with 2, any other error with 1. */
  run(call: Call): Promise<number>;
}

export const commands: ReadonlyMap<string, Command> = new Map<string, Command>([
  ["gen", { flags: ["lang", "out", "sdk", "export"], run: gen }],
  ["check", { flags: ["export"], run: check }],
  ["compat", { flags: ["export"], run: compat }],
  ["export", { flags: ["out", "export", "client"], run: exportCatalog }],
  ["sections", { flags: ["app", "export"], run: sections }],
  ["devtools", { flags: ["port", "host", "allow-origin"], run: runDevtools }],
  ["snapshot", { flags: ["base-url", "catalog", "locale", "platform", "timezone", "paths", "out", "allow-private"], run: snapshot }],
  ["render-worker", { flags: ["out", "registry", "export"], run: renderWorker }],
]);

const LANG_BY_EXTENSION: Record<string, string> = { ".py": "python", ".rs": "rust" };

async function gen({ args, flags, io }: Call): Promise<number> {
  const file = only(args);
  const out = flags.get("out");
  const lang = flags.get("lang") ?? LANG_BY_EXTENSION[extname(out ?? "")] ?? "";
  if (!Object.hasOwn(generators, lang)) {
    const [langs, extensions] = [Object.keys(generators).join(", "), Object.keys(LANG_BY_EXTENSION).join(" or ")];
    throw new UsageError(`viewdat gen: pass --lang (${langs}), or an --out file ending in ${extensions}`);
  }
  const json = await loadValid(file, flags);
  return write(io, out, generators[lang]!(json, { sdk: flags.get("sdk") }), `${lang}, ${json.name}@${json.version}`);
}

async function exportCatalog({ args, flags, io }: Call): Promise<number> {
  const json = await loadValid(only(args), flags);
  // The client's part goes into bundles, so it isn't indented.
  const text = flags.has("client") ? `${JSON.stringify(clientCatalog(json))}\n` : stringifyCatalog(json);
  return write(io, flags.get("out"), text, `${json.name}@${json.version}`);
}

async function check({ args, flags, io }: Call): Promise<number> {
  const { json, issues } = await loadChecked(only(args), { exportName: flags.get("export") });
  return verdict(io, issues, `${json.name}@${json.version} is valid`);
}

async function compat({ args, flags, io }: Call): Promise<number> {
  if (args.length !== 2) throw new UsageError();
  const [old, next] = await Promise.all(args.map((f) => loadCatalog(f, { exportName: flags.get("export") })));
  return verdict(io, checkCatalogCompat(old!, next!), `${next!.name}@${next!.version} is compatible with @${old!.version}`);
}

async function sections({ args, flags, io }: Call): Promise<number> {
  if (only(args) !== "export") throw new UsageError();
  const file = flags.get("app");
  if (!file) throw new UsageError("viewdat sections export: --app <module> is required");
  io.out(`${await sectionsManifest(file, flags.get("export"))}\n`);
  return 0;
}

async function snapshot({ args, flags, io }: Call): Promise<number> {
  const baseUrl = flags.get("base-url");
  const catalogFile = flags.get("catalog");
  const locales = flags.get("locale")?.split(",") ?? [];
  if (!baseUrl || !catalogFile || locales.length === 0) throw new UsageError("viewdat snapshot: --base-url, --catalog, and at least one --locale are required");
  const listed = flags.has("paths")
    ? (await readFile(flags.get("paths")!, "utf8"))
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith("#"))
    : [];
  const paths = [...args, ...listed];
  if (paths.length === 0) throw new UsageError("viewdat snapshot: give the paths to load (arguments or --paths)");
  const catalog = await loadCatalog(catalogFile);
  const snapshots = await takeSnapshots({
    baseUrl,
    catalog,
    paths,
    locales,
    platform: flags.get("platform"),
    timezone: flags.get("timezone"),
    allowPrivate: flags.has("allow-private"),
    warn: (m) => io.err(`warning: ${m}\n`),
  });
  const count = `${snapshots.length} snapshot${snapshots.length === 1 ? "" : "s"}`;
  return write(io, flags.get("out"), `${JSON.stringify(snapshots, null, 2)}\n`, `${count}, ${catalog.name}@${catalog.version}`);
}

async function renderWorker({ args, flags, io }: Call): Promise<number> {
  if (only(args) !== "init") throw new UsageError();
  const out = flags.get("out") ?? "render-worker.tsx";
  const script = renderWorkerScript(out, flags.get("registry") ?? "./src/registry", flags.get("export") ?? "registry");
  try {
    // "wx": never overwrite, even a file that appears between a check and the write.
    await writeFile(out, script, { flag: "wx" });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    throw new Error(`viewdat render-worker init: ${out} exists; pass another --out`);
  }
  io.err(`wrote ${out}\n`);
  return 0;
}

/** The argument of a command that takes one. */
function only(args: string[]): string {
  if (args.length !== 1) throw new UsageError();
  return args[0]!;
}

async function loadValid(file: string, flags: Flags): Promise<CatalogJson> {
  const { json, issues } = await loadChecked(file, { exportName: flags.get("export") });
  if (issues.length) throw new Error(`catalog is invalid:\n${list(issues)}`);
  return json;
}

/** Writes a command's result to the `--out` file, saying `what` it is, or prints it. */
async function write(io: CliIO, out: string | undefined, text: string, what: string): Promise<number> {
  if (out) {
    await writeFile(out, text);
    io.err(`wrote ${out} (${what})\n`);
  } else io.out(text);
  return 0;
}

function verdict(io: CliIO, issues: string[], ok: string): number {
  if (issues.length) io.err(`✗ ${issues.length} violation(s):\n${list(issues)}\n`);
  else io.out(`✓ ${ok}\n`);
  return issues.length ? 1 : 0;
}

const list = (issues: string[]) => issues.map((x) => `  ${x}`).join("\n");
