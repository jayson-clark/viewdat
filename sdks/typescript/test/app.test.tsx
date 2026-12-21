/** @jsxImportSource @viewdat/server */
import { describe, expect, it } from "vitest";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { z } from "zod";
import { ViewdatError, back, components, createApp, event, ops, refresh, section, server, state, type DedupeStore, type Logger } from "@viewdat/server";
import { testClient } from "@viewdat/server/testing";
import { shop } from "./shop.js";

const { Stack, Text, Button, Carousel } = components(shop);
const quiet: Logger = { warn: () => {}, error: () => {} };

interface User {
  id: string;
}

function makeApp(mode: "development" | "production" = "development") {
  const renders = { cart: 0 };
  const app = createApp({
    catalog: shop,
    mode,
    logger: quiet,
    basePath: "/ui",
    auth: (req): User => {
      const id = req.headers.get("authorization")?.replace(/^Bearer /, "");
      if (!id) throw new ViewdatError("unauthorized", { status: 401 });
      return { id };
    },
  });
  const CartTotal = (total: number) => <Text id="cart-total" variant="title" text={`$${total}`} />;
  app.view("/cart", {
    version: (ctx) => `cart-v1-${ctx.user.id}`,
    render: (ctx) => {
      renders.cart++;
      return {
        root: (
          <Stack id="root" gap="md">
            {CartTotal(24)}
            <Text id="who" text={`${ctx.user.id} ${ctx.client.locale} ${ctx.client.timezone} ${ctx.client.platform}`} />
            <Button label="Apply" busy={state("applying")} onPress={server("cart.applyPromo", { send: ["promo"], pending: "applying" })} />
          </Stack>
        ),
        state: { promo: "", applying: false },
        meta: { title: "Cart" },
      };
    },
    events: {
      "cart.applyPromo": event({
        state: z.object({ promo: z.string().min(1) }),
        handler: async (ctx) => {
          if (ctx.state.promo === "GONE") throw new ViewdatError("cart.not_found", { status: 404, ops: [refresh({ keep: [] })] });
          return [ops.replace(CartTotal(20)), ops.setState({ promo: "" }), ctx.state.promo === "NOOP" && back()];
        },
      }),
    },
  });
  app.view("/p/:slug", {
    varies: ["locale", "catalog"],
    cache: "public, max-age=300",
    events: {
      "page.like": event({
        args: z.object({ n: z.number().int() }),
        handler: (ctx, { n }) => [ops.update("c", { props: { text: `${ctx.params.slug}:${n}:${ctx.idempotencyKey ?? "-"}` } })],
      }),
    },
    render: (ctx, { slug }) => {
      if (slug === "missing") throw new ViewdatError("not_found", { status: 404 });
      return {
        root: <Stack id="page">{ctx.client.supports("Carousel") ? <Carousel id="c" /> : <Text id="c" text={`${slug}?${ctx.query.get("q")}`} />}</Stack>,
      };
    },
  });
  app.view("/mid", () => ({
    root: (
      <Stack id="mid">
        {Array.from({ length: 40 }, (_, i) => (
          <Text id={`t${i}`} text={`row ${i} with some text`} />
        ))}
      </Stack>
    ),
  }));
  app.view("/big", {
    varies: ["user"],
    cache: "public, max-age=60",
    render: () => ({
      root: (
        <Stack id="big">
          {Array.from({ length: 200 }, (_, i) => (
            <Text id={`t${i}`} text={`row ${i} with some text`} />
          ))}
        </Stack>
      ),
    }),
  });
  app.view("/new", () => ({ root: <Carousel /> }));
  app.section("recs", {
    params: z.object({ limit: z.number().default(2) }),
    render: (ctx, { limit }) => <Text text={`recs ${limit} for ${ctx.user.id}`} />,
  });
  app.event("recs.dismiss", {
    args: z.object({ sku: z.string() }),
    handler: (ctx, { sku }) => [
      ops.remove(`${ctx.sectionId}-rec-${sku}`, { ifExists: true, animate: true }),
      ops.replace(section("recs", {}, { id: "home-recs" })),
    ],
  });
  return { app, renders };
}

const H = { Authorization: "Bearer u1", "Viewdat-Protocol": "1.0", "Viewdat-Catalog": "shop@15" };
const get = (app: ReturnType<typeof makeApp>["app"], path: string, headers: Record<string, string> = {}) =>
  app.fetch(new Request(`https://api.example.com/ui${path}`, { headers: { ...H, ...headers } }));
