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
import { dirname, join, relative } from "node:path";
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

const SKIP = new Set(["./package.json", "./internal", "./jsx-runtime", "./jsx-dev-runtime"]);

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

const entries = entryPoints();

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
      paths: Object.fromEntries(entries.map((e) => [e.name, [e.file]])),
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
  // Markdown output for VitePress.
  outputFileStrategy: "modules",
  flattenOutputFiles: false,
  entryFileName: "index",
  hidePageHeader: true,
  hideBreadcrumbs: true,
  useCodeBlocks: true,
  parametersFormat: "table",
  interfacePropertiesFormat: "table",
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

console.log(`reference: ${entries.length} TypeScript entry points → ${relative(repo, out)}`);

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
