import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "@viewdat/cli";

const root = join(import.meta.dirname, "../../..");
const run = async (...argv: string[]) => {
  let out = "";
  let err = "";
  const code = await main(argv, { out: (s) => void (out += s), err: (s) => void (err += s) });
  return { code, out, err };
};

describe("viewdat compat", () => {
  const dir = mkdtempSync(join(tmpdir(), "viewdat-cli-"));
  const f = JSON.parse(readFileSync(join(root, "spec/conformance/fixtures/catalog-compat/removed-prop.json"), "utf8"));
  writeFileSync(join(dir, "old.json"), JSON.stringify(f.old));
  writeFileSync(join(dir, "new.json"), JSON.stringify(f.new));

  it("reports violations and exits 1", async () => {
    const r = await run("compat", join(dir, "old.json"), join(dir, "new.json"));
    expect(r.code).toBe(1);
    expect(r.err).toContain("removed_prop:Badge.max");
  });
  it("accepts a compatible pair", async () => {
    const r = await run("compat", join(dir, "old.json"), join(dir, "old.json"));
    expect(r.code).toBe(0);
  });
  it("prints usage on bad arguments", async () => {
    expect((await run("nope")).code).toBe(2);
  });
});

describe("viewdat export (built binary)", () => {
  it("exports a TypeScript catalog module to catalog.json", async () => {
    const { execFileSync } = await import("node:child_process");
    const bin = join(root, "packages/cli/dist/bin.js");
    const out = execFileSync(process.execPath, [bin, "export", join(import.meta.dirname, "fixtures/shop.catalog.ts")], { encoding: "utf8" });
    const json = JSON.parse(out);
    expect(json).toMatchObject({ name: "shop", version: 2, tokens: { tone: { neutral: 1, danger: 2 } } });
    expect(json.components.Text.props.properties.tone).toEqual({ $ref: "#/$defs/tokens.tone", "x-viewdat-since": 2 });
  });
});

describe("viewdat export --client", () => {
  it("writes the client's part, which the other commands refuse", async () => {
    const dir = mkdtempSync(join(tmpdir(), "viewdat-cli-"));
    const out = join(dir, "catalog.client.json");
    expect((await run("export", join(import.meta.dirname, "fixtures/shop.catalog.ts"), "--client", "--out", out)).code).toBe(0);
    const text = readFileSync(out, "utf8");
    expect(JSON.parse(text)).toMatchObject({ name: "shop", version: 2, client: true, components: { Text: { since: 1 } } });
    expect(text).not.toContain("props");
    for (const args of [
      ["check", out],
      ["gen", out, "--lang", "python"],
      ["compat", out, out],
    ]) {
      expect(await run(...args)).toMatchObject({ code: 1, err: expect.stringContaining("client catalog") });
    }
    rmSync(dir, { recursive: true });
  });
});

describe("viewdat sections export", () => {
  const app = join(import.meta.dirname, "fixtures/app.ts");
  it("prints the manifest of the default export, an `app` export, or a named one", async () => {
    const r = await run("sections", "export", "--app", app);
    expect(r).toEqual({ code: 0, out: '{"sections":["default"]}\n', err: "" });
    expect((await run("sections", "export", "--app", app, "--export", "other")).out).toBe('{"sections":["other"]}\n');
    const dir = mkdtempSync(join(tmpdir(), "viewdat-cli-"));
    const only = join(dir, "only.js");
    writeFileSync(only, `export const x = 1;\nexport const server = { sectionsManifest: () => ({}) };\n`);
    expect((await run("sections", "export", "--app", only)).out).toBe("{}\n"); // the first export that is an app
  });
  it("loads a .tsx app module (JSX) through tsx", async () => {
    const dir = mkdtempSync(join(tmpdir(), "viewdat-cli-"));
    const tsx = join(dir, "app.tsx");
    writeFileSync(
      tsx,
      `/** @jsx h */\nconst h = (type: string) => ({ type });\nconst el = (<div />) as unknown;\nexport const app = { sectionsManifest: () => ({ sections: typeof el }) };\n`,
    );
    expect(await run("sections", "export", "--app", tsx)).toMatchObject({ code: 0, out: '{"sections":"object"}\n' });
  });
  it("reports a missing module, a missing app, and a missing --app", async () => {
    expect(await run("sections", "export", "--app", "/nope/app.ts")).toMatchObject({ code: 1, err: expect.stringContaining("module not found") });
    expect(await run("sections", "export", "--app", join(import.meta.dirname, "fixtures/shop.catalog.ts"))).toMatchObject({
      code: 1,
      err: expect.stringContaining("no app export"),
    });
    expect(await run("sections", "export", "--app", app, "--export", "missing")).toMatchObject({ code: 1, err: expect.stringContaining('named "missing"') });
    expect((await run("sections", "export")).code).toBe(2);
  });
});

