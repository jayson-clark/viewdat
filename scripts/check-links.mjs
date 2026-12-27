// Checks the relative links of the docs, the spec and the root documents: the file exists, and so does the heading an
// `#anchor` names. VitePress finds a link to a missing page, but not one to a missing heading, and it never sees a link
// that GitHub follows. Runs in `pnpm docs:build`; no dependencies.
//
//   node scripts/check-links.mjs

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const CHECKED = /^(docs\/|spec\/|(README|CONTRIBUTING|SECURITY)\.md$)/;
/** Links to the repository's own files on GitHub are checked like relative ones. */
const ON_GITHUB = /^https:\/\/github\.com\/jayson-clark\/viewdat\/(?:blob|tree)\/main\//;

/** A heading's anchor, as GitHub and the site (docs/.vitepress/config.ts) make it. */
export const slugify = (text) =>
  text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/\s/g, "-");

/** The lines of a page without its code blocks and HTML comments, which hold neither headings nor links. */
function prose(markdown) {
  let fence;
  return markdown
    .replace(/<!--[\s\S]*?-->/g, (c) => c.replace(/[^\n]/g, ""))
    .split(/\r?\n/)
    .map((line) => {
      const mark = line.match(/^[\s>]*(`{3,}|~{3,})/)?.[1];
      if (fence) {
        if (mark?.startsWith(fence) && line.trim().endsWith(mark)) fence = undefined;
        return "";
      }
      fence = mark;
      return mark ? "" : line;
    });
}

/** The text a heading shows: what its links, code and emphasis hold, without their markup. */
function headingText(source) {
  return source
    .split(/(`+[^`]*`+)/)
    .map((part) =>
      part.startsWith("`")
        ? part.replace(/`/g, "")
        : part
            .replace(/!?\[([^\]]*)\](\([^)]*\)|\[[^\]]*\])/g, "$1")
            .replace(/<\/?[a-z][^>]*>/gi, "")
            .replace(/(?<![\p{L}\p{N}])(_{1,2})(\S(?:.*?\S)?)\1(?![\p{L}\p{N}])/gu, "$2"),
    )
    .join("");
}

/** Every anchor of a page: one per heading (a repeated one gets `-1`, `-2`), and any `id` written by hand. */
export function anchors(markdown) {
  const out = new Set();
  const seen = new Map();
  for (const line of prose(markdown)) {
    for (const [, id] of line.matchAll(/<[a-z][^>]*\s(?:id|name)="([^"]+)"/gi)) out.add(id);
    const heading = line.match(/^ {0,3}#{1,6}\s+(.*?)(?:\s+#+)?\s*$/);
    if (!heading) continue;
    const custom = heading[1].match(/\s*\{#([^}]+)\}$/);
    const slug = custom ? custom[1] : slugify(headingText(heading[1]));
    const n = seen.get(slug) ?? 0;
    seen.set(slug, n + 1);
    out.add(n ? `${slug}-${n}` : slug);
  }
  return out;
}

/** The link targets of a page, with the line each is on. */
export function links(markdown) {
  const out = [];
  prose(markdown).forEach((line, i) => {
    const text = line.replace(/(`+)(?:(?!\1).)+\1/g, "`code`");
    for (const m of text.matchAll(/\]\(\s*<?([^)\s>]+)|^ {0,3}\[[^\]^]+\]:\s*<?([^\s>]+)|\s(?:href|src)="([^"]+)"/g))
      out.push({ href: m[1] ?? m[2] ?? m[3], line: i + 1 });
  });
  return out;
}

/** The broken links of `files` (paths from `root`), as `file:line: what`. */
export function check(root, files) {
  const cache = new Map();
  const anchorsOf = (file) => cache.get(file) ?? cache.set(file, anchors(readFileSync(file, "utf8"))).get(file);
  const errors = [];
  for (const file of files) {
    for (const { href, line } of links(readFileSync(join(root, file), "utf8"))) {
      const own = href.replace(ON_GITHUB, "/");
      if (own === href && /^([a-z][a-z0-9+.-]*:|\/\/)/i.test(href)) continue;
      const [path, fragment] = own.split("#", 2);
      let target = join(root, file);
      if (path) {
        let local = decodeURIComponent(path.split("?")[0]);
        // `/guide/client` is a page of the site: its guide, contributing and reference pages are in docs/.
        if (own === href && local.startsWith("/")) {
          local = local.replace(/^\/(?=(guide|contributing|reference)\/)/, "/docs/");
          if (!existsSync(join(root, local))) local += ".md";
        }
        target = local.startsWith("/") ? join(root, local) : resolve(dirname(target), local);
      }
      const fail = (why) => errors.push(`${file}:${line}: ${href} (${why})`);
      if (relative(root, target).startsWith("..")) continue; // GitHub's own pages (`../../security`)
      if (!existsSync(target)) {
        fail("no such file");
        continue;
      }
      if (!fragment) continue;
      if (statSync(target).isDirectory()) target = join(target, "README.md");
      if (target.endsWith(".md") && !(existsSync(target) && anchorsOf(target).has(decodeURIComponent(fragment)))) fail("no such heading");
    }
  }
  return errors;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = fileURLToPath(new URL("..", import.meta.url));
  // Tracked and new files, so not the generated reference.
  const files = execFileSync("git", ["ls-files", "-co", "--exclude-standard", "*.md"], { cwd: root, encoding: "utf8" })
    .split("\n")
    .filter((f) => CHECKED.test(f) && existsSync(join(root, f)));
  const errors = check(root, files);
  if (errors.length) {
    console.error(`✗ ${errors.length} broken link(s):\n${errors.map((e) => `  ${e}`).join("\n")}`);
    process.exit(1);
  }
  console.log(`✓ links and anchors of ${files.length} pages`);
}
