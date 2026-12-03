// Type-checks everything `tsc -b` doesn't build: each package's and SDK's tests (`*/test/tsconfig.json`), the
// devtools UI, and the examples. Projects are found by globbing, so a new package can't be forgotten.
// Run after `pnpm build` (tests resolve workspace packages through their built declarations): `pnpm typecheck:tests`.
import { spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const dirs = (parent) =>
  existsSync(join(root, parent))
    ? readdirSync(join(root, parent), { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => `${parent}/${e.name}`)
    : [];

const projects = [...["packages", "sdks"].flatMap(dirs).map((d) => `${d}/test`), "packages/devtools/ui", ...dirs("examples")].filter((d) =>
  existsSync(join(root, d, "tsconfig.json")),
);

const run = (project) =>
  new Promise((resolve) => {
    const child = spawn("tsc", ["--noEmit", "-p", project], { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", (d) => (output += d));
    child.stderr.on("data", (d) => (output += d));
    child.on("error", (e) => resolve({ project, code: 1, output: String(e) }));
    child.on("close", (code) => resolve({ project, code: code ?? 1, output }));
  });

const results = await Promise.all(projects.map(run));
const failed = results.filter((r) => r.code !== 0);
for (const r of failed) process.stderr.write(`\n✗ ${r.project}\n${r.output}`);
console.log(`typecheck:tests: ${results.length - failed.length}/${results.length} projects clean`);
process.exitCode = failed.length ? 1 : 0;
