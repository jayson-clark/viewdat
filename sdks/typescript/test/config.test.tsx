/** @jsxImportSource @viewdat/server */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { components, createApp, type Logger } from "@viewdat/server";
import { toNodeListener } from "@viewdat/server/node";
import { shop } from "./shop.js";

const { Stack, Text } = components(shop);
const quiet: Logger = { warn: () => {}, error: () => {} };

function withEnv<T>(env: Record<string, string | undefined>, fn: () => T): T {
  const saved: Record<string, string | undefined> = {};
  for (const k of Object.keys(env)) {
    saved[k] = process.env[k];
    if (env[k] === undefined) delete process.env[k];
    else process.env[k] = env[k];
  }
  try {
    return fn();
  } finally {
    for (const k of Object.keys(saved)) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

describe("VIEWDAT_MODE", () => {
  const mode = (env: Record<string, string | undefined>, opts: { mode?: "development" | "production" } = {}) =>
    withEnv(env, () => createApp({ catalog: shop, logger: quiet, ...opts }).mode);

  it("selects the mode, ahead of NODE_ENV", () => {
    expect(mode({ VIEWDAT_MODE: "production", NODE_ENV: "development" })).toBe("production");
    expect(mode({ VIEWDAT_MODE: "development", NODE_ENV: "production" })).toBe("development");
  });
  it("defaults to production when unset, except NODE_ENV=development", () => {
    expect(mode({ VIEWDAT_MODE: undefined, NODE_ENV: "production" })).toBe("production");
    expect(mode({ VIEWDAT_MODE: undefined, NODE_ENV: "test" })).toBe("production");
    expect(mode({ VIEWDAT_MODE: undefined, NODE_ENV: undefined })).toBe("production");
    expect(mode({ VIEWDAT_MODE: "", NODE_ENV: "development" })).toBe("development");
    expect(mode({ VIEWDAT_MODE: undefined, NODE_ENV: "development" })).toBe("development");
  });
  it("trims surrounding whitespace, and is otherwise exact", () => {
    expect(mode({ VIEWDAT_MODE: "  development\n" })).toBe("development");
    expect(mode({ VIEWDAT_MODE: "   ", NODE_ENV: undefined })).toBe("production");
    expect(() => mode({ VIEWDAT_MODE: "Production" })).toThrow(/VIEWDAT_MODE/);
  });
  it("logs the resolved mode once at creation", () => {
    const lines: string[] = [];
    withEnv({ VIEWDAT_MODE: undefined, NODE_ENV: undefined }, () => createApp({ catalog: shop, logger: { ...quiet, info: (m) => lines.push(m) } }));
    expect(lines).toEqual([expect.stringMatching(/^mode: production \(from the default/)]);
  });
  it("throws on any other value, and an explicit option still wins", () => {
    expect(() => mode({ VIEWDAT_MODE: "staging" })).toThrow(/VIEWDAT_MODE must be "development" or "production", got "staging"/);
    expect(mode({ VIEWDAT_MODE: "production" }, { mode: "development" })).toBe("development");
  });
});

describe("version-function ETags and the user", () => {
  function make() {
    const app = createApp({ catalog: shop, mode: "production", logger: quiet, auth: (req) => ({ id: req.headers.get("authorization") ?? "anon" }) });
    const body = () => ({
      root: (
        <Stack id="r">
          <Text text="x" />
        </Stack>
      ),
    });
    app.view("/all", { version: () => "v1", render: body });
    app.view("/nouser", { version: () => "v1", varies: ["locale"], render: body });
    app.view("/user", { version: () => "v1", varies: ["user"], render: body });
    return app;
  }
  const tag = async (app: ReturnType<typeof make>, path: string, user: string) =>
    (
      await app.fetch(new Request(`https://x.test${path}`, { headers: { Authorization: user, "Viewdat-Protocol": "1.0", "Viewdat-Catalog": "shop@15" } }))
    ).headers.get("etag");

  it("differs per user unless varies excludes user", async () => {
    const app = make();
    expect(await tag(app, "/all", "u1")).not.toBe(await tag(app, "/all", "u2"));
    expect(await tag(app, "/user", "u1")).not.toBe(await tag(app, "/user", "u2"));
    expect(await tag(app, "/all", "u1")).toBe(await tag(app, "/all", "u1"));
    expect(await tag(app, "/nouser", "u1")).toBe(await tag(app, "/nouser", "u2"));
  });
  it("mixes in nothing without a user", async () => {
    const app = createApp({ catalog: shop, mode: "production", logger: quiet });
    app.view("/a", { version: () => "v1", render: () => ({ root: <Stack id="r" /> }) });
    const r = await app.fetch(new Request("https://x.test/a", { headers: { "Viewdat-Protocol": "1.0", "Viewdat-Catalog": "shop@15" } }));
    expect(r.status).toBe(200);
    expect(r.headers.get("etag")).toBeTruthy();
  });
});

describe("Vary names Viewdat-Locale only", () => {
  it("on 200 and 304", async () => {
    const app = createApp({ catalog: shop, mode: "production", logger: quiet });
    app.view("/a", { version: () => "v1", render: () => ({ root: <Stack id="r" /> }) });
    const h = { "Viewdat-Protocol": "1.0", "Viewdat-Catalog": "shop@15" };
    const first = await app.fetch(new Request("https://x.test/a", { headers: h }));
    expect(first.headers.get("vary")).toMatch(/Viewdat-Locale/);
    const again = await app.fetch(new Request("https://x.test/a", { headers: { ...h, "If-None-Match": first.headers.get("etag")! } }));
    expect(again.status).toBe(304);
    expect(again.headers.get("vary")).not.toMatch(/Accept-Language/);
  });
});

describe("toNodeListener with an app", () => {
  let server: ReturnType<typeof createServer> | undefined;
  afterEach(() => new Promise<void>((done) => (server ? server.close(() => done()) : done())));
  async function post(listener: ReturnType<typeof toNodeListener>, size: number) {
    server = createServer((req, res) => void listener(req, res));
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
    const port = (server.address() as AddressInfo).port;
    return (await fetch(`http://127.0.0.1:${port}/`, { method: "POST", body: "x".repeat(size) })).status;
  }
  it("defaults the body cap to the app's maxBodyBytes", async () => {
    const app = createApp({ catalog: shop, logger: quiet, maxBodyBytes: 10 });
    expect(app.maxBodyBytes).toBe(10);
    expect(await post(toNodeListener(app), 11)).toBe(413);
  });
  it("lets an explicit cap win, and still takes a fetch function", async () => {
    const app = createApp({ catalog: shop, logger: quiet, maxBodyBytes: 10 });
    expect(await post(toNodeListener(app, { maxBodyBytes: 5 }), 6)).toBe(413);
    expect(await post(toNodeListener(app.fetch, { maxBodyBytes: 5 }), 6)).toBe(413);
  });
});

describe("args conformance fixtures", () => {
  const dir = join(import.meta.dirname, "../../../spec/conformance/fixtures/args");
  const schemas: Record<string, z.ZodType> = {
    Item: z.object({ sku: z.string().regex(/^[A-Z]+$/), qty: z.number().int().min(1), note: z.string().max(10).optional() }),
    Filter: z.object({
      tags: z.array(z.string()).min(1).max(3),
      sort: z.enum(["name", "price"]).optional(),
      range: z.object({ min: z.number(), max: z.number() }).optional(),
      exact: z.boolean().optional(),
    }),
  };
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".json"))) {
    const fx = JSON.parse(readFileSync(join(dir, file), "utf8")) as { shape: string; cases: { name: string; args: Record<string, never>; valid: boolean }[] };
    describe(file, () => {
      const app = createApp({ catalog: shop, mode: "development", logger: quiet });
      const schema = schemas[fx.shape];
      it("has a schema for its shape", () => expect(schema).toBeDefined());
      app.event("item.add", { args: schema!, handler: () => [] });
      for (const c of fx.cases) {
        it(c.name, async () => {
          const res = await app.fetch(
            new Request("https://x.test/", {
              method: "POST",
              headers: { "Viewdat-Protocol": "1.0", "Viewdat-Catalog": "shop@15", "Content-Type": "application/json" },
              body: JSON.stringify({ event: "item.add", args: c.args }),
            }),
          );
          if (c.valid) expect(res.status).toBe(200);
          else {
            expect(res.status).toBe(400);
            expect((await res.json()).error.code).toBe("invalid_args");
          }
        });
      }
    });
  }
});