describe("CLI hardening", () => {
  const dir = mkdtempSync(join(tmpdir(), "viewdat-cli-"));

  it("rejects a missing flag value instead of swallowing the next argument, and unknown flags", async () => {
    const r = await run("gen", "x.json", "--lang", "--out", "x.py");
    expect(r.code).toBe(2);
    expect(r.err).toContain("--lang needs a value");
    expect((await run("export", "x.ts", "--out")).err).toContain("--out needs a value");
    expect((await run("export", "x.ts", "--nope", "1")).err).toContain("unknown option --nope");
  });

  it("validates flags per command", async () => {
    expect(await run("check", "x.json", "--out", "y")).toMatchObject({ code: 2, err: expect.stringContaining("viewdat check: unknown option --out") });
    expect((await run("compat", "a.json", "b.json", "--lang", "python")).code).toBe(2);
    expect((await run("export", "x.ts", "--lang", "python")).code).toBe(2);
    expect((await run("gen", "x.json", "--port", "1")).code).toBe(2);
    expect((await run("devtools", "--out", "x")).code).toBe(2);
  });

  it("checks one catalog with `check`", async () => {
    const fixture = join(import.meta.dirname, "fixtures/shop.catalog.ts");
    expect(await run("check", fixture)).toMatchObject({ code: 0, out: expect.stringContaining("is valid") });
    expect((await run("check")).code).toBe(2);
    expect((await run("compat", fixture)).code).toBe(2);
  });

  it("checks composed catalogs and reports include errors", async () => {
    const fixtures = join(import.meta.dirname, "fixtures");
    const ok = await run("check", join(fixtures, "composed.catalog.ts"));
    expect(ok).toMatchObject({ code: 0, out: expect.stringContaining("composed@3 is valid") });
    expect(JSON.parse((await run("export", join(fixtures, "composed.catalog.ts"))).out).components).toHaveProperty("Text");
    const bad = await run("check", join(fixtures, "collision.catalog.ts"));
    expect(bad.code).toBe(1);
    expect(bad.err).toContain('component "Text" from std collides with the one from the app');
    // The app lacks a token value std requires.
    writeFileSync(
      join(dir, "dangling.json"),
      JSON.stringify({
        name: "x",
        version: 1,
        minProtocol: "1.0",
        components: { A: { since: 1, props: { type: "object", properties: { t: { $ref: "#/$defs/tokens.tone" } } } } },
      }),
    );
    expect((await run("check", join(dir, "dangling.json"))).err).toContain("missing_token_group:A.t");
  });

  it("gen infers --lang from --out and needs one of them", async () => {
    const fixture = join(import.meta.dirname, "fixtures/shop.catalog.ts");
    const py = join(dir, "components.py");
    const rs = join(dir, "components.rs");
    expect((await run("gen", fixture, "--out", py)).code).toBe(0);
    expect(readFileSync(py, "utf8")).toContain("def Text(");
    expect((await run("gen", fixture, "--out", rs)).code).toBe(0);
    expect(readFileSync(rs, "utf8")).toContain("pub struct Text");
    expect(await run("gen", fixture)).toMatchObject({ code: 2, err: expect.stringContaining("--lang") });
    expect((await run("gen", fixture, "--out", join(dir, "components.txt"))).code).toBe(2);
  });

  it("validates catalog.json input", async () => {
    writeFileSync(join(dir, "bad.json"), JSON.stringify({ name: "shop", version: "2", components: [] }));
    writeFileSync(join(dir, "broken.json"), "{");
    const r = await run("check", join(dir, "bad.json"));
    expect(r.code).toBe(1);
    expect(r.err).toContain("not a catalog.json");
    expect(r.err).toContain("`version` must be a positive integer");
    expect((await run("gen", join(dir, "broken.json"), "--lang", "python")).err).toContain("not valid JSON");
  });

  it("gen takes --export (and --flag=value)", async () => {
    const fixture = join(import.meta.dirname, "fixtures/shop.catalog.ts");
    const r = await run("gen", fixture, "--lang=python", "--export", "catalog");
    expect(r.code).toBe(0);
    expect(r.out).toContain("def Text(");
    expect((await run("gen", fixture, "--lang", "python", "--export", "missing")).err).toContain('no catalog export named "missing"');
  });

  it("loads a catalog split over several TypeScript files", async () => {
    for (const type of ["module", "commonjs"]) {
      const dir = mkdtempSync(join(import.meta.dirname, "fixtures/tmp-"));
      try {
        writeFileSync(join(dir, "package.json"), JSON.stringify({ type }));
        writeFileSync(join(dir, "tokens.ts"), `export const tone: readonly string[] = ["neutral"];\n`);
        writeFileSync(join(dir, "text.ts"), `import { component } from "@viewdat/catalog";\nexport const Text = component({});\n`);
        writeFileSync(
          join(dir, "catalog.ts"),
          `import { defineCatalog } from "@viewdat/catalog";\nimport { tone } from "./tokens.js";\nimport { Text } from "./text";\n` +
            `export const catalog = defineCatalog({ name: "multi", version: 1, tokens: { tone }, components: { Text } });\n`,
        );
        expect(await run("check", join(dir, "catalog.ts"))).toEqual({ code: 0, out: "✓ multi@1 is valid\n", err: "" });
      } finally {
        rmSync(dir, { recursive: true });
      }
    }
  });

  it("allows widening the type (catalog-compat fixtures)", async () => {
    const f = JSON.parse(readFileSync(join(root, "spec/conformance/fixtures/catalog-compat/widened-type.json"), "utf8"));
    writeFileSync(join(dir, "w-old.json"), JSON.stringify(f.old));
    writeFileSync(join(dir, "w-new.json"), JSON.stringify(f.new));
    expect((await run("compat", join(dir, "w-old.json"), join(dir, "w-new.json"))).code).toBe(0);
  });
});

