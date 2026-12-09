#!/usr/bin/env node
// Opens a release PR: from an up-to-date main, makes branch release/vX.Y.Z, bumps every version, moves the
// "Unreleased" notes in CHANGELOG.md to a dated section, commits, pushes, and opens the PR with `gh`.
// Merging the PR (after CI) cuts the release: see .github/workflows/cut-release.yml.
//
//   pnpm release:prepare 0.2.0             the whole flow
//   pnpm release:prepare 0.2.0 --no-push   edit and commit on the branch only

import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const run = (cmd, args, opts = {}) => (execFileSync(cmd, args, { cwd: root, encoding: "utf8", stdio: ["inherit", "pipe", "inherit"], ...opts }) ?? "").trim();
const die = (msg) => {
  console.error(`✗ ${msg}`);
  process.exit(1);
};

const [version, ...flags] = process.argv.slice(2);
const push = !flags.includes("--no-push");
if (!version || !SEMVER.test(version)) die("usage: pnpm release:prepare <x.y.z> [--no-push]");

const current = readFileSync(join(root, "VERSION"), "utf8").trim();
if (version === current) die(`VERSION is already ${version}`);

// Start from a clean, current main.
if (run("git", ["status", "--porcelain"])) die("the working tree has changes: commit or stash them first");
if (run("git", ["branch", "--show-current"]) !== "main") die("run this on main");
run("git", ["fetch", "origin", "main", "--tags", "--quiet"]);
if (run("git", ["rev-parse", "HEAD"]) !== run("git", ["rev-parse", "origin/main"])) die("main isn't at origin/main: pull first");
if (run("git", ["tag", "--list", `v${version}`])) die(`tag v${version} already exists`);

// The changelog: Unreleased → ## [version] - date, and the compare links.
const file = join(root, "CHANGELOG.md");
const text = readFileSync(file, "utf8");
const head = "## [Unreleased]\n";
const at = text.indexOf(head);
if (at === -1) die('CHANGELOG.md has no "## [Unreleased]" heading');
const bodyStart = at + head.length;
const next = text.slice(bodyStart).search(/^## \[|^\[[^\]]+\]: /m);
const bodyEnd = next === -1 ? text.length : bodyStart + next;
const notes = text.slice(bodyStart, bodyEnd).trim();
if (!notes) die('"Unreleased" in CHANGELOG.md is empty: nothing to release');

const link = text.match(/^\[Unreleased\]: (\S+)\/compare\/\S+$/m);
if (!link) die("CHANGELOG.md has no [Unreleased]: <repo>/compare/... link");
const repo = link[1];
const date = new Date().toISOString().slice(0, 10);
let out = `${text.slice(0, bodyStart)}\n## [${version}] - ${date}\n\n${notes}\n\n${text.slice(bodyEnd)}`;
out = out.replace(link[0], `[Unreleased]: ${repo}/compare/v${version}...HEAD\n[${version}]: ${repo}/compare/v${current}...v${version}`);

const branch = `release/v${version}`;
run("git", ["switch", "-c", branch]);
writeFileSync(file, out);
run("node", ["scripts/version.mjs", "bump", version]);
console.log(run("node", ["scripts/version.mjs", "check"]));
run("git", ["commit", "-aqm", `Release v${version}`]);
console.log(`✓ ${branch}: committed "Release v${version}"`);

if (!push) process.exit(0);
run("git", ["push", "-u", "origin", branch], { stdio: "inherit" });
const pre = version.includes("-") ? "\n\nThis is a prerelease: npm `next`, and a GitHub prerelease." : "";
const body = `Releases v${version}. Merging this (once CI passes) tags the merge commit \`v${version}\` and starts the release workflow, whose publish jobs wait for approval.${pre}\n\n## Changelog\n\n${notes}\n`;
const url = run("gh", ["pr", "create", "--base", "main", "--head", branch, "--title", `Release v${version}`, "--label", "release", "--body", body]);
console.log(`✓ ${url}`);
