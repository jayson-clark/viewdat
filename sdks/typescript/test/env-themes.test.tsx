/** @jsxImportSource @viewdat/server */
import { describe, expect, it } from "vitest";
import { createApp, env, ops, section, setState, state, type Logger } from "@viewdat/server";
import { testClient } from "@viewdat/server/testing";
import { Encoder } from "../src/encode.js";
import { themed } from "./http-fixtures.js";

const quiet: Logger = { warn: () => {}, error: () => {} };
const dev = (cat = themed) => new Encoder({ catalog: cat, mode: "development", logger: quiet });
const prod = () => new Encoder({ catalog: themed, mode: "production", logger: quiet });

describe("env()", () => {
  it("builds the wire form and leaves defaults out", () => {
    expect(env("breakpoint")).toEqual({ $env: "breakpoint" });
    expect(env("breakpoint", { eq: "md" })).toEqual({ $env: "breakpoint", eq: "md" });
    expect(env("reducedMotion", { not: true })).toEqual({ $env: "reducedMotion", not: true });
    expect(env("reducedMotion", { not: false })).toEqual({ $env: "reducedMotion" });
    expect(env("colorScheme", { eq: undefined })).toEqual({ $env: "colorScheme" });
  });

  it("is checked in development wherever a value may be, and never in production", () => {
    const bad = env("breakpoint", { eq: "huge" });
    const where = [
      () => dev().ops([ops.setState({ x: bad })]),
      () => dev().ops([ops.update("a", { visible: bad })]),
      () => dev().ops([ops.update("a", { props: { deep: [{ a: bad }] } })]),
      () => dev().action(setState({ x: bad })),
      () => dev().node({ type: "Text", props: { text: "x" }, visible: bad }),
    ];
    for (const run of where) expect(run).toThrow(/breakpoint/);
    expect(prod().ops([ops.setState({ x: bad })])).toEqual([{ op: "setState", values: { x: bad } }]);
    // A literal holds its content verbatim, and a state reference is not an environment reference.
    expect(() => dev().ops([ops.setState({ x: { $literal: { $env: "nope" } }, y: state("breakpoint") })])).not.toThrow();
    expect(() => dev().ops([ops.setState({ x: { $env: "nope" } as never })])).toThrow(/unknown \$env key/);
    expect(() => dev().ops([ops.setState({ x: { $env: "breakpoint", extra: 1 } as never })])).toThrow(/can't have "extra"/);
  });

  it("is not checked against a catalog when there is none", () => {
    expect(new Encoder({ mode: "development" }).ops([ops.setState({ x: env("breakpoint", { eq: "anything" }) })])).toHaveLength(1);
  });
});

describe("theme ids", () => {
  it("are checked by the op builder and the encoder", () => {
    expect(() => ops.theme("a b")).toThrow(/not a theme id/);
    expect(() => ops.theme("x".repeat(129))).toThrow();
    expect(() => prod().document({ path: "/", root: { type: "Text" }, theme: "no way" })).toThrow(/not a theme id/);
    expect(() => prod().ops([{ op: "theme", theme: 5 as never }])).toThrow(/not a theme id/);
    expect(prod().document({ path: "/", root: { type: "Text" } })).not.toHaveProperty("theme");
  });
});

describe("empty views", () => {
  it("answers 204 through the test client, and undefined is still a 404", async () => {
    const app = createApp({ catalog: themed, mode: "production", logger: quiet });
    app.view("/none", () => null).view("/forgot", () => undefined);
    const t = testClient(app);
    const r = await t.view("/none");
    expect(r.status).toBe(204);
    expect(r.document).toBeUndefined();
    expect((await t.progressive("/none")).status).toBe(204);
    await expect(t.view("/forgot")).rejects.toMatchObject({ code: "not_found" });
    const res = await app.fetch(new Request("http://x/forgot", { headers: { "Viewdat-Protocol": "1.0" } }));
    expect(res.status).toBe(404);
  });
});

describe("$src", () => {
  it("is added to a view's expansions in development only, and not to event ops or ctx.section()", async () => {
    const make = (mode: "development" | "production") => {
      const app = createApp({ catalog: themed, mode, logger: quiet });
      app.section("hi", { render: () => ({ type: "Text", props: { text: "hi" } }) });
      app.section("outer", { render: async (ctx) => ({ type: "Stack", children: [await ctx.section("hi")] }) });
      app.view("/", {
        render: () => ({ root: { type: "Stack", children: [section("outer")] } }),
        events: { "x.go": () => [ops.insert("a", section("hi"))] },
      });
      return testClient(app);
    };
    const d = await make("development").view("/");
    expect(JSON.stringify(d.document)).toBe(
      '{"viewdat":"1.0","path":"/","root":{"type":"Stack","children":[{"type":"Stack","children":[{"type":"Text","props":{"text":"hi"}}],"$src":{"section":"outer","path":"root.children.0"}}]}}',
    );
    expect(JSON.stringify((await make("production").view("/")).document)).not.toContain("$src");
    expect(JSON.stringify(await make("development").event("/", "x.go"))).not.toContain("$src");
  });

  it("drops a stale $src inside a used fallback", async () => {
    const app = createApp({ catalog: themed, mode: "development", logger: quiet });
    app.section("boom", {
      render: () => {
        throw new Error("stub");
      },
    });
    const stale = { section: "old", path: "root" };
    const fallback = { type: "Stack", $src: stale, children: [{ type: "Text", props: { text: "x" }, $src: stale }] };
    app.view("/", () => ({ root: { type: "Stack", children: [section("boom", undefined, { fallback } as never)] } }));
    const { document } = await testClient(app).view("/");
    expect(document!.root!.children![0]!.type).toBe("Stack");
    expect(JSON.stringify(document)).not.toContain('"old"');
  });
});

describe("themes", () => {
  it("passes the resolver the decoded id and an anonymous context, and can be set by option or method", async () => {
    const seen: unknown[] = [];
    const app = createApp({
      catalog: themed,
      mode: "production",
      logger: quiet,
      auth: () => {
        throw new Error("the theme endpoint must not authenticate");
      },
    });
    app.themes((ctx, id) => {
      seen.push([id, ctx.user]);
      return id === "brand@7" ? { tokens: { tone: { primary: "#000" } } } : null;
    });
    const res = await app.fetch(new Request("http://x/_viewdat/themes/brand%407"));
    expect(res.status).toBe(200);
    expect(seen).toEqual([["brand@7", undefined]]);
    expect((await app.fetch(new Request("http://x/_viewdat/themes/nope"))).status).toBe(404);
    app.themes(() => ({}));
    expect(await (await app.fetch(new Request("http://x/_viewdat/themes/anything"))).text()).toBe("{}");
  });

  it("drops empty members from the body", async () => {
    const app = createApp({
      catalog: themed,
      mode: "production",
      logger: quiet,
    });
    app.themes(() => ({ tokens: {}, dark: { tone: { primary: "#fff" } }, fonts: {} }));
    expect(await (await app.fetch(new Request("http://x/_viewdat/themes/a"))).text()).toBe('{"dark":{"tone":{"primary":"#fff"}}}');
  });
});
