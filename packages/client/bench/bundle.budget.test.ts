import { expect, it } from "vitest";
import { build, type Metafile, type Plugin } from "esbuild";
import { gzipSync } from "node:zlib";
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

/**
 * Bundle budget: a production web client built from a fixed catalog.json (bench/catalog.fixture.json, so catalog growth does not count against the client)
 * must not contain zod (or the dev-only schema validator), and its main chunk stays under a
 * gzip byte budget. Bundled from source with esbuild, the way an app bundler would.
 */
const repo = fileURLToPath(new URL("../../../", import.meta.url));
const BUDGET_GZIP_BYTES = 19.5 * 1024; // main chunk measured 18,700 B gzip on 2026-12-03; observation, persistence, channels, and theme fetching are separate chunks. ~6% headroom
// Measured 18,280 B on 2026-12-14, up from 14,381 B: Select, DateField, Video, Embed, blurhash decoding, layers,
// order, and breakpoint maps on style props, with the example catalog.json their props grow. std's own catalog no
// longer comes along (the theme takes only its tokens). Then 19,720 B on 2026-12-17, after Region (its component,
// nested views, and its script requirement) and the shared view-path checks. ~4% headroom.
const STD_BUDGET_GZIP_BYTES = 20.5 * 1024;

/** `@viewdat/<pkg>[/<sub>]` → packages/<pkg>/src/<sub|index>.ts, like the vitest aliases. */
const sources: Plugin = {
  name: "viewdat-sources",
  setup(b) {
    b.onResolve({ filter: /^@viewdat\/[a-z-]+(\/.*)?$/ }, (args) => {
      const [, pkg, sub] = /^@viewdat\/([a-z-]+)(?:\/(.+))?$/.exec(args.path)!;
      const base = `${repo}packages/${pkg}/src/${sub ?? "index"}`;
      return { path: existsSync(`${base}.ts`) ? `${base}.ts` : `${base}.tsx` };
    });
  },
};

