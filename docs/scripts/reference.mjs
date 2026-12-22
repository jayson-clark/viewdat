// Generates the TypeScript API reference (docs/reference/typescript, not committed) with TypeDoc.
//
// One page per package entry point: every subpath in each public package's `exports` map, named the way
// it is imported (`@viewdat/catalog/runtime`), because which subpath a name lives in is what matters
// most (client code imports `/runtime`, never the catalog root). `internal` subpaths and the JSX runtime
// are left out.
//
// TypeDoc needs the TypeScript compiler's JavaScript API, which TypeScript 7 doesn't have, so this package
// pins TypeScript 6 for TypeDoc alone. It reads the sources (with errors not checked: the repository is
// type-checked by TypeScript 7 in CI), so the reference needs no build first.
//
// `--check` fails when an exported name has no doc comment (CI runs it through `pnpm docs:build`). `--if-missing`
// (`pnpm docs:dev`) does nothing when a reference was generated before: regenerate it with `pnpm --filter
// @viewdat/docs reference`.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { Application, ReflectionKind } from "typedoc";

const docs = dirname(dirname(fileURLToPath(import.meta.url)));
const repo = dirname(docs);
const out = join(docs, "reference/typescript");
const check = process.argv.includes("--check");
if (process.argv.includes("--if-missing") && existsSync(join(out, "index.md")) && existsSync(join(docs, "reference/python/index.md"))) {
  console.log("reference: already generated (pnpm --filter @viewdat/docs reference regenerates it)");
  process.exit(0);
}

const SKIP = new Set(["./package.json", "./jsx-runtime", "./jsx-dev-runtime"]);
const isInternal = (e) => /^@viewdat\/[^/]+\/internal(\/|$)/.test(e.name);

/** Public packages and their entry points: `{ name, file }` per exported subpath. */
function entryPoints() {
  const dirs = [...readdirSync(join(repo, "packages")).map((d) => join(repo, "packages", d)), join(repo, "sdks/typescript")];
  const entries = [];
  for (const dir of dirs) {
    const pkgFile = join(dir, "package.json");
    if (!existsSync(pkgFile)) continue;
    const pkg = JSON.parse(readFileSync(pkgFile, "utf8"));
    if (pkg.private || !pkg.exports) continue;
    for (const [sub, target] of Object.entries(pkg.exports)) {
      if (SKIP.has(sub) || sub.endsWith(".json")) continue;
      const types = typeof target === "string" ? target : target.types;
      if (!types?.startsWith("./dist/")) continue;
      const base = join(dir, "src", types.slice("./dist/".length).replace(/\.d\.ts$/, ""));
      const file = [".ts", ".tsx"].map((x) => base + x).find(existsSync);
      if (!file) throw new Error(`reference: no source for ${pkg.name}${sub.slice(1)} (${types})`);
      entries.push({ name: sub === "." ? pkg.name : `${pkg.name}/${sub.slice(2)}`, file });
    }
  }
  return entries.sort((a, b) => a.name.localeCompare(b.name));
}

// The internal ones are only resolved: what a public entry re-exports from them is documented there.
const all = entryPoints();
const entries = all.filter((e) => !isInternal(e));

rmSync(out, { recursive: true, force: true });

// Every @viewdat import resolves to its source, so no build is needed and cross-package links work.
const temp = mkdtempSync(join(tmpdir(), "viewdat-reference-"));
process.on("exit", () => rmSync(temp, { recursive: true, force: true }));
const tsconfig = join(temp, "tsconfig.json");
writeFileSync(
  tsconfig,
  JSON.stringify({
    compilerOptions: {
      target: "ES2022",
      module: "ESNext",
      moduleResolution: "Bundler",
      jsx: "react-jsx",
      lib: ["ES2022", "DOM", "DOM.Iterable"],
      strict: true,
      skipLibCheck: true,
      resolveJsonModule: true,
      allowImportingTsExtensions: true,
      noEmit: true,
      paths: Object.fromEntries(all.map((e) => [e.name, [e.file]])),
    },
    files: entries.map((e) => e.file),
  }),
);

