/** @jsxImportSource @viewdat/server */
import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { components, createApp, ops, refresh, section, server, type Logger, type SourceDocument } from "@viewdat/server";
import { Encoder } from "../src/encode.js";
import { canonicalize } from "./helpers.js";
import { jcs } from "../src/jcs.js";
import { testClient } from "@viewdat/server/testing";
import { shop } from "./shop.js";

const dir = join(import.meta.dirname, "../../../spec/conformance/fixtures/expand");
const fixtures = readdirSync(dir)
  .filter((f) => f.endsWith(".json"))
  .flatMap((file) => {
    const data = JSON.parse(readFileSync(join(dir, file), "utf8"));
    return (Array.isArray(data) ? data : [data]).map((fx) => ({ file, fx }));
  });

function quietLogger() {
  const lines: string[] = [];
  const logger: Logger = { warn: (m) => lines.push(`warn: ${m}`), error: (m) => lines.push(`error: ${m}`) };
  return { lines, logger };
}

describe("expand conformance fixtures", () => {
  for (const { file, fx } of fixtures) {
    it(`${file}: ${fx.description}`, async () => {
      const { logger } = quietLogger();
      const app = createApp({ catalog: shop, mode: fx.mode ?? "production", logger });
      for (const [name, s] of Object.entries(fx.sections as Record<string, { output?: unknown; error?: string }>)) {
        app.section(name, {
          render: () => {
            if (s.error) throw new Error(`stub ${s.error}`);
            return s.output as never;
          },
        });
      }
      const run = testClient(app).expand(fx.source as SourceDocument);
      if (fx.expect.error) {
        await expect(run).rejects.toMatchObject({ code: fx.expect.error });
      } else {
        expect(jcs(canonicalize(await run, "Document"))).toBe(jcs(fx.expect.document));
      }
    });
  }
});

