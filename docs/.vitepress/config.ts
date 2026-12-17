import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitepress";

const repo = "https://github.com/jayson-clark/viewdat";
const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
/** Every package shares the version in the root VERSION file. */
const version = readFileSync(join(root, "VERSION"), "utf8").trim();
/** Pages outside docs/ (the spec, the changelog) import Vue; resolve it from this package. */
const vue = dirname(createRequire(import.meta.url).resolve("vue/package.json"));

/**
 * The site's pages, as repository paths → site paths. Pages are read where they live, so the
 * spec stays next to its schemas and fixtures and every file reads the same on GitHub.
 */
function route(file: string): string | undefined {
  if (file === "docs/index.md") return "index.md";
  if (file === "CHANGELOG.md") return "changelog.md";
  if (file === "spec/conformance/README.md") return "spec/conformance.md";
  if (/^docs\/(guide|contributing|reference)\/.+\.md$/.test(file)) return file.slice("docs/".length);
  if (/^spec\/[^/]+\.md$/.test(file)) return file;
  return undefined;
}

/** The generated reference's sidebars (`pnpm docs:build` writes them; see docs/scripts/reference.mjs). */
function referenceSidebar() {
  const ts = join(root, "docs/reference/typescript/typedoc-sidebar.json");
  const pyDir = join(root, "docs/reference/python");
  const python = existsSync(pyDir)
    ? readdirSync(pyDir)
        .filter((f) => f.endsWith(".md") && f !== "index.md")
        // The package itself first, then its submodules.
        .sort((a, b) => Number(b === "viewdat.md") - Number(a === "viewdat.md") || a.localeCompare(b))
        .map((f) => ({ text: f === "viewdat.md" ? "viewdat" : `viewdat.${f.slice(0, -3)}`, link: `/reference/python/${f.slice(0, -3)}` }))
    : [];
  return [
    { text: "Reference", items: [{ text: "Overview", link: "/reference/" }] },
    { text: "TypeScript", link: "/reference/typescript/", items: existsSync(ts) ? JSON.parse(readFileSync(ts, "utf8")) : [] },
    { text: "Python", link: "/reference/python/", items: python },
    { text: "Rust", items: [{ text: "docs.rs/viewdat", link: "https://docs.rs/viewdat" }] },
  ];
}

/** GitHub's heading ids, so `file.md#anchor` links work on the site and on GitHub alike. */
function slugify(text: string): string {
  return text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]/gu, "")
    .replace(/\s/g, "-");
}

/**
 * Relative links are written for GitHub (`../../spec/protocol.md#8-versioning`). On the site, a
 * link to a page becomes that page's route, and a link to any other repository file (a schema,
 * a fixture, a package README, source code) goes to the file on GitHub.
 */