const app = await Application.bootstrapWithPlugins({
  entryPoints: entries.map((e) => e.file),
  entryPointStrategy: "resolve",
  tsconfig,
  plugin: ["typedoc-plugin-markdown", "typedoc-vitepress-theme"],
  out,
  docsRoot: join(docs),
  readme: "none",
  name: "TypeScript API",
  skipErrorChecking: true,
  excludePrivate: true,
  excludeInternal: true,
  excludeExternals: true,
  disableSources: true,
  hideGenerator: true,
  sort: ["kind", "alphabetical"],
  // What an app calls first (createClient, createApp, components) before the types they take.
  groupOrder: ["Functions", "Classes", "Variables", "Interfaces", "Type Aliases", "Enumerations", "*"],
  // Markdown output for VitePress.
  // An index page per entry point (each export, with its summary), and a page per function, class, and interface.
  outputFileStrategy: "members",
  membersWithOwnFile: ["Class", "Interface", "Function", "Enum"],
  indexFormat: "table",
  flattenOutputFiles: false,
  entryFileName: "index",
  hidePageHeader: true,
  hideBreadcrumbs: true,
  useCodeBlocks: true,
  parametersFormat: "table",
  // Signatures spell out each parameter's type, so they read on their own.
  expandParameters: true,
  tableColumnSettings: { hideModifiers: true, hideSources: true, leftAlignHeaders: true },
  // Options and other interfaces read as a list: each property a heading (in the page outline), its type, then its text.
  interfacePropertiesFormat: "list",
  classPropertiesFormat: "list",
  pageTitleTemplates: { member: "{name}", module: "{name}" },
  typeDeclarationFormat: "table",
  sidebar: { autoConfiguration: true, format: "vitepress", pretty: true, collapsed: true },
  validation: { notExported: false, invalidLink: true, notDocumented: check },
  requiredToBeDocumented: ["Function", "Class", "Interface", "TypeAlias", "Variable", "Enum"],
  packagesRequiringDocumentation: [...new Set(entries.map((e) => e.name.split("/").slice(0, 2).join("/")))],
  treatValidationWarningsAsErrors: check,
  logLevel: "Warn",
});

const project = await app.convert();
if (!project) process.exit(1);
// Name each module the way it is imported (TypeDoc names it by its path: `packages/catalog/src`).
const byPath = new Map(
  entries.map((e) => [
    relative(repo, e.file)
      .replace(/\\/g, "/")
      .replace(/\.tsx?$/, "")
      .replace(/\/index$/, ""),
    e.name,
  ]),
);
for (const child of project.children ?? []) {
  const name = child.kind === ReflectionKind.Module ? byPath.get(child.name) : undefined;
  if (name) child.name = name;
  else if (child.kind === ReflectionKind.Module && !entries.some((e) => e.name === child.name))
    throw new Error(`reference: no import name for module ${child.name}`);
}
app.validate(project);
if (check && app.logger.hasErrors()) process.exit(1);
await app.generateOutputs(project);
if (app.logger.hasErrors()) process.exit(1);

groupSidebar();
shortenIndexSummaries();
dropRepeatedTypes();
console.log(`reference: ${entries.length} TypeScript entry points → ${relative(repo, out)}`);

/**
 * TypeDoc's sidebar lists every entry point at the top level. Group them by package instead: a package's other entry
 * points (`@viewdat/client/persistence`) go inside it, named by subpath, after its own exports. Functions, what an app
 * calls first, start open.
 */