const post = (app: ReturnType<typeof makeApp>["app"], path: string, body: unknown, headers: Record<string, string> = {}) =>
  app.fetch(
    new Request(`https://api.example.com/ui${path}`, {
      method: "POST",
      headers: { ...H, "Content-Type": "application/json", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  );

describe("views over HTTP", () => {
  it("treats a catalog version newer than the server's as the server's", async () => {
    const app = createApp({ catalog: shop, mode: "production" });
    let seen: number | undefined;
    app.view("/", { varies: ["catalog"], render: (ctx) => ((seen = ctx.client.catalog.version), { root: <Stack /> }) });
    for (const [sent, got] of [
      [1, 1],
      [shop.version + 5, shop.version],
      [999_999_999, shop.version],
    ]) {
      expect((await app.fetch(new Request("http://x/", { headers: { "Viewdat-Catalog": `shop@${sent}` } }))).status).toBe(200);
      expect(seen).toBe(got);
    }
  });

  it("serves a canonical document with protocol, cache, and ETag headers", async () => {
    const { app } = makeApp();
    const res = await get(app, "/cart", { "Viewdat-Locale": "fr-CA", "Viewdat-Timezone": "America/Toronto", "Viewdat-Platform": "ios" });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/vnd.viewdat+json");
    expect(res.headers.get("viewdat-protocol")).toBe("1.0");
    expect(res.headers.get("cache-control")).toBe("private, no-cache");
    expect(res.headers.get("vary")).toBe("Accept, Viewdat-Protocol, Accept-Encoding, Viewdat-Locale, Viewdat-Timezone, Viewdat-Platform, Viewdat-Catalog");
    expect(res.headers.get("etag")).toMatch(/^"[\w-]+"$/);
    const doc = await res.json();
    expect(doc).toMatchObject({ viewdat: "1.0", path: "/cart", state: { promo: "", applying: false }, meta: { title: "Cart" } });
    expect(doc.root.children[1].props.text).toBe("u1 fr-CA America/Toronto ios");
    expect(doc.root.children[2].on.press).toEqual({ do: "server", event: "cart.applyPromo", send: ["promo"], pending: "applying" });
  });

  it("answers 304 from a version function before rendering", async () => {
    const { app, renders } = makeApp();
    const first = await get(app, "/cart");
    expect(renders.cart).toBe(1);
    const etag = first.headers.get("etag")!;
    const again = await get(app, "/cart", { "If-None-Match": etag });
    expect(again.status).toBe(304);
    expect(again.headers.get("etag")).toBe(etag);
    expect(renders.cart).toBe(1);
    // A varying header changes the tag, so it renders again.
    const fr = await get(app, "/cart", { "If-None-Match": etag, "Viewdat-Locale": "fr" });
    expect(fr.status).toBe(200);
    expect(renders.cart).toBe(2);
  });

  it("answers 304 from the content hash without a version function", async () => {
    const { app } = makeApp();
    const first = await get(app, "/p/shoes?q=red");
    const etag = first.headers.get("etag")!;
    expect((await get(app, "/p/shoes?q=red", { "If-None-Match": `W/${etag}, "other"` })).status).toBe(304);
    expect((await get(app, "/p/shoes?q=blue", { "If-None-Match": etag })).status).toBe(200);
  });

  it("derives Vary and Cache-Control from varies (http.md §7)", async () => {
    const { app } = makeApp();
    const page = await get(app, "/p/shoes");
    expect(page.headers.get("vary")).toBe("Accept, Viewdat-Protocol, Accept-Encoding, Viewdat-Locale, Viewdat-Catalog");
    expect(page.headers.get("cache-control")).toBe("public, max-age=300");
    const big = await get(app, "/big");
    expect(big.headers.get("cache-control")).toBe("private, max-age=60");
  });

  it("routes path params, the query string, and catalog branching", async () => {
    const { app } = makeApp();
    const doc = await (await get(app, "/p/shoes?q=red", { "Viewdat-Catalog": "shop@14" })).json();
    expect(doc.path).toBe("/p/shoes?q=red");
    expect(doc.root.children[0]).toEqual({ type: "Text", id: "c", props: { text: "shoes?red" } });
    const newer = await (await get(app, "/p/shoes")).json();
    expect(newer.root.children[0].type).toBe("Carousel");
  });

  it("compresses responses over 1 KiB with brotli or gzip", async () => {
    const { app } = makeApp();
    const plain = await get(app, "/big");
    const text = await plain.text();
    expect(text.length).toBeGreaterThan(1024);
    expect(plain.headers.get("content-encoding")).toBeNull();

    const br = await get(app, "/big", { "Accept-Encoding": "gzip, br" });
    expect(br.headers.get("content-encoding")).toBe("br");
    const brBytes = Buffer.from(await br.arrayBuffer());
    expect(brBytes.length).toBeLessThan(text.length / 4);
    expect(brotliDecompressSync(brBytes).toString()).toBe(text);

    const gz = await get(app, "/big", { "Accept-Encoding": "br;q=0, gzip" });
    expect(gz.headers.get("content-encoding")).toBe("gzip");
    expect(gunzipSync(Buffer.from(await gz.arrayBuffer())).toString()).toBe(text);

    const small = await get(app, "/p/shoes", { "Accept-Encoding": "br" });
    expect(small.headers.get("content-encoding")).toBeNull();
  });

  it("uses gzip for 1-4 KiB bodies when the client takes it, brotli above", async () => {
    const { app } = makeApp();
    const midText = await (await get(app, "/mid")).text();
    expect(midText.length).toBeGreaterThan(1024);
    expect(midText.length).toBeLessThan(4096);
    const mid = await get(app, "/mid", { "Accept-Encoding": "br, gzip" });
    expect(mid.headers.get("content-encoding")).toBe("gzip");
    expect(gunzipSync(Buffer.from(await mid.arrayBuffer())).toString()).toBe(midText);
    const midBr = await get(app, "/mid", { "Accept-Encoding": "br" });
    expect(midBr.headers.get("content-encoding")).toBe("br");
    expect(brotliDecompressSync(Buffer.from(await midBr.arrayBuffer())).toString()).toBe(midText);
    const big = await get(app, "/big", { "Accept-Encoding": "br, gzip" });
    expect(big.headers.get("content-encoding")).toBe("br");
  });

  it("maps failures to statuses and error envelopes", async () => {
    const { app } = makeApp();
    const cases: [Promise<Response>, number, string][] = [
      [get(app, "/nope"), 404, "not_found"],
      [get(app, "/p/missing"), 404, "not_found"],
      [app.fetch(new Request("https://api.example.com/other/cart", { headers: H })), 404, "not_found"],
      [get(app, "/cart", { Authorization: "" }), 401, "unauthorized"],
      [get(app, "/cart", { "Viewdat-Protocol": "2.0" }), 426, "protocol_unsupported"],
      [get(app, "/cart", { "Viewdat-Catalog": "blog@3" }), 400, "catalog_mismatch"],
      [get(app, "/cart", { "Viewdat-Catalog": "shop" }), 400, "invalid_request"],
      [get(app, "/new", { "Viewdat-Catalog": "shop@3" }), 500, "catalog_incompatible"],
      [app.fetch(new Request("https://api.example.com/ui/cart", { method: "PUT", headers: H })), 405, "method_not_allowed"],
    ];
    for (const [res, status, code] of cases) {
      const r = await res;
      expect([r.status, (await r.json()).error.code]).toEqual([status, code]);
    }
  });

  it("strips in production, and answers 426 when even the root is too new", async () => {
    const { app } = makeApp("production");
    const r = await get(app, "/new", { "Viewdat-Catalog": "shop@3" });
    expect(r.status).toBe(426);
    expect((await r.json()).error.code).toBe("upgrade_required");
  });
});

describe("events over HTTP", () => {
  it("posts an event and returns encoded ops", async () => {
    const { app } = makeApp();
    const res = await post(app, "/cart", { event: "cart.applyPromo", state: { promo: "SAVE10" } });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({
      ops: [
        { op: "replace", id: "cart-total", node: { type: "Text", id: "cart-total", props: { variant: "title", text: "$20" } } },
        { op: "setState", values: { promo: "" } },
      ],
    });
  });

  it("routes by path pattern, exposes Viewdat-Idempotency-Key, and validates args", async () => {
    const { app } = makeApp();
    const ok = await post(app, "/p/shoes", { event: "page.like", args: { n: 3 } }, { "Viewdat-Idempotency-Key": "e-1" });
    expect((await ok.json()).ops).toEqual([{ op: "update", id: "c", props: { text: "shoes:3:e-1" } }]);
    const bad = await post(app, "/p/shoes", { event: "page.like", args: { n: "x" } });
    expect(bad.status).toBe(400);
    expect((await bad.json()).error).toMatchObject({ code: "invalid_args", message: expect.stringContaining("n:") });
    const badState = await post(app, "/cart", { event: "cart.applyPromo", state: { promo: "" } });
    expect([badState.status, (await badState.json()).error.code]).toEqual([400, "invalid_state"]);
  });

  it("falls back to global events, with ctx.sectionId and section expansion", async () => {
    const { app } = makeApp();
    const res = await post(app, "/anywhere/at/all", { event: "recs.dismiss", args: { sku: "A" }, sectionId: "home-recs" });
    expect((await res.json()).ops).toEqual([
      { op: "remove", id: "home-recs-rec-A", animate: true, ifExists: true },
      { op: "replace", id: "home-recs", node: { type: "Text", id: "home-recs", props: { text: "recs 2 for u1" } } },
    ]);
  });

  it("rejects bad requests", async () => {
    const { app } = makeApp();
    const cases: [Promise<Response>, number, string][] = [
      [post(app, "/cart", { event: "cart.nope" }), 400, "unknown_event"],
      [post(app, "/p/x", { event: "cart.applyPromo", state: { promo: "x" } }), 400, "unknown_event"],
      [post(app, "/cart", "{not json"), 400, "invalid_request"],
      [post(app, "/cart", { args: {} }), 400, "invalid_request"],
      [post(app, "/cart", { event: "cart.applyPromo" }, { "Viewdat-Protocol": "" }), 400, "missing_protocol"],
      [post(app, "/cart", { event: "cart.applyPromo" }, { "Content-Type": "text/plain" }), 415, "unsupported_media_type"],
      [post(app, "/cart", { event: "cart.applyPromo", state: { promo: "x".repeat(2 * 1024 * 1024) } }), 413, "payload_too_large"],
      [post(app, "/cart", { event: "cart.applyPromo" }, { "Viewdat-Protocol": "0.9" }), 426, "protocol_unsupported"],
    ];
    for (const [res, status, code] of cases) {
      const r = await res;
      expect([r.status, (await r.json()).error.code]).toEqual([status, code]);
    }
  });

  it("sends a handler's ViewdatError with its status and encoded ops", async () => {
    const { app } = makeApp();
    const res = await post(app, "/cart", { event: "cart.applyPromo", state: { promo: "GONE" } });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: { code: "cart.not_found", message: "cart.not_found" }, ops: [{ op: "run", action: { do: "refresh" } }] });
  });

  it("hides internal error messages in production", async () => {
    const app = createApp({ catalog: shop, mode: "production", logger: quiet });
    app.view("/x", {
      render: () => ({ root: <Stack /> }),
      events: {
        "x.boom": () => {
          throw new Error("db password is hunter2");
        },
      },
    });
    const direct = await app.fetch(
      new Request("https://api.example.com/x", { method: "POST", headers: { ...H, "Content-Type": "application/json" }, body: '{"event":"x.boom"}' }),
    );
    expect(direct.status).toBe(500);
    expect(await direct.json()).toEqual({ error: { code: "internal" } });
  });

  it("deduplicates retried events through the dedupe hook", async () => {
    const store = new Map<string, string>();
    let calls = 0;
    const dedupe: DedupeStore<undefined> = {
      get: (id) => store.get(id),
      set: (id, _ctx, body) => void store.set(id, body),
    };
    const app = createApp({ catalog: shop, logger: quiet, dedupe });
    app.view("/x", { render: () => ({ root: <Stack /> }), events: { "x.inc": () => [ops.setState({ n: ++calls })] } });
    const send = () =>
      app.fetch(
        new Request("https://h/x", {
          method: "POST",
          headers: { ...H, "Content-Type": "application/json", "Viewdat-Idempotency-Key": "abc" },
          body: '{"event":"x.inc"}',
        }),
      );
    expect(await (await send()).json()).toEqual({ ops: [{ op: "setState", values: { n: 1 } }] });
    expect(await (await send()).json()).toEqual({ ops: [{ op: "setState", values: { n: 1 } }] });
    expect(calls).toBe(1);
  });

  it("fails a section that renders itself at the depth limit", async () => {
    let renders = 0;
    const app = createApp({ catalog: shop, logger: quiet });
    app.section("loop", { render: (ctx) => (renders++, ctx.section("loop")) });
    app.event("x.go", async (ctx) => [ops.replace(await ctx.section("loop"))]);
    const headers = { ...H, "Content-Type": "application/json" };
    const res = await app.fetch(new Request("https://h/x", { method: "POST", headers, body: '{"event":"x.go"}' }));
    expect(res.status).toBe(500);
    expect(renders).toBe(8);
  });

  it("answers normally when dedupe.set fails", async () => {
    const set = () => Promise.reject(new Error("down"));
    const app = createApp({ catalog: shop, logger: quiet, dedupe: { get: () => undefined, set } });
    app.event("x.pay", () => []);
    const headers = { ...H, "Content-Type": "application/json", "Viewdat-Idempotency-Key": "abc" };
    const res = await app.fetch(new Request("https://h/x", { method: "POST", headers, body: '{"event":"x.pay"}' }));
    expect([res.status, await res.json()]).toEqual([200, { ops: [] }]);
  });
});

describe("registration", () => {
  it("rejects duplicate and non-namespaced global events at startup", () => {
    const app = createApp({ catalog: shop });
    app.event("a.b", () => []);
    expect(() => app.event("a.b", () => [])).toThrow(/registered twice/);
    expect(() => app.event("plain", () => [])).toThrow(/namespaced/);
    app.view("/x", { render: () => ({ root: <Stack /> }), events: { "x.y": () => [] } });
    expect(() => app.view("/x", () => ({ root: <Stack /> }))).toThrow(/registered twice/);
    app.view("/p/:id", () => ({ root: <Stack /> }));
    expect(() => app.view("/p/:slug", () => ({ root: <Stack /> }))).toThrow(/registered twice/);
    app.view("/d/:path*", () => ({ root: <Stack /> }));
    expect(() => app.view("/d/:rest*", () => ({ root: <Stack /> }))).toThrow(/registered twice/);
    expect(() => app.view("/e/:path*/x", () => ({ root: <Stack /> }))).toThrow(/must be the last/);
    expect(() => app.view("/y", { render: () => ({ root: <Stack /> }), events: { "x.y": { sealed: true, handler: () => [] } } })).toThrow(/sealKeys/);
    expect(() => app.section("Bad-Name", { render: () => <Text text="" /> })).toThrow(/camelCase/);
  });
});

describe("test helpers", () => {
  it("renders views and invokes events without HTTP", async () => {
    const { app } = makeApp();
    const res = await testClient(app).view("/cart", { user: { id: "u9" }, client: { catalog: 12, platform: "ios", locale: "en-GB" } });
    expect(res.find("cart-total")?.props?.text).toBe("$24");
    expect(res.find("who")?.props?.text).toBe("u9 en-GB undefined ios");
    expect(res.find("nope")).toBeUndefined();

    const batch = await testClient(app).event("/cart", "cart.applyPromo", { state: { promo: "NOOP" }, user: { id: "u9" } });
    expect(batch).toContainEqual({ op: "setState", values: { promo: "" } });
    expect(batch.at(-1)).toEqual({ op: "run", action: { do: "back" } });

    const dismiss = await testClient(app).event("/home", "recs.dismiss", { args: { sku: "B" }, sectionId: "r", user: { id: "u9" } });
    expect(dismiss[0]).toEqual({ op: "remove", id: "r-rec-B", animate: true, ifExists: true });
    await expect(testClient(app).event("/cart", "cart.applyPromo", { state: {}, user: { id: "u9" } })).rejects.toMatchObject({
      code: "invalid_state",
      status: 400,
    });
  });

  it("validates output fully, even when the app runs in production", async () => {
    const app = createApp({ catalog: shop, mode: "production", logger: { warn: () => {}, error: (m) => errors.push(m) } });
    const errors: string[] = [];
    app.view("/bad", () => ({ root: { type: "Badge", props: { count: "three" } } }));
    await testClient(app).view("/bad");
    expect(errors.join()).toMatch(/Badge\.count/);
  });
});