describe("viewdat devtools", () => {
  it("starts on --port 0, serves the UI's index.html, and stops on SIGINT", async () => {
    const ui = join(root, "packages/devtools/dist/ui/index.html");
    if (!existsSync(ui)) execFileSync("pnpm", ["--filter", "@viewdat/devtools", "build:ui"], { cwd: root, stdio: "ignore" });
    let out = "";
    const exit = main(["devtools", "--port", "0"], { out: (s) => void (out += s), err: () => {} });
    const url = await vi.waitFor(() => /http:\/\/127\.0\.0\.1:\d+/.exec(out)![0]);
    const res = await fetch(url);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("<title>Viewdat devtools</title>");
    process.emit("SIGINT");
    expect(await exit).toBe(0);
  });
  it("accepts a repeated --allow-origin", async () => {
    let out = "";
    const exit = main(["devtools", "--port", "0", "--allow-origin", "http://a.test:1", "--allow-origin=http://b.test:2"], {
      out: (s) => void (out += s),
      err: () => {},
    });
    await vi.waitFor(() => expect(out).toContain("Viewdat devtools"));
    process.emit("SIGINT");
    expect(await exit).toBe(0);
  });
  it("rejects a bad port", async () => {
    expect((await run("devtools", "--port", "99999")).code).toBe(2);
  });
});