function resolveRepoLink(href: string, from: string): string {
  if (/^[a-z][a-z0-9+.-]*:|^#|^\//i.test(href)) return href;
  const hash = href.indexOf("#");
  const path = hash < 0 ? href : href.slice(0, hash);
  const frag = hash < 0 ? "" : href.slice(hash);
  if (!path) return href;
  const abs = resolve(dirname(from), decodeURI(path));
  const file = relative(root, abs).split("\\").join("/");
  if (file.startsWith("..")) return href;
  const isDir = existsSync(abs) && statSync(abs).isDirectory();
  const readme = `${file.replace(/\/$/, "")}/README.md`;
  const page = isDir ? (existsSync(join(root, readme)) ? route(readme) : undefined) : route(file);
  if (page) return `/${page.replace(/(^|\/)index\.md$/, "$1").replace(/\.md$/, "")}${frag}`;
  return `${repo}/${isDir ? "tree" : "blob"}/main/${file}${frag}`;
}

export default defineConfig({
  // The generated reference gets its own page class (wider pages: theme/reference.css).
  transformPageData(page) {
    // The path before or after `rewrites` (docs/reference/... is served at /reference/...).
    const path = page.relativePath.replace(/^docs\//, "");
    if (path.startsWith("reference/") && path !== "reference/index.md") {
      page.frontmatter.pageClass = "reference";
    }
  },
  title: "Viewdat",
  description: "Server-driven native UI with a dumb, fast, safe client.",
  base: "/viewdat/",
  srcDir: "..",
  srcExclude: [
    "README.md",
    "CONTRIBUTING.md",
    "SECURITY.md",
    "LICENSE",
    ".github/**",
    "examples/**",
    "packages/**",
    "sdks/**",
    "scripts/**",
    "spec/conformance/fixtures/**",
    "spec/conformance/catalogs/**",
    "**/node_modules/**",
    "**/target/**",
    "**/.venv/**",
  ],
  rewrites: (id) => route(id) ?? id,
  cleanUrls: true,
  ignoreDeadLinks: "localhostLinks",
  lastUpdated: true,
  vite: { resolve: { alias: { vue } } },
  head: [
    [
      "link",
      {
        rel: "icon",
        type: "image/svg+xml",
        href: "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Crect width='32' height='32' rx='7' fill='%235b5bd6'/%3E%3Cpath d='M10 8h7a5 5 0 0 1 1.6 9.7L22 24h-3.6l-3-6H13.5v6H10z M13.5 11v4H17a2 2 0 0 0 0-4z' fill='white'/%3E%3C/svg%3E",
      },
    ],
  ],
  markdown: {
    anchor: { slugify },
    headers: { slugify },
    config(md) {
      // Pages are prose, not Vue templates: `{{` in text or inline code is literal.
      for (const rule of ["text", "code_inline"] as const) {
        const render = md.renderer.rules[rule];
        if (!render) continue;
        md.renderer.rules[rule] = (...args) => render(...args).replace(/\{\{/g, "&#123;&#123;");
      }
      md.core.ruler.push("viewdat_repo_links", (state) => {
        const env = state.env as { realPath?: string; path?: string };
        const from = env.realPath ?? env.path; // the source file; `path` is the rewritten one
        if (!from) return;
        for (const block of state.tokens) {
          for (const token of block.children ?? []) {
            if (token.type !== "link_open") continue;
            const href = token.attrGet("href");
            if (href) token.attrSet("href", resolveRepoLink(href, from));
          }
        }
      });
      // The generated reference quotes doc comments, whose examples (`<Button onPress={...} />`) aren't HTML:
      // show them as text and code, keeping only the anchors the generator writes.
      md.core.ruler.push("viewdat_reference_text", (state) => {
        const env = state.env as { realPath?: string; path?: string };
        if (!(env.realPath ?? env.path ?? "").includes("/docs/reference/")) return;
        for (const block of state.tokens) {
          if (block.type === "html_block") block.type = "code_block";
          for (const token of block.children ?? []) {
            if (token.type === "html_inline" && !/^<\/?a[\s>]/.test(token.content)) token.type = "text";
          }
        }
      });
    },
  },
  themeConfig: {
    nav: [
      { text: "Guide", link: "/guide/getting-started", activeMatch: "^/guide/" },
      { text: "Spec", link: "/spec/protocol", activeMatch: "^/spec/" },
      { text: "Reference", link: "/reference/", activeMatch: "^/reference/" },
      { text: "Contributing", link: "/contributing/", activeMatch: "^/contributing/" },
      { text: version, items: [{ text: "Changelog", link: "/changelog" }] },
    ],
    sidebar: {
      "/guide/": [
        {
          text: "Introduction",
          items: [
            { text: "What is Viewdat?", link: "/guide/overview" },
            { text: "Getting started", link: "/guide/getting-started" },
            { text: "Design", link: "/guide/design" },
          ],
        },
        {
          text: "Essentials",
          items: [
            { text: "Catalogs", link: "/guide/catalogs" },
            { text: "Interactivity", link: "/guide/interactivity" },
            { text: "Server SDKs", link: "/guide/server" },
            { text: "Client", link: "/guide/client" },
            { text: "Packages", link: "/guide/packages" },
          ],
        },
        {
          text: "Production",
          items: [
            { text: "Deployment", link: "/guide/deployment" },
            { text: "Security", link: "/guide/security" },
            { text: "Performance", link: "/guide/performance" },
            { text: "App Store compliance", link: "/guide/app-store" },
          ],
        },
        {
          text: "Tools",
          items: [
            { text: "Devtools", link: "/guide/devtools" },
            { text: "Building editors", link: "/guide/editors" },
          ],
        },
        {
          text: "Internals",
          items: [
            { text: "Architecture", link: "/guide/architecture" },
            { text: "Benchmarks", link: "/guide/benchmarks" },
          ],
        },
      ],
      "/reference/": referenceSidebar(),
      "/spec/": [
        {
          text: "Specification",
          items: [
            { text: "Protocol", link: "/spec/protocol" },
            { text: "HTTP transport", link: "/spec/http" },
            { text: "Streaming", link: "/spec/streaming" },
            { text: "Section references", link: "/spec/sections" },
            { text: "Tree diffing", link: "/spec/diff" },
            { text: "Catalog format", link: "/spec/catalog-format" },
            { text: "Conformance suite", link: "/spec/conformance" },
          ],
        },
      ],
      "/contributing/": [
        {
          text: "Contributing",
          items: [
            { text: "Overview", link: "/contributing/" },
            { text: "Development setup", link: "/contributing/development" },
            { text: "Testing", link: "/contributing/testing" },
            { text: "Changing the protocol", link: "/contributing/protocol" },
            { text: "Writing an SDK", link: "/contributing/new-sdk" },
            { text: "Documentation", link: "/contributing/docs" },
            { text: "Releasing", link: "/contributing/releasing" },
          ],
        },
      ],
    },
    socialLinks: [{ icon: "github", link: repo }],
    editLink: {
      // Serialized into the client bundle, so it can't use module variables.
      pattern: ({ filePath }) => `https://github.com/jayson-clark/viewdat/edit/main/${filePath}`,
      text: "Edit this page on GitHub",
    },
    search: { provider: "local" },
    outline: { level: [2, 3] },
    footer: {
      message: "Released under the MIT License.",
      copyright: "Copyright © 2026 Jayson Clark",
    },
  },
});
