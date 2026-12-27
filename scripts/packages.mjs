#!/usr/bin/env node
// The published npm packages: every package under packages/, and the TypeScript SDK, that isn't private.
//
//   node scripts/packages.mjs pack <dir>    `pnpm pack` each of them into <dir>

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));

/** The directory of each published package. */
export function publicPackages() {
  const dirs = [...readdirSync(join(root, "packages")).map((d) => join(root, "packages", d)), join(root, "sdks/typescript")];
  return dirs.filter((dir) => {
    const manifest = join(dir, "package.json");
    return existsSync(manifest) && !JSON.parse(readFileSync(manifest, "utf8")).private;
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [command, out] = process.argv.slice(2);
  if (command !== "pack" || !out) {
    console.error("usage: node scripts/packages.mjs pack <dir>");
    process.exit(2);
  }
  // `pnpm pack` rewrites `workspace:` ranges to versions and runs `prepack`, as `pnpm publish` does.
  for (const dir of publicPackages()) execFileSync("pnpm", ["pack", "--pack-destination", resolve(out)], { cwd: dir, stdio: "inherit" });
}
