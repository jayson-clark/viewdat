#!/usr/bin/env node
// Installs packed npm tarballs into a fresh project, the way a user would (npm, no workspace
// links), and imports every export of every package. Catches missing files, broken `exports`,
// unpublished workspace dependencies, and imports of devDependencies. `@viewdat/devtools` must also ship its
// built UI (`dist/ui`, added by its prepack).
//
//   node .github/scripts/pack-smoke.mjs <dir with *.tgz>
//
// React Native entry points (`@viewdat/react-native` and its subpaths, and every package's `./native`) are only resolved,
// not imported: React Native ships Flow source that Node can't load. The CLI's bin is run with `--help`.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const dir = resolve(process.argv[2] ?? "");
const tarballs = readdirSync(dir)
  .filter((f) => f.endsWith(".tgz"))
  .map((f) => join(dir, f));
if (!tarballs.length) throw new Error(`no tarballs in ${dir}`);

const manifests = tarballs.map((t) => JSON.parse(execFileSync("tar", ["-xzOf", t, "package/package.json"], { encoding: "utf8" })));
const project = mkdtempSync(join(tmpdir(), "viewdat-smoke-"));
// Peers a typical web + server app provides: react and react-dom, and every optional peer (`next`, `redis`, `zod`,
// `react-router`, ...) so the entry points that integrate them are really imported. React Native's peers
// are not installed (see above).
const nativeOnly = (name, sub) => name === "@viewdat/react-native" || sub === "./native";
const NATIVE_PEERS = /^(react-native|expo-.*|@react-navigation\/.*|@viewdat\/react-native)$/;
const optional = manifests
  .filter((m) => m.name !== "@viewdat/react-native")
  .flatMap((m) => Object.entries(m.peerDependencies ?? {}).filter(([name]) => m.peerDependenciesMeta?.[name]?.optional && !NATIVE_PEERS.test(name)))
  .map(([name, range]) => `${name}@${range}`);
const peers = ["react", "react-dom", ...new Set(optional)];
writeFileSync(join(project, "package.json"), JSON.stringify({ name: "smoke", private: true, type: "module" }));
const run = (cmd, args) => execFileSync(cmd, args, { cwd: project, stdio: "inherit" });
run("npm", ["install", "--no-audit", "--no-fund", "--legacy-peer-deps", ...tarballs, ...peers]);

const lines = [];
for (const m of manifests) {
  const subpaths = Object.keys(m.exports ?? { ".": null });
  for (const sub of subpaths) {
    if (sub === "./package.json") continue; // JSON needs an import attribute; resolution is covered by npm install
    const spec = sub === "." ? m.name : `${m.name}/${sub.replace(/^\.\//, "")}`;
    if (nativeOnly(m.name, sub)) lines.push(`import.meta.resolve(${JSON.stringify(spec)}); console.log("resolved", ${JSON.stringify(spec)});`);
    else lines.push(`await import(${JSON.stringify(spec)}); console.log("imported", ${JSON.stringify(spec)});`);
  }
}
writeFileSync(join(project, "smoke.mjs"), `${lines.join("\n")}\n`);
run("node", ["smoke.mjs"]);

if (manifests.some((m) => m.name === "@viewdat/devtools") && !existsSync(join(project, "node_modules/@viewdat/devtools/dist/ui/index.html"))) {
  throw new Error("@viewdat/devtools was packed without its UI (dist/ui/index.html)");
}

for (const m of manifests) {
  for (const bin of Object.keys(typeof m.bin === "string" ? { [m.name]: m.bin } : (m.bin ?? {}))) {
    run("npx", ["--no-install", bin, "--help"]);
  }
}
// The CLI alone, without any optional peer (zod included).
const alone = mkdtempSync(join(tmpdir(), "viewdat-smoke-cli-"));
writeFileSync(join(alone, "package.json"), JSON.stringify({ name: "smoke-cli", private: true }));
const CLI = ["@viewdat/cli", "@viewdat/catalog", "@viewdat/protocol"];
const cliTarballs = tarballs.filter((_, i) => CLI.includes(manifests[i].name));
execFileSync("npm", ["install", "--no-audit", "--no-fund", ...cliTarballs], { cwd: alone, stdio: "inherit" });
if (existsSync(join(alone, "node_modules/zod"))) throw new Error("the CLI's install brought zod, so this checks nothing");
execFileSync("npx", ["--no-install", "viewdat", "--help"], { cwd: alone, stdio: "inherit" });
console.log(`✓ ${manifests.length} packages installed and imported`);
