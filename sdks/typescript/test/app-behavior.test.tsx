/** @jsxImportSource @viewdat/server */
import { afterEach, describe, expect, it } from "vitest";
import { createApp, components, event, ops, type Logger } from "@viewdat/server";
import { testClient } from "@viewdat/server/testing";
import { shop } from "./shop.js";

const { Stack, Text, Carousel } = components(shop);
const quiet: Logger = { warn() {}, error() {} };
const post = (app: ReturnType<typeof createApp<any, any>>, body: unknown, headers: Record<string, string> = {}) =>
  app.fetch(
    new Request("http://x/", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Viewdat-Protocol": "1.0", ...headers },
      body: JSON.stringify(body),
    }),
  );

describe("node fallbacks (protocol §3.1)", () => {
  it("keeps a too-new component that has a fallback for an old client to substitute, and removes one without", async () => {
    const app = createApp({ catalog: shop, mode: "production", logger: quiet });
    app.view("/", () => ({
      root: (
        <Stack id="root">
          <Carousel id="bare">
            <Text text="inside" />
          </Carousel>
          <Carousel id="guarded" fallback={<Text id="guarded" text="Update the app" />}>
            <Text text="inside" />
          </Carousel>
        </Stack>
      ),
    }));
    const old = (await testClient(app).view("/", { client: { catalog: 2 } })).document!;
    const ids = (old.root!.children ?? []).map((c) => `${c.type}:${c.id}`);
    expect(ids).toEqual(["Carousel:guarded"]); // "bare" has no fallback: removed
    expect((old.root!.children![0] as { fallback?: { props: { text: string } } }).fallback?.props.text).toBe("Update the app");
    const current = (await testClient(app).view("/")).document!;
    expect((current.root!.children ?? []).map((c) => c.id)).toEqual(["bare", "guarded"]);
  });
});

describe("single-flight events (http.md §5)", () => {
  it("runs a retry of an in-flight event once, for the same user and idempotency key", async () => {
    let runs = 0;
    const stored = new Map<string, string>();
    const app = createApp({
      catalog: shop,
      mode: "production",
      logger: quiet,
      auth: (req) => ({ id: req.headers.get("authorization") ?? "u1" }),
      dedupe: { get: (id, ctx) => stored.get(`${ctx.user.id}/${id}`), set: (id, ctx, body) => void stored.set(`${ctx.user.id}/${id}`, body) },
    });
    app.event("x.go", async () => {
      runs++;
      await new Promise((r) => setTimeout(r, 30));
      return [ops.remove("a")];
    });
    const h = { "Viewdat-Idempotency-Key": "e1" };
    const [a, b] = await Promise.all([post(app, { event: "x.go" }, h), post(app, { event: "x.go" }, h)]);
    expect(await a.text()).toBe(await b.text());
    expect(runs).toBe(1);
    // Another user's identical idempotency key is a different event.
    await post(app, { event: "x.go" }, { ...h, Authorization: "u2" });
    expect(runs).toBe(2);
  });
});

describe("app.serve()", () => {
  let handle: Awaited<ReturnType<ReturnType<typeof createApp>["serve"]>> | undefined;
  afterEach(async () => void (await handle?.close()));

  it("listens on 127.0.0.1 and the given port, serves requests, and closes gracefully", async () => {
    const app = createApp({ catalog: shop, mode: "production", logger: quiet });
    app.view("/", () => ({ root: <Text id="t" text="hi" /> }));
    handle = await app.serve({ port: 0 });
    expect(handle.host).toBe("127.0.0.1");
    const res = await fetch(`http://127.0.0.1:${handle.port}/`, { headers: { Accept: "application/vnd.viewdat+json", "Viewdat-Protocol": "1.0" } });
    expect(res.status).toBe(200);
    await handle.close();
    await expect(fetch(`http://127.0.0.1:${handle.port}/`)).rejects.toThrow();
    handle = undefined;
  });
});

describe("the dev-only varies check", () => {
  it("fails a view that reads an undeclared dimension in development, and not in production", async () => {
    const make = (mode: "development" | "production") => {
      const app = createApp({ catalog: shop, mode, logger: quiet, auth: () => ({ id: "u" }) });
      app.view("/", { varies: ["locale"], render: (ctx) => ({ root: <Text id="t" text={ctx.user.id} /> }) });
      return app;
    };
    const dev = await make("development").fetch(new Request("http://x/", { headers: { "Viewdat-Protocol": "1.0" } }));
    expect(dev.status).toBe(500);
    expect((await dev.json()).error.code).toBe("undeclared_varies");
    expect((await make("production").fetch(new Request("http://x/", { headers: { "Viewdat-Protocol": "1.0" } }))).status).toBe(200);
  });
});

describe("typed events", () => {
  it("ctx.state and args follow the schemas", async () => {
    const { z } = await import("zod");
    const app = createApp({ catalog: shop, mode: "production", logger: quiet });
    app.view("/", {
      render: () => ({ root: <Stack id="r" /> }),
      events: {
        "a.go": event({
          args: z.object({ n: z.number() }),
          state: z.object({ s: z.string() }),
          handler: (ctx, { n }) => [ops.setState({ v: `${ctx.state.s}${n}` })],
        }),
      },
    });
    expect(await testClient(app).event("/", "a.go", { args: { n: 2 }, state: { s: "x" } })).toEqual([{ op: "setState", values: { v: "x2" } }]);
  });
});