function groupSidebar() {
  const file = join(out, "typedoc-sidebar.json");
  const items = JSON.parse(readFileSync(file, "utf8"));
  const open = (item) => ({ ...item, items: item.items?.map((g) => (g.text === "Functions" ? { ...g, collapsed: false } : g)) });
  const packages = new Map();
  for (const item of items) {
    const [scope, pkg, ...sub] = item.text.split("/");
    const name = `${scope}/${pkg}`;
    if (!packages.has(name)) packages.set(name, { text: name, collapsed: true, items: [] });
    const group = packages.get(name);
    if (sub.length === 0) Object.assign(group, { link: item.link, items: [...(open(item).items ?? []), ...group.items] });
    else group.items.push({ ...open(item), text: `/${sub.join("/")}` });
  }
  // In the order the guides introduce them: the server, then the client stack, then tools.
  const ORDER = ["server", "catalog", "protocol", "client", "react", "react-dom", "react-native", "std", "cli", "devtools"];
  const rank = (name) => {
    const i = ORDER.indexOf(name.slice("@viewdat/".length));
    return i < 0 ? ORDER.length : i;
  };
  const sorted = [...packages.values()].sort((a, b) => rank(a.text) - rank(b.text) || a.text.localeCompare(b.text));
  writeFileSync(file, `${JSON.stringify(sorted, null, 2)}\n`);
}

/**
 * The index tables of each entry point quote a member's whole first paragraph. Keep its first sentence, so the table
 * scans as a list: the member's page has the rest. A summary that leads into an example (ends with ":") ends with "."
 * instead.
 */
function shortenIndexSummaries() {
  for (const file of pages().filter((f) => basename(f) === "index.md")) {
    const text = readFileSync(file, "utf8");
    const next = text.replace(/^(\| \[[^\]]+\]\([^)]+\) \| )(.*) \|$/gm, (_, head, summary) => `${head}${firstSentence(summary)} |`);
    if (next !== text) writeFileSync(file, next);
  }
}

/** The first sentence of a summary: up to a ". " outside code spans that a capital letter or a code span follows. */
function firstSentence(summary) {
  let code = false;
  for (let i = 0; i < summary.length; i++) {
    const c = summary[i];
    if (c === "`") code = !code;
    else if (!code && c === "." && summary[i + 1] === " " && /[A-Z`(]/.test(summary[i + 2] ?? "")) return summary.slice(0, i + 1);
  }
  return summary.replace(/:$/, ".");
}

/** Every generated page. */
function pages(dir = out) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? pages(join(dir, e.name)) : e.name.endsWith(".md") ? [join(dir, e.name)] : [],
  );
}

/**
 * Drops the sections that only repeat a signature's types: a "Parameters" or "Type Parameters" table without a
 * description column, and a "Returns" that is only the type, when they link to no other type. The signature right
 * above says the same; sections that describe something, or link to a type's page, are kept.
 */
function dropRepeatedTypes() {
  for (const file of pages()) {
    const text = readFileSync(file, "utf8");
    const keepIfLinked = (section) => (section.includes("](") ? section : "");
    const next = text
      .replace(/^#{2,6} (?:Type )?Parameters\n\n\| (?:Type )?Parameter \| (?:Type|Default value) \|\n(?:\|.*\|\n)+\n?/gm, keepIfLinked)
      .replace(/^#{2,6} Returns\n\n[^\n]+\n(?:\n(?=#|\*\*\*|$)|$)/gm, keepIfLinked);
    if (next !== text) writeFileSync(file, next);
  }
}

// The Python reference (docs/scripts/reference_python.py) needs uv. Without it, outside CI, a stub page
// stands in so `docs:dev` works with Node alone.
const py = spawnSync(
  "uv",
  ["run", "--project", "sdks/python", "--group", "docs", "python", "docs/scripts/reference_python.py", ...(check ? ["--check"] : [])],
  { cwd: repo, stdio: "inherit" },
);
if (py.error && !process.env.CI) {
  const dir = join(docs, "reference/python");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "index.md"), "# Python API\n\nGenerated by `pnpm docs:build` when [uv](https://docs.astral.sh/uv/) is installed.\n");
  console.warn("reference: uv not found, so the Python reference is a stub (install uv to generate it)");
} else if (py.status !== 0) {
  process.exit(py.status ?? 1);
}
