#!/usr/bin/env node
// One version for every published package. The source of truth is the root `VERSION` file.
//
//   node scripts/version.mjs check          exit 1 unless every package agrees with VERSION
//   node scripts/version.mjs bump 1.1.0     write 1.1.0 to VERSION and every package (and lockfile entry)
//   node scripts/version.mjs get            print VERSION
//
// Covered: every non-private package.json under packages/ and sdks/typescript, the Python SDK
// (pyproject.toml, a hard-coded `__version__`, and the `viewdat` entries in uv.lock files), and the
// Rust SDK (Cargo.toml and the `viewdat` entries in Cargo.lock files). `workspace:` ranges between
// npm packages need no change: pnpm rewrites them to the exact version when publishing.

import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const rel = (p) => relative(root, p);
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

/**
 * A version location: read() returns the version found (or null), write(v) rewrites it. `spell` turns the
 * semver version into the form the file holds (both directions compare through it).
 */
function regexTarget(file, pattern, { label = rel(file), spell = (v) => v } = {}) {
  return {
    label,
    spell,
    read() {
      if (!existsSync(file)) return undefined;
      const m = readFileSync(file, "utf8").match(pattern);
      return m ? m[2] : null;
    },
    write(v) {
      const text = readFileSync(file, "utf8");
      writeFileSync(
        file,
        text.replace(pattern, (_, pre, _old, post) => `${pre}${spell(v)}${post}`),
      );
    },
  };
}

function npmTargets() {
  const dirs = [
    ...readdirSync(join(root, "packages"), { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => join(root, "packages", d.name)),
    join(root, "sdks/typescript"),
  ];
  const out = [];
  for (const dir of dirs) {
    const file = join(dir, "package.json");
    if (!existsSync(file)) continue;
    const pkg = JSON.parse(readFileSync(file, "utf8"));
    if (pkg.private) continue;
    out.push({
      label: `${rel(file)} (${pkg.name})`,
      spell: (v) => v,
      read: () => JSON.parse(readFileSync(file, "utf8")).version ?? null,
      write(v) {
        // Keep formatting: replace the first top-level "version" value only.
        const text = readFileSync(file, "utf8");
        writeFileSync(file, text.replace(/^(\s*"version":\s*")([^"]*)(")/m, `$1${v}$3`));
      },
    });
  }
  return out;
}

/** The `version = "..."` line of a `[[package]]` named `viewdat` in a Cargo.lock or uv.lock. */
const lockEntry = (file, options) => regexTarget(file, /(\[\[package\]\]\r?\nname = "viewdat"\r?\nversion = ")([^"]*)(")/, options);

/**
 * A version as Python spells it (PEP 440 normalized form), which uv writes to its lock files whatever pyproject.toml
 * says: `0.1.0-rc.3` is `0.1.0rc3`, `1.0.0-alpha.1` is `1.0.0a1`, `1.0.0-beta` is `1.0.0b0`. Applied to a version
 * already in that form, it changes nothing.
 */
function pep440(version) {
  const m = version.toLowerCase().match(/^(\d+(?:\.\d+)*)[-_.]?(?:(a|alpha|b|beta|c|rc|pre|preview)[-_.]?(\d*))?(\+.*)?$/);
  if (!m) return version;
  const [, release, pre, n, local = ""] = m;
  const tag = pre === undefined ? "" : ({ a: "a", alpha: "a", b: "b", beta: "b" }[pre] ?? "rc");
  return `${release}${pre === undefined ? "" : `${tag}${Number(n || 0)}`}${local}`;
}
const uvLock = (file) => lockEntry(file, { spell: pep440 });

function targets() {
  const list = [
    ...npmTargets(),
    regexTarget(join(root, "sdks/python/pyproject.toml"), /(\[project\][^[]*?\nversion\s*=\s*")([^"]*)(")/),
    regexTarget(join(root, "sdks/rust/Cargo.toml"), /(\[package\][^[]*?\nversion\s*=\s*")([^"]*)(")/),
  ];
  // Optional locations: checked only when they exist and hold a version.
  const optional = [
    regexTarget(join(root, "sdks/python/src/viewdat/__init__.py"), /(\n__version__\s*=\s*")([^"]*)(")/),
    uvLock(join(root, "sdks/python/uv.lock")),
    uvLock(join(root, "examples/server-python/uv.lock")),
    lockEntry(join(root, "sdks/rust/Cargo.lock")),
    lockEntry(join(root, "examples/server-rust/Cargo.lock")),
    lockEntry(join(root, "packages/bench/servers/rust/Cargo.lock")),
  ];
  for (const t of optional) {
    const v = t.read();
    if (v !== undefined && v !== null) list.push(t);
  }
  return list;
}

const versionFile = join(root, "VERSION");
const source = () => readFileSync(versionFile, "utf8").trim();

const [cmd, arg] = process.argv.slice(2);

if (cmd === "get") {
  console.log(source());
} else if (cmd === "check") {
  const want = source();
  if (!SEMVER.test(want)) {
    console.error(`✗ VERSION "${want}" is not a semver version`);
    process.exit(1);
  }
  const tag = process.env.RELEASE_TAG; // set by the release workflow: the pushed tag, e.g. v1.0.0
  const bad = [];
  if (tag !== undefined && tag !== `v${want}`) bad.push(`tag ${tag} doesn't match VERSION (expected v${want})`);
  const all = targets();
  for (const t of all) {
    const got = t.read();
    if (typeof got !== "string" || t.spell(got) !== t.spell(want))
      bad.push(`${t.label}: ${got === undefined ? "missing file" : got === null ? "no version found" : got}`);
  }
  if (bad.length) {
    console.error(`✗ ${bad.length} location(s) disagree with VERSION ${want}:\n${bad.map((b) => `  ${b}`).join("\n")}\nRun: pnpm version:bump ${want}`);
    process.exit(1);
  }
  console.log(`✓ ${all.length} locations at ${want}`);
} else if (cmd === "bump") {
  if (!arg || !SEMVER.test(arg)) {
    console.error("usage: node scripts/version.mjs bump <x.y.z>");
    process.exit(2);
  }
  writeFileSync(versionFile, `${arg}\n`);
  for (const t of targets()) {
    if (t.read() === null) {
      console.error(`✗ ${t.label}: no version found to rewrite`);
      process.exitCode = 1;
      continue;
    }
    t.write(arg);
    console.log(`  ${t.label} → ${arg}`);
  }
  console.log(`VERSION → ${arg}. Add a CHANGELOG.md entry, then: git commit -am "Release v${arg}" && git tag v${arg}`);
} else {
  console.error("usage: node scripts/version.mjs <check | bump <x.y.z> | get>");
  process.exit(2);
}