describe("viewdat snapshot", () => {
  const dirs: string[] = [];
  afterEach(() => {
    vi.unstubAllGlobals();
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true });
  });
  const setup = async () => {
    const { createApp } = await import("@viewdat/server");
    const { catalog } = await import("./fixtures/shop.catalog.ts");
    const app = createApp({ catalog, mode: "production" });
    app.view("/home", {
      varies: ["locale", "catalog"],
      cache: "public, max-age=60",
      render: (ctx) => ({ root: { type: "Text", props: { text: `home ${ctx.client.locale}` } } }),
    });
    app.view("/promo", { varies: ["catalog"], cache: "public, max-age=60", render: () => null });
    app.view("/me", () => ({ root: { type: "Text", props: { text: "personal" } } }));
    const fetch = vi.fn((url: string | URL | Request, init?: RequestInit) => app.fetch(new Request(url, init)));
    vi.stubGlobal("fetch", fetch);
    const dir = mkdtempSync(join(tmpdir(), "viewdat-snap-"));
    dirs.push(dir);
    return { dir, fetch, catalogFile: join(import.meta.dirname, "fixtures/shop.catalog.ts") };
  };

  it("writes one snapshot per path and locale, as a signed-out client of the catalog", async () => {
    const { dir, catalogFile } = await setup();
    const out = join(dir, "snapshots.json");
    const r = await run(
      "snapshot",
      "--base-url",
      "https://api.test",
      "--catalog",
      catalogFile,
      "--locale",
      "en",
      "--locale",
      "fr",
      "--out",
      out,
      "/home",
      "/promo",
    );
    expect(r.err).toContain("wrote");
    expect(r.code).toBe(0);
    const snaps = JSON.parse(readFileSync(out, "utf8"));
    expect(snaps).toHaveLength(4);
    expect(snaps[0]).toMatchObject({ path: "/home", catalog: "shop@2", locale: "en", document: { path: "/home", root: { props: { text: "home en" } } } });
    expect(snaps[0].etag).toMatch(/^"/);
    expect(snaps[1]).toMatchObject({ path: "/promo", document: null, locale: "en" });
    expect(snaps[2]).toMatchObject({ path: "/home", locale: "fr", document: { root: { props: { text: "home fr" } } } });
  });

  it("loads several paths at once, and keeps their order", async () => {
    const { takeSnapshots } = await import("@viewdat/cli");
    const { catalogJson } = await import("./fixtures/shop.catalog.ts").then((m) => ({ catalogJson: { name: m.catalog.name, version: m.catalog.version } }));
    let inFlight = 0;
    let most = 0;
    const paths = Array.from({ length: 12 }, (_, i) => `/p${i}`);
    const fetch = async (url: string | URL | Request) => {
      inFlight++;
      most = Math.max(most, inFlight);
      const path = new URL(String(url)).pathname;
      await new Promise((r) => setTimeout(r, (12 - Number(path.slice(2))) * 2)); // later paths answer first
      inFlight--;
      return Response.json({ viewdat: "1.0", path, root: null }, { headers: { "Content-Type": "application/vnd.viewdat+json" } });
    };
    const snaps = await takeSnapshots({
      baseUrl: "https://api.test",
      catalog: catalogJson as never,
      paths,
      locales: ["en"],
      fetch: fetch as typeof globalThis.fetch,
    });
    expect(snaps.map((s) => s.path)).toEqual(paths);
    expect(most).toBe(8);
  });

  it("refuses a private document unless --allow-private", async () => {
    const { catalogFile } = await setup();
    const refused = await run("snapshot", "--base-url", "https://api.test", "--catalog", catalogFile, "--locale", "en", "/me");
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("can't be bundled");
    const allowed = await run("snapshot", "--base-url", "https://api.test", "--catalog", catalogFile, "--locale", "en", "--allow-private", "/me");
    expect(allowed.code).toBe(0);
    expect(JSON.parse(allowed.out)[0].document.root.props.text).toBe("personal");
  });

  it("refuses a value on a switch", async () => {
    const r = await run("snapshot", "--allow-private=false", "/me");
    expect(r).toMatchObject({ code: 2, err: "--allow-private takes no value\n" });
  });

  it("needs a base URL, a catalog, a locale, and paths", async () => {
    expect((await run("snapshot", "/home")).code).toBe(2);
    expect((await run("snapshot", "--base-url", "https://x", "--catalog", "c.json", "--locale", "en")).code).toBe(2);
  });
});

describe("viewdat render-worker init", () => {
  it("writes a worker script that imports the registry, and never overwrites", async () => {
    const dir = mkdtempSync(join(tmpdir(), "viewdat-worker-"));
    const out = join(dir, "worker.tsx");
    expect((await run("render-worker", "init", "--out", out, "--registry", "./app/registry", "--export", "appRegistry")).code).toBe(0);
    const text = readFileSync(out, "utf8");
    expect(text).toContain('import { appRegistry } from "./app/registry";');
    expect(text).toContain("await serveRenderWorker({ registry: appRegistry });");
    const again = await run("render-worker", "init", "--out", out);
    expect(again.code).toBe(1);
    expect(again.err).toContain("exists");
    rmSync(dir, { recursive: true });
  });
});