describe("section expansion", () => {
  const { Stack, Text, Button } = components(shop);

  it("expands siblings concurrently and keeps their order", async () => {
    const app = createApp({ catalog: shop, mode: "development", logger: quietLogger().logger });
    const started: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    app.section("slow", {
      params: z.object({ n: z.number() }),
      render: async (_ctx, { n }) => {
        started.push(`slow${n}`);
        await gate;
        return <Text text={`slow${n}`} />;
      },
    });
    const doc = testClient(app).expand({ path: "/", root: <Stack>{[section("slow", { n: 1 }), section("slow", { n: 2 }), <Text text="static" />]}</Stack> });
    await Promise.resolve();
    expect(started).toEqual(["slow1", "slow2"]); // both started before either finished
    release();
    expect(canonicalize(await doc, "Document").root!.children!.map((c) => c.props!.text)).toEqual(["slow1", "slow2", "static"]);
  });

  it("validates params, applies defaults, and reports invalid_params", async () => {
    const app = createApp({ catalog: shop, mode: "development", logger: quietLogger().logger });
    app.section("recs", {
      params: z.object({ limit: z.number().int().default(8) }),
      render: (_ctx, { limit }) => <Text text={`limit ${limit}`} />,
    });
    const ok = await testClient(app).expand({ path: "/", root: <Stack>{section("recs")}</Stack> });
    expect((ok.root as unknown as { children: { props: { text: string } }[] }).children[0]!.props.text).toBe("limit 8");
    await expect(testClient(app).expand({ path: "/", root: <Stack>{section("recs", { limit: "x" })}</Stack> })).rejects.toMatchObject({
      code: "invalid_params",
    });
  });

  it("warns in development when the output id wins over the reference id", async () => {
    const { lines, logger } = quietLogger();
    const app = createApp({ catalog: shop, mode: "development", logger });
    app.section("badge", { render: () => <Text id="inner" text="x" /> });
    await testClient(app).expand({ path: "/", root: <Stack>{section("badge", undefined, { id: "outer" })}</Stack> });
    expect(lines.join("\n")).toMatch(/"inner" wins.*"outer" was ignored/);
  });

  it("gives sections ctx.sectionId and ctx.section(), and stamps nested ids", async () => {
    const app = createApp({ catalog: shop, mode: "development" });
    app.section("row", {
      params: z.object({ sku: z.string() }),
      render: (ctx, { sku }) => <Button id={`${ctx.sectionId}-${sku}`} label="Dismiss" onPress={server("recs.dismiss", { args: { sku } })} />,
    });
    app.section("recs", {
      render: async (ctx) => <Stack>{await ctx.section("row", { sku: "A" })}</Stack>,
    });
    const doc = await testClient(app).expand({ path: "/", root: <Stack id="root">{section("recs", undefined, { id: "home-recs" })}</Stack> });
    expect(canonicalize(doc, "Document").root!.children![0]).toEqual({
      type: "Stack",
      id: "home-recs",
      $src: { section: "recs", ref: "home-recs", path: "root.children.0" },
      children: [
        {
          type: "Button",
          id: "home-recs-A",
          props: { label: "Dismiss" },
          on: { press: { do: "server", event: "recs.dismiss", args: { sku: "A" }, sectionId: "home-recs" } },
        },
      ],
    });
  });

  it("stamps server actions in the nodes of optimistic ops", async () => {
    const app = createApp({ catalog: shop, mode: "development" });
    app.section("row", {
      render: () => <Button id="r" label="x" onPress={server("a", { optimistic: [ops.insert("list", <Button id="t" label="y" onPress={server("b")} />)] })} />,
    });
    const doc = await testClient(app).expand({ path: "/", root: <Stack id="root">{section("row", undefined, { id: "sec" })}</Stack> });
    const press = (canonicalize(doc, "Document").root!.children![0] as any).on.press;
    expect(press.sectionId).toBe("sec");
    expect(press.optimistic[0].nodes[0].on.press).toEqual({ do: "server", event: "b", sectionId: "sec" });
  });

  it("rejects a section reference in optimistic ops, in production too", () => {
    for (const mode of ["development", "production"] as const) {
      const bad = server("a", { optimistic: [ops.insert("list", section("row") as never)] });
      expect(() => new Encoder({ catalog: shop, mode, logger: quietLogger().logger }).action(bad)).toThrow(/unexpanded section reference/);
    }
  });

  it("rejects an op kind optimistic can't hold", () => {
    const bad = server("a", { optimistic: [refresh() as never] });
    expect(() => new Encoder({ catalog: shop, mode: "production", logger: quietLogger().logger }).action(bad)).toThrow(/not allowed in optimistic/);
  });

  it("does not mutate shared section output", async () => {
    const shared = <Button label="Go" onPress={server("go")} />;
    const app = createApp({ catalog: shop, mode: "production", logger: quietLogger().logger });
    app.section("go", { render: () => shared });
    await testClient(app).expand({ path: "/", root: <Stack>{[section("go", undefined, { id: "a" }), section("go", undefined, { id: "b" })]}</Stack> });
    expect(shared).toEqual({ type: "Button", props: { label: "Go" }, on: { press: { do: "server", event: "go" } } });
  });

  it("returns the source unchanged when it has no references", async () => {
    const app = createApp({ catalog: shop });
    const doc = { path: "/", root: <Stack>{[<Text text="a" />, <Text text="b" />]}</Stack> };
    expect(await testClient(app).expand(doc)).toBe(doc);
  });

  it("expands references in event ops and drops ops whose node failed (production)", async () => {
    const { lines, logger } = quietLogger();
    const app = createApp({ catalog: shop, mode: "production", logger });
    app.section("total", { render: () => <Text text="$8" /> });
    app.event("cart.x", () => [
      ops.replace({ section: "total", id: "total" }),
      ops.replace({ section: "missing", id: "gone" }),
      ops.insert("list", [section("missing"), section("total")]),
      ops.insert("list", section("missing")),
    ]);
    const out = await testClient(app).event("/cart", "cart.x");
    expect(out).toEqual([
      { op: "replace", id: "total", node: { type: "Text", id: "total", props: { text: "$8" } } },
      { op: "insert", parent: "list", nodes: [{ type: "Text", props: { text: "$8" } }] },
    ]);
    expect(lines.filter((l) => l.includes("unknown_section"))).toHaveLength(3);
  });
});
