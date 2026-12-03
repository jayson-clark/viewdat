/** @jsxImportSource @viewdat/server */
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { components, createApp, type Logger } from "@viewdat/server";
import { shop } from "./shop.js";

const { Text } = components(shop);
const quiet: Logger = { warn: () => {}, error: () => {} };

function makeApp() {
  const app = createApp({ catalog: shop, mode: "production", logger: quiet, authorizePreview: () => true });
  app.section("recs", {
    params: z.object({ limit: z.number().int().min(1).max(24).default(8) }),
    meta: { label: "Recommended", icon: "sparkles" },
    render: (_c, { limit }) => <Text text={`recs ${limit}`} />,
  });
  app.section("plain", { render: () => <Text text="plain" /> });
  app.section("a.b", { render: () => <Text text="b" /> });
  return app;
}

describe("the manifest", () => {
  it("is compact JSON with sorted keys, params as JSON Schema ({type: object} without), meta unchanged", async () => {
    const app = makeApp();
    const m = app.sectionsManifest();
    expect(Object.keys(m.sections)).toEqual(["a.b", "plain", "recs"]);
    expect(m.sections.plain).toEqual({ params: { type: "object" } });
    expect(m.sections.recs!.meta).toEqual({ label: "Recommended", icon: "sparkles" });
    const p = m.sections.recs!.params as { type: string; properties: { limit: Record<string, unknown> }; required?: string[] };
    expect(p.type).toBe("object");
    expect(p.properties.limit).toMatchObject({ type: "integer", minimum: 1, maximum: 24, default: 8 });
    expect(p.required ?? []).not.toContain("limit"); // it has a default, so it's optional input
    const text = JSON.stringify(m);
    expect(text).not.toMatch(/\s/);
    expect(text.startsWith('{"sections":{"a.b":{"params":{"type":"object"}},"plain":')).toBe(true);
    expect(text).toContain('"recs":{"meta":{"icon":"sparkles","label":"Recommended"},"params":{');
    const res = await app.fetch(new Request("http://x/_viewdat/sections"));
    expect(res.headers.get("content-type")).toBe("application/json");
    expect(await res.text()).toBe(text);
  });
});

describe("endpoints", () => {
  it("enabled without authorize is a startup error; off by default", async () => {
    expect(() => createApp({ catalog: shop, authorizePreview: {} as never })).toThrow(/authorize/);
    const off = createApp({ catalog: shop, logger: quiet });
    expect((await off.fetch(new Request("http://x/_viewdat/sections"))).status).toBe(404);
  });

  it("serve under the base path, and preview with params and defaults", async () => {
    const app = createApp({ catalog: shop, mode: "production", logger: quiet, basePath: "/ui", authorizePreview: () => true });
    app.section("recs", { params: z.object({ limit: z.number().int().default(8) }), render: (_c, { limit }) => <Text text={`recs ${limit}`} /> });
    expect((await app.fetch(new Request("http://x/_viewdat/sections"))).status).toBe(404);
    expect((await app.fetch(new Request("http://x/ui/_viewdat/sections"))).status).toBe(200);
    const preview = (body: unknown) =>
      app.fetch(
        new Request("http://x/ui/_viewdat/sections/recs/preview", {
          method: "POST",
          headers: { "Content-Type": "application/json", "Viewdat-Protocol": "1.0" },
          body: JSON.stringify(body),
        }),
      );
    expect(await (await preview({})).json()).toEqual({ node: { type: "Text", props: { text: "recs 8" } } });
    expect(await (await preview({ params: { limit: 3 } })).json()).toEqual({ node: { type: "Text", props: { text: "recs 3" } } });
    expect((await preview({ params: { limit: "x" } })).status).toBe(400);
  });

  it("run authorize with the request's context", async () => {
    const seen: string[] = [];
    const app = createApp({
      catalog: shop,
      logger: quiet,
      auth: (r) => ({ id: r.headers.get("x-user") ?? "anon" }),
      authorizePreview: (ctx) => (seen.push(ctx.user.id), ctx.user.id === "admin"),
    });
    expect((await app.fetch(new Request("http://x/_viewdat/sections", { headers: { "x-user": "bob" } }))).status).toBe(403);
    expect((await app.fetch(new Request("http://x/_viewdat/sections", { headers: { "x-user": "admin" } }))).status).toBe(200);
    expect(seen).toEqual(["bob", "admin"]);
  });
});
