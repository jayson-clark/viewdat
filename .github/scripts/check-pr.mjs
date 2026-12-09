#!/usr/bin/env node
// The changelog rules for a pull request into main (run by .github/workflows/pr.yml).
//
//   A release PR (branch release/vX.Y.Z) bumps VERSION to X.Y.Z, has a dated `## [X.Y.Z] - YYYY-MM-DD`
//   section, and leaves "Unreleased" empty. Every other PR leaves VERSION alone and adds a line under
//   "Unreleased", unless it has the `no-changelog` label or is a Renovate update.
//
// Env: BASE_SHA, HEAD_REF, LABELS (JSON array of names), AUTHOR.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

const { BASE_SHA, HEAD_REF = "", LABELS = "[]", AUTHOR = "" } = process.env;
if (!BASE_SHA) throw new Error("BASE_SHA is required");

const git = (...args) => execFileSync("git", args, { encoding: "utf8" });
const atBase = (file) => {
  try {
    return git("show", `${BASE_SHA}:${file}`);
  } catch {
    return "";
  }
};
const changed = git("diff", "--name-only", `${BASE_SHA}...HEAD`).split("\n").filter(Boolean);

/** The body of the `## [name]` section, without its heading and link definitions. */
function section(changelog, name) {
  const lines = changelog.split("\n");
  const start = lines.findIndex((l) => l.startsWith(`## [${name}]`));
  if (start === -1) return null;
  const out = [];
  for (const l of lines.slice(start + 1)) {
    if (l.startsWith("## [")) break;
    if (/^\[[^\]]+\]: /.test(l)) continue;
    out.push(l);
  }
  return out.join("\n").trim();
}

const errors = [];
const version = readFileSync("VERSION", "utf8").trim();
const changelog = readFileSync("CHANGELOG.md", "utf8");
const release = HEAD_REF.match(/^release\/v(.+)$/);

if (release) {
  if (release[1] !== version) errors.push(`branch ${HEAD_REF} doesn't match VERSION ${version}`);
  if (atBase("VERSION").trim() === version) errors.push(`VERSION is still ${version}: run pnpm release:prepare <version>`);
  if (!new RegExp(`^## \\[${version.replaceAll(".", "\\.")}\\] - \\d{4}-\\d{2}-\\d{2}$`, "m").test(changelog))
    errors.push(`CHANGELOG.md has no "## [${version}] - YYYY-MM-DD" section`);
  else if (!section(changelog, version)) errors.push(`the CHANGELOG.md section for ${version} is empty`);
  if (section(changelog, "Unreleased")) errors.push(`"Unreleased" in CHANGELOG.md should be empty in a release PR`);
  if (!changelog.includes(`[${version}]: `)) errors.push(`CHANGELOG.md has no [${version}] link`);
} else {
  if (changed.includes("VERSION")) errors.push("VERSION changes only in a release PR (branch release/vX.Y.Z, made by pnpm release:prepare)");
  const skip = JSON.parse(LABELS).includes("no-changelog") || AUTHOR === "renovate[bot]";
  if (!skip && section(changelog, "Unreleased") === section(atBase("CHANGELOG.md"), "Unreleased"))
    errors.push('Add a line under "Unreleased" in CHANGELOG.md, or add the no-changelog label if nothing user-visible changed');
}

if (errors.length) {
  for (const e of errors) console.log(`::error::${e}`);
  process.exit(1);
}
console.log(release ? `✓ release PR for ${version}` : "✓ changelog");
