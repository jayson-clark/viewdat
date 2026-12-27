#!/usr/bin/env node
// Reading and cutting CHANGELOG.md, for the release scripts and workflows. No dependencies: the workflows run it
// before anything is installed.
//
//   node scripts/changelog.mjs notes 1.2.0    print that section; exit 1 if it is missing or empty

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const LINK = /^\[[^\]]+\]: /;

/** The body of the `## [name]` section, without its heading and link definitions; null when there is none. */
export function section(changelog, name) {
  const lines = changelog.split("\n");
  const start = lines.findIndex((l) => l.startsWith(`## [${name}]`));
  if (start === -1) return null;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((l) => l.startsWith("## ["));
  return rest
    .slice(0, end === -1 ? undefined : end)
    .filter((l) => !LINK.test(l))
    .join("\n")
    .trim();
}

/** Whether `version` has its dated heading, `## [1.2.0] - YYYY-MM-DD`. */
export const isDated = (changelog, version) => new RegExp(`^## \\[${version.replaceAll(".", "\\.")}\\] - \\d{4}-\\d{2}-\\d{2}$`, "m").test(changelog);

/** Moves the "Unreleased" notes to a section for `version`, and updates the compare links. */
export function cut(changelog, version, previous, date) {
  const head = "## [Unreleased]\n";
  const at = changelog.indexOf(head);
  if (at === -1) throw new Error('CHANGELOG.md has no "## [Unreleased]" heading');
  const notes = section(changelog, "Unreleased");
  if (!notes) throw new Error('"Unreleased" in CHANGELOG.md is empty: nothing to release');
  const link = changelog.match(/^\[Unreleased\]: (\S+)\/compare\/\S+$/m);
  if (!link) throw new Error("CHANGELOG.md has no [Unreleased]: <repo>/compare/... link");

  const bodyStart = at + head.length;
  const next = changelog.slice(bodyStart).search(/^## \[|^\[[^\]]+\]: /m);
  const rest = next === -1 ? "" : changelog.slice(bodyStart + next);
  const links = `[Unreleased]: ${link[1]}/compare/v${version}...HEAD\n[${version}]: ${link[1]}/compare/v${previous}...v${version}`;
  const text = `${changelog.slice(0, bodyStart)}\n## [${version}] - ${date}\n\n${notes}\n\n${rest}`.replace(link[0], links);
  return { text, notes };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [command, version] = process.argv.slice(2);
  if (command !== "notes" || !version) {
    console.error("usage: node scripts/changelog.mjs notes <version>");
    process.exit(2);
  }
  const notes = section(readFileSync(new URL("../CHANGELOG.md", import.meta.url), "utf8"), version);
  if (!notes) {
    console.error(`::error::CHANGELOG.md has no entry for ${version}`);
    process.exit(1);
  }
  console.log(notes);
}