async function bundle(entry: string, opts: { splitting?: boolean; fromDist?: boolean } = {}): Promise<{ main: Uint8Array; total: number; inputs: string[] }> {
  const r = await build({
    stdin: { contents: entry, resolveDir: repo, loader: "ts", sourcefile: "entry.ts" },
    bundle: true,
    write: false,
    splitting: opts.splitting ?? true,
    format: "esm",
    platform: "browser",
    outdir: "/out",
    minify: true,
    metafile: true,
    external: ["react", "react-dom", "react/jsx-runtime"],
    define: { "process.env.NODE_ENV": '"production"' },
    plugins: opts.fromDist ? [] : [sources],
    logLevel: "silent",
  });
  const meta = r.metafile as Metafile;
  const mainName = Object.entries(meta.outputs).find(([, o]) => o.entryPoint)![0];
  const main = r.outputFiles.find((f) => f.path.endsWith(mainName.replace(/^.*\//, "")))!.contents;
  return { main, total: r.outputFiles.reduce((n, f) => n + f.contents.byteLength, 0), inputs: Object.keys(meta.inputs) };
}

it("a production client built with catalog.json has no zod and fits the budget", async () => {
  const { main, total, inputs } = await bundle(`
    import { createClient } from "@viewdat/client";
    import catalog from "./packages/client/bench/catalog.fixture.json";
    export const client = createClient({ baseUrl: "https://api.example.com/ui", catalog, platform: "web", streaming: { progressive: true, channels: true } });
  `);
  const gz = gzipSync(main).byteLength;
  console.log(`client main chunk: ${main.byteLength} B, ${gz} B gzip; all chunks ${total} B`);
  expect(inputs.filter((p) => p.includes("node_modules/zod") || p.includes("/zod/"))).toEqual([]);
  expect(inputs.filter((p) => p.includes("validators.generated") || p.includes("dev/validator"))).toEqual([]);
  expect(inputs.some((p) => p.includes("packages/catalog/src/define"))).toBe(false);
  expect(gz).toBeLessThan(BUDGET_GZIP_BYTES);
});

it("std's components and theme bring no zod, and a registry from catalog.json needs none", async () => {
  const { main, inputs } = await bundle(
    `
    import { createRegistry } from "@viewdat/react";
    import { catalogFromJson } from "@viewdat/catalog/runtime";
    import { stdComponents } from "@viewdat/std/web";
    import { stdTheme } from "@viewdat/std/client";
    import json from "./examples/catalog/catalog.client.json";
    export const registry = (own) => createRegistry(catalogFromJson(json), { ...stdComponents(), ...own });
    export { stdTheme };
  `,
    { splitting: false },
  );
  const gz = gzipSync(main).byteLength;
  console.log(`std web registry and theme, with the React runtime: ${gz} B gzip`);
  expect(inputs.filter((p) => p.includes("zod"))).toEqual([]);
  expect(gz).toBeLessThan(STD_BUDGET_GZIP_BYTES);
});

// The script a server-rendered page loads to hydrate (performance.md, Budgets): the web client, std's registry and
// theme, and catalog.client.json; React itself is the app's and not counted. Measured 43,185 B on 2026-12-17 (the same page
// with the TypeScript catalog: 139,210 B, almost all zod), then 46,189 B after std's Region (and its schema in
// catalog.json), prefetch hints, onPersist, and trees kept across refreshes, then
// 40,548 B on 2026-12-21 with the client's part of the catalog (no schemas). ~6% headroom.
const HYDRATION_BUDGET_GZIP_BYTES = 42 * 1024;

it("a server-rendered page's hydration script, with std and catalog.client.json, has no zod and fits the budget", async () => {
  const { main, inputs } = await bundle(`
    import { createClient, ViewdatProvider, ViewdatView, createRegistry, readDocumentScript } from "@viewdat/react-dom";
    import { catalogFromJson } from "@viewdat/catalog/runtime";
    import { stdComponents } from "@viewdat/std/web";
    import { stdTheme } from "@viewdat/std/client";
    import json from "./examples/catalog/catalog.client.json";
    const catalog = catalogFromJson(json);
    export const page = [createClient({ baseUrl: "https://api.example.com/ui", catalog }), ViewdatProvider, ViewdatView, readDocumentScript, createRegistry(catalog, stdComponents()), stdTheme];
  `);
  const gz = gzipSync(main).byteLength;
  console.log(`hydration script (web client, std, catalog.client.json): ${gz} B gzip`);
  expect(inputs.filter((p) => p.includes("zod"))).toEqual([]);
  // Development-only code (the hydration setup check, console warnings) is behind `devBuild`, which folds away.
  const text = new TextDecoder().decode(main);
  expect(text).not.toContain("hydration_mismatch");
  expect(text).not.toContain("[viewdat]");
  expect(gz).toBeLessThan(HYDRATION_BUDGET_GZIP_BYTES);
});

// The loader a page that loads its client late runs first (hydrateOn): it must stay a few hundred bytes, and must not
// pull in the client or React. Measured 408 B on 2026-12-17; ~10% headroom.
const LOADER_BUDGET_GZIP_BYTES = 450;

it("the late-hydration loader is tiny and standalone", async () => {
  const { main, inputs } = await bundle(`
    import { hydrateOn } from "@viewdat/react-dom/loader";
    const client = "/assets/client.js";
    hydrateOn("interaction", () => import(client));
  `);
  const gz = gzipSync(main).byteLength;
  console.log(`late-hydration loader: ${gz} B gzip`);
  expect(inputs.filter((p) => p.includes("packages/") && !p.includes("react-dom/src/loader"))).toEqual([]);
  expect(gz).toBeLessThan(LOADER_BUDGET_GZIP_BYTES);
});

it("the zod check can fail: the catalog package root does pull in zod", async () => {
  const { inputs } = await bundle(`import { defineCatalog } from "@viewdat/catalog"; console.log(defineCatalog);`);
  expect(inputs.some((p) => p.includes("zod"))).toBe(true);
});

it("a production bundle has client.validate off (the dev validator is not even reachable)", async () => {
  const { main } = await bundle(
    `
    import { createClient } from "@viewdat/client";
    import catalog from "./packages/client/bench/catalog.fixture.json";
    export const validate = createClient({ baseUrl: "https://api.example.com/ui", catalog, platform: "web" }).validate;
  `,
    { splitting: false },
  );
  const mod = await import(`data:text/javascript;base64,${Buffer.from(main).toString("base64")}`);
  expect(mod.validate).toBe(false);
});

it("bundling the built dist through the package exports map works and fits the budget", async () => {
  const dist = `${repo}packages/client/dist/index.js`;
  expect(existsSync(dist), "run `pnpm build` first").toBe(true);
  const { main, inputs } = await bundle(
    `
    import { createClient } from "./packages/client/dist/index.js";
    import catalog from "./packages/client/bench/catalog.fixture.json";
    export const client = createClient({ baseUrl: "https://api.example.com/ui", catalog, platform: "web", streaming: { progressive: true, channels: true } });
  `,
    { fromDist: true },
  );
  expect(inputs.filter((p) => p.includes("zod"))).toEqual([]);
  expect(inputs.some((p) => p.includes("catalog/dist/runtime"))).toBe(true);
  expect(gzipSync(main).byteLength).toBeLessThan(BUDGET_GZIP_BYTES);
});
