import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { component, defineCatalog } from "@viewdat/catalog";
import { createApp, defer, event, ops, server, ViewdatError, type Logger } from "@viewdat/server";
import { isPlatformPath, splitSectionId } from "../src/remote/remote.js";
import { Rewriter } from "../src/remote/rewrite.js";
import { signBatch, verifySignature } from "../src/remote/signature.js";
import { jcs } from "../src/jcs.js";

const quiet: Logger = { warn: () => {}, error: () => {} };
const label = z.object({ label: z.string().optional() });
const menuCatalog = defineCatalog({
  name: "acme-menu",
  version: 3,
  components: { MenuList: component({ since: 1, children: true }), MenuItem: component({ since: 2, props: label, events: { press: 2 } }) },
});
const shop = defineCatalog({
  name: "shop",
  version: 5,
  components: { Page: component({ since: 1, children: true }) },
  include: [{ catalog: menuCatalog, adopted: { 3: 2 } }],
});
const SECRET = "remote-test-secret-0123456789abcdef0123456789";
const KEY = { kid: "k1", secret: SECRET };

function platform(opts: { cache?: string; empty?: boolean } = {}) {
  const app = createApp({ catalog: menuCatalog, mode: "production", logger: quiet, sealKeys: [{ kid: "p1", secret: SECRET }] });
  const seen: { headers: Record<string, string>; body?: unknown }[] = [];
  app.view("/menu/:store", {
    varies: ["locale", "catalog"],
    ...(opts.cache ? { cache: opts.cache } : {}),
    render: (ctx) =>
      opts.empty
        ? null
        : {
            root: {
              type: "MenuList",
              id: "list",
              children: [
                {
                  type: "MenuItem",
                  id: "i1",
                  props: { label: { $state: "label" } },
                  on: { press: server("menu.add", { args: { sku: "tea" }, pending: "adding", send: ["note"] }) },
                },
                { type: "MenuItem", id: "i2", on: { press: server("menu.buy", { args: { cents: 300 }, seal: true }) } },
              ],
            },
            state: { label: `Tea (${ctx.params.store})` },
            channels: [`menu:${ctx.params.store}`],
          },
    events: {
      "menu.add": event({
        args: z.object({ sku: z.string() }),
        state: z.object({ note: z.string().optional() }),
        handler: (ctx, { sku }) => [ops.update("i1", { props: { label: `${sku} added ${ctx.state.note ?? ""}` } }), ops.setState({ adding: false })],
      }),
      "menu.buy": event({
        sealed: true,
        args: z.object({ cents: z.number() }),
        handler: (_ctx, { cents }) => {
          if (cents > 100) throw new ViewdatError("menu.sold_out", { status: 409, message: "Sold out", ops: [ops.remove("i2")] });
          return [];
        },
      }),
    },
  });
  const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const req = new Request(input, init);
    seen.push({ headers: Object.fromEntries(req.headers), ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
    return app.fetch(req);
  });
  return { app, fetch, seen };
}

function host(p: ReturnType<typeof platform>, cache = "max-age=300") {
  const app = createApp({ catalog: shop, mode: "production", logger: quiet });
  const acme = app.remote("acme", {
    baseUrl: "https://menu.acme.test",
    part: "acme-menu",
    headers: () => ({ Authorization: "Bearer visitor-token" }),
    publishKeys: [KEY],
    fetch: p.fetch as unknown as typeof fetch,
  });
  app.section("menu", { params: z.object({ store: z.string() }), render: (ctx, { store }) => acme.view(ctx, `/menu/${store}`) });
  app.view("/home", {
    varies: ["locale", "catalog"],
    cache,
    render: () => ({ root: { type: "Page", id: "page", children: [{ section: "menu", params: { store: "5" }, id: "menu" }] } }),
  });
  return app;
}

const H = { "Viewdat-Protocol": "1.0", "Viewdat-Locale": "en", "Viewdat-Catalog": "shop@5" };
const post = (body: object, headers: Record<string, string> = {}) =>
  new Request("https://shop.test/home", { method: "POST", headers: { ...H, "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });

afterEach(() => vi.unstubAllGlobals());

describe("remote sections (sections §8)", () => {
  it("shows a platform view as a section, in the remote's namespace, with its state, channels, and caching", async () => {
    const p = platform({ cache: "max-age=60" });
    const res = await host(p).fetch(new Request("https://shop.test/home", { headers: H }));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("max-age=60");
    const doc = await res.json();
    expect(doc.state).toEqual({ "acme/label": "Tea (5)" });
    expect(doc.channels).toEqual(["acme/menu:5"]);
    const list = doc.root.children[0];
    expect(list.id).toBe("acme/list");
    expect(list.children[0]).toEqual({
      type: "MenuItem",
      id: "acme/i1",
      props: { label: { $state: "acme/label" } },
      on: { press: { do: "server", event: "acme/menu.add", args: { sku: "tea" }, pending: "acme/adding", send: ["acme/note"], sectionId: "/menu/5" } },
    });
    expect(list.children[1].on.press.sealed).toMatch(/^p1\./);
    // The platform got the visitor's context, the part version shop@5 contains, and the identity hook's header.
    expect(p.seen[0]!.headers).toMatchObject({ "viewdat-catalog": "acme-menu@3", "viewdat-locale": "en", authorization: "Bearer visitor-token" });
  });

  it("forwards the platform's events and rewrites the answer", async () => {
    const p = platform();
    const h = host(p);
    const res = await h.fetch(
      post(
        { event: "acme/menu.add", args: { sku: "tea" }, state: { "acme/note": "hot", mine: 1 }, sectionId: "/menu/5" },
        { "Viewdat-Idempotency-Key": "k-1" },
      ),
    );
    expect(res.status).toBe(200);
    expect((await res.json()).ops).toEqual([
      { op: "update", id: "acme/i1", props: { label: "tea added hot" } },
      { op: "setState", values: { "acme/adding": false } },
    ]);
    expect(p.seen[0]!.body).toEqual({ event: "menu.add", args: { sku: "tea" }, state: { note: "hot" } });
    expect(p.seen[0]!.headers["viewdat-idempotency-key"]).toBe("k-1");
  });

  it("passes sealed args through to the platform, and its errors back with their ops", async () => {
    const p = platform();
    const h = host(p);
    const doc = await (await h.fetch(new Request("https://shop.test/home", { headers: H }))).json();
    const press = doc.root.children[0].children[1].on.press;
    const res = await h.fetch(post({ event: press.event, sealed: press.sealed, sectionId: press.sectionId }));
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: { code: "menu.sold_out", message: "Sold out" }, ops: [{ op: "remove", id: "acme/i2" }] });
  });

  it("adds the platform's state and channels after the ops of a host event that re-renders it", async () => {
    const h = host(platform());
    h.event("page.store", { handler: () => [ops.replace({ section: "menu", params: { store: "6" }, id: "acme/list" })] });
    const res = await h.fetch(post({ event: "page.store" }));
    const { ops: out } = await res.json();
    expect(out.map((o: { op: string }) => o.op)).toEqual(["replace", "setState", "subscribe"]);
    expect(out[0].id).toBe("acme/list");
    expect(out.slice(1)).toEqual([
      { op: "setState", values: { "acme/label": "Tea (6)" } },
      { op: "subscribe", channel: "acme/menu:6" },
    ]);
  });

  it("refuses a remote event without its platform path", async () => {
    const res = await host(platform()).fetch(post({ event: "acme/menu.add", args: { sku: "tea" } }));
    expect(res.status).toBe(400);
    expect((await res.json()).error.code).toBe("invalid_request");
  });

  it("shows nothing for an empty platform view, or for an app version without the part", async () => {
    const p = platform({ empty: true });
    const doc = await (await host(p).fetch(new Request("https://shop.test/home", { headers: H }))).json();
    expect(doc.root.children).toBeUndefined();
    const q = platform();
    const old = await (await host(q).fetch(new Request("https://shop.test/home", { headers: { ...H, "Viewdat-Catalog": "shop@1" } }))).json();
    expect(old.root.children).toBeUndefined();
    expect(q.fetch).not.toHaveBeenCalled();
  });

  it("is no more shareable than the platform's answer", async () => {
    const noStore = await host(platform({ cache: "no-store" })).fetch(new Request("https://shop.test/home", { headers: H }));
    expect(noStore.headers.get("cache-control")).toBe("no-store");
    const revalidated = await host(platform()).fetch(new Request("https://shop.test/home", { headers: H }));
    expect(revalidated.headers.get("cache-control")).toBe("no-cache");
  });

  it("publishes a platform's signed batches on the host's channel, rewritten", async () => {
    const h = host(platform());
    const publish = vi.spyOn(h, "publish");
    const plat = createApp({
      catalog: menuCatalog,
      mode: "production",
      logger: quiet,
      forwardPublishes: [
        {
          url: "https://shop.test/_viewdat/remote/acme/publish",
          key: KEY,
          channels: ["menu:*"],
          path: (c) => `/menu/${c.slice(5)}`,
          fetch: (input, init) => h.fetch(new Request(input, init)),
        },
      ],
    });
    await plat.publish("menu:5", [
      ops.update("i1", { props: { label: "Sold out" } }),
      ops.replace("i2", { type: "MenuItem", on: { press: server("menu.add", { args: { sku: "x" } }) } }),
    ]);
    await plat.publish("other", [ops.remove("i1")]); // not a channel the host takes
    // Forwarding doesn't hold up publish(): the host gets the batch shortly after.
    await vi.waitFor(() => expect(publish).toHaveBeenCalled());
    expect(publish).toHaveBeenCalledTimes(1);
    expect(publish.mock.calls[0]).toEqual([
      "acme/menu:5",
      [
        { op: "update", id: "acme/i1", props: { label: "Sold out" } },
        {
          op: "replace",
          id: "acme/i2",
          node: { type: "MenuItem", on: { press: { do: "server", event: "acme/menu.add", args: { sku: "x" }, sectionId: "/menu/5" } } },
        },
      ],
    ]);
  });

  it("refuses a batch with a bad or old signature", async () => {
    const h = host(platform());
    const body = JSON.stringify({ channel: "menu:5", ops: [] });
    const send = (sig: string) =>
      h.fetch(
        new Request("https://shop.test/_viewdat/remote/acme/publish", {
          method: "POST",
          headers: { "Content-Type": "application/json", "Viewdat-Signature": sig },
          body,
        }),
      );
    expect((await send(await signBatch(body, { kid: "k1", secret: "wrong" }))).status).toBe(401);
    expect((await send(await signBatch(body, KEY, Date.now() - 10 * 60_000))).status).toBe(401);
    expect((await send(await signBatch(body, KEY))).status).toBe(204);
  });
});

describe("rewriting (sections §8.2)", () => {
  const rw = new Rewriter("acme", "/menu/5");

  it("rewrites ops and actions (literals included), keeps environment references, and drops the ops the host owns", () => {
    expect(
      rw.ops([
        { op: "insert", parent: "list", at: { after: "i1" }, nodes: [{ type: "MenuItem", id: "i3", visible: { $env: "breakpoint", eq: "lg" } }] },
        { op: "move", id: "i3", parent: "list", at: { before: "i1" } },
        { op: "setState", values: { a: { $state: "b" }, c: { $literal: { $state: "x" } } } },
        { op: "subscribe", channel: "menu:5" },
        { op: "meta", values: { title: "x" } },
        { op: "theme", theme: null },
        { op: "root", node: null },
        {
          op: "run",
          action: {
            do: "sequence",
            actions: [
              { do: "toggleState", key: "open" },
              { do: "refresh", keep: ["q"] },
              { do: "apply", ops: [{ op: "remove", id: "i1" }] },
              { do: "navigate", to: "/x" },
            ],
          },
        },
      ]),
    ).toEqual([
      { op: "insert", parent: "acme/list", at: { after: "acme/i1" }, nodes: [{ type: "MenuItem", id: "acme/i3", visible: { $env: "breakpoint", eq: "lg" } }] },
      { op: "move", id: "acme/i3", parent: "acme/list", at: { before: "acme/i1" } },
      { op: "setState", values: { "acme/a": { $state: "acme/b" }, "acme/c": { $literal: { $state: "acme/x" } } } },
      { op: "subscribe", channel: "acme/menu:5" },
      {
        op: "run",
        action: {
          do: "sequence",
          actions: [
            { do: "toggleState", key: "acme/open" },
            { do: "refresh", keep: ["acme/q"] },
            { do: "apply", ops: [{ op: "remove", id: "acme/i1" }] },
            { do: "navigate", to: "/x" },
          ],
        },
      },
    ]);
  });

  it("keeps the platform's own sectionId behind its path, and reads it back", () => {
    const a = rw.action({
      do: "server",
      event: "e.v",
      sectionId: "recs",
      optimistic: [{ op: "remove", id: "i1" }],
      onError: { do: "setState", values: { err: true } },
    });
    expect(a).toEqual({
      do: "server",
      event: "acme/e.v",
      sectionId: "/menu/5#recs",
      optimistic: [{ op: "remove", id: "acme/i1" }],
      onError: { do: "setState", values: { "acme/err": true } },
    });
    expect(splitSectionId("/menu/5#recs")).toEqual({ path: "/menu/5", sectionId: "recs" });
    expect(splitSectionId("/menu/5")).toEqual({ path: "/menu/5" });
    for (const bad of ["menu", "//evil.test/x", "/a\\b", "/a\u0000", "/../admin", "/a/%2e%2E/x", "/a/./b", "/a/%2F..%2Fb", "/%zz"])
      expect(() => splitSectionId(bad)).toThrow(/platform path/);
  });

  it("signs and verifies batches", async () => {
    const sig = await signBatch("{}", KEY, 1_766_000_000_000);
    expect(await verifySignature(sig, "{}", [KEY], 1_766_000_100_000)).toBe(true);
    expect(await verifySignature(sig, "{ }", [KEY], 1_766_000_100_000)).toBe(false);
    expect(await verifySignature(sig, "{}", [{ kid: "k2", secret: SECRET }], 1_766_000_100_000)).toBe(false);
    for (const v1 of ["", "x", "=".repeat(43), sig.split("v1=")[1]!.slice(1)])
      expect(await verifySignature(sig.replace(/v1=.*/, `v1=${v1}`), "{}", [KEY], 1_766_000_100_000)).toBe(false);
  });

  it("neither signs nor verifies with an empty secret", async () => {
    const empty = { kid: "k1", secret: "" };
    await expect(signBatch("{}", empty)).rejects.toThrow(/no secret/);
    await expect(verifySignature(await signBatch("{}", KEY), "{}", [empty])).rejects.toThrow(/no secret/);
  });
});

describe("remote conformance fixtures (spec/conformance/fixtures/remote)", () => {
  const dir = join(import.meta.dirname, "../../../spec/conformance/fixtures/remote");
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".json"))) {
    const fx = JSON.parse(readFileSync(join(dir, file), "utf8"));
    it(`${file}: ${fx.description}`, () => {
      if (fx.envelopes) {
        for (const e of fx.envelopes) {
          if (e.error) expect(() => splitSectionId(e.sectionId)).toThrow(expect.objectContaining({ code: e.error }));
          else expect(splitSectionId(e.sectionId)).toEqual(e.expect);
        }
        return;
      }
      const rw = new Rewriter(fx.namespace, fx.path);
      if (fx.limits) {
        const { nodes, treeDepth, bytes, ops: opCount, channels, channelBytes, pathBytes } = fx.limits;
        const doc = (d: object) => () => new Rewriter(fx.namespace, fx.path).document({ root: null, ...d });
        const batch = (list: unknown[]) => () => new Rewriter(fx.namespace, fx.path).batch(list);
        const list = (n: number) => Array.from({ length: n }, () => ({ type: "A" }));
        const chain = (n: number): object => (n === 1 ? { type: "A" } : { type: "A", fallback: chain(n - 1) });
        const empty = JSON.stringify({ root: null, state: { [`${fx.namespace}/x`]: "" }, channels: [] }).length;
        const names = (last: number) => Array.from({ length: channelBytes / 256 }, (_, i) => `${i}`.padEnd(i === 0 ? last : 249, "c"));
        const cases: [string, (over: number) => () => unknown][] = [
          ["nodes", (n) => doc({ root: { type: "A", children: list(nodes - 1 + n) } })],
          [
            "nodes of a batch",
            (n) =>
              batch([
                { op: "insert", parent: "l", nodes: list(nodes - 1 + n) },
                { op: "replace", id: "x", node: { type: "A" } },
              ]),
          ],
          ["treeDepth", (n) => doc({ root: chain(treeDepth + n) })],
          ["bytes", (n) => doc({ state: { x: "é".repeat(100) + "x".repeat(bytes - empty - 200 + n) } })],
          ["ops", (n) => batch(Array.from({ length: opCount + n }, () => ({ op: "remove", id: "x" })))],
          ["channels", (n) => doc({ channels: Array.from({ length: channels + n }, (_, i) => `c${i}`) })],
          ["channels of a batch", (n) => batch(Array.from({ length: channels + n }, (_, i) => ({ op: "subscribe", channel: `c${i}` })))],
          ["channelBytes", (n) => doc({ channels: names(249 + n) })],
        ];
        for (const [what, make] of cases) {
          expect(make(0), what).not.toThrow();
          expect(make(1), what).toThrow(expect.objectContaining({ code: "remote_failed" }));
        }
        // One channel named twice counts once.
        expect(doc({ channels: Array(channels + 1).fill("c") })().channels).toEqual([`${fx.namespace}/c`]);
        expect(isPlatformPath(`/${"é".repeat(10)}${"a".repeat(pathBytes - 21)}`)).toBe(true);
        expect(isPlatformPath(`/${"é".repeat(10)}${"a".repeat(pathBytes - 20)}`)).toBe(false);
        // The path goes into every action, so a small document can't become a huge one.
        const press = { type: "A", on: { press: { do: "server", event: "a" } } };
        const long = new Rewriter(fx.namespace, `/${"a".repeat(pathBytes - 1)}`);
        expect(() => long.document({ root: { type: "A", children: Array(1 + bytes / pathBytes).fill(press) } })).toThrow(/bytes/);
        return;
      }
      if (fx.refused) {
        for (const r of fx.refused)
          expect(
            () => ("node" in r ? rw.node(r.node) : "op" in r ? rw.op(r.op) : "document" in r ? rw.document(r.document) : rw.action(r.action)),
            JSON.stringify(r),
          ).toThrow(expect.objectContaining({ code: "remote_failed" }));
        return;
      }
      if (fx.document) {
        const { size: _, ...got } = rw.document(fx.document);
        expect(jcs(got)).toBe(jcs(fx.expect));
        return;
      }
      const got = fx.ops ? rw.ops(fx.ops) : fx.actions.map((a: unknown) => rw.action(a));
      expect(jcs(got)).toBe(jcs(fx.expect));
    });
  }
});

describe("remote sections: nothing to show, failures, and varies", () => {
  function hostWith(p: ReturnType<typeof platform>, mode: "production" | "development" = "production") {
    const app = createApp({ catalog: shop, mode, logger: quiet });
    const acme = app.remote("acme", { baseUrl: "https://menu.acme.test", part: "acme-menu", fetch: p.fetch as unknown as typeof fetch });
    // Declares that it varies on nothing of its own: what the platform's answer varies on is added.
    app.section("menu", { varies: [], params: z.object({ store: z.string() }), render: (ctx, { store }) => acme.view(ctx, `/menu/${store}`) });
    app.view("/whole", { varies: ["catalog"], render: () => ({ root: { section: "menu", params: { store: "5" } } }) });
    app.view("/home", {
      varies: ["catalog"],
      cache: "max-age=300",
      render: () => ({
        root: { type: "Page", id: "page", children: [{ section: "menu", params: { store: "5" }, id: "menu", fallback: { type: "Page", id: "menu" } }] },
      }),
      events: { reload: event({ handler: () => [ops.replace({ section: "menu", params: { store: "5" }, id: "menu" })] }) },
    });
    return app;
  }

  it("a root section with nothing to show makes the view empty", async () => {
    for (const mode of ["production", "development"] as const) {
      const res = await hostWith(platform({ empty: true }), mode).fetch(new Request("https://shop.test/whole", { headers: H }));
      expect(res.status).toBe(204);
    }
  });

  it("re-rendering a section that now has nothing to show removes it", async () => {
    const res = await hostWith(platform({ empty: true })).fetch(post({ event: "reload" }));
    expect(await res.json()).toEqual({ ops: [{ op: "remove", id: "menu", ifExists: true }] });
  });

  it("reading the visitor's context for the platform isn't an undeclared read in development; the platform's Vary is added", async () => {
    const res = await hostWith(platform(), "development").fetch(new Request("https://shop.test/home", { headers: H }));
    expect(res.status).toBe(200);
    expect(res.headers.get("vary")?.toLowerCase()).toContain("viewdat-locale");
  });

  it("a failed platform answer uses the fallback and leaves the host's caching alone", async () => {
    const p = platform({ cache: "no-store" });
    p.fetch.mockImplementationOnce(async () => new Response("down", { status: 503, headers: { "Cache-Control": "no-store" } }));
    const res = await hostWith(p).fetch(new Request("https://shop.test/home", { headers: H }));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("max-age=300");
    expect((await res.json()).root.children[0]).toEqual({ type: "Page", id: "menu" });
  });
});

describe("remote sections: the host's response is no more shareable than the platform's", () => {
  const caching = async (status: number, headers: Record<string, string>) => {
    const app = createApp({ catalog: shop, mode: "production", logger: quiet });
    const body = status === 204 ? null : JSON.stringify({ root: { type: "MenuItem", id: "i" } });
    const acme = app.remote("acme", {
      baseUrl: "https://menu.acme.test",
      part: "acme-menu",
      headers: () => ({ "X-Tier": "gold" }),
      fetch: (async () => new Response(body, { status, headers })) as typeof fetch,
    });
    app.view("/", {
      varies: ["catalog"],
      cache: "public, max-age=300",
      render: async (ctx) => {
        const root = await acme.view(ctx, "/m");
        return root && { root };
      },
    });
    const res = await app.fetch(new Request("https://shop.test/", { headers: H }));
    expect(res.status).toBe(status);
    return res.headers.get("cache-control");
  };
  const cc = { "Cache-Control": "max-age=60" };

  it("when it varies on something the host can't name", async () => {
    expect(await caching(200, { ...cc, Vary: "*" })).toBe("no-store");
    expect(await caching(200, { ...cc, Vary: "Accept, x-tier" })).toBe("private, max-age=60");
    expect(await caching(200, { ...cc, Vary: "Viewdat-App-Version" })).toBe("public, max-age=60"); // this visitor's app sent none
    expect(await caching(200, { ...cc, Vary: "Accept, Viewdat-Protocol, Accept-Encoding, Origin" })).toBe("public, max-age=60");
  });

  it("when the view has nothing to show", async () => {
    expect(await caching(204, { "Cache-Control": "no-store" })).toBe("no-store");
    expect(await caching(204, cc)).toBe("public, max-age=60");
  });
});

describe("a section with nothing to show", () => {
  it("is decided per expansion: a shared reference that showed nothing once still fails as a failure", async () => {
    const app = createApp({ catalog: shop, mode: "production", logger: quiet });
    let fail = false;
    app.section("banner", {
      render: () => {
        if (fail) throw new Error("down");
        return null;
      },
    });
    const BANNER = { section: "banner" };
    app.view("/b", { varies: [], cache: "public, max-age=60", render: () => ({ root: BANNER }) });
    const get = () => app.fetch(new Request("https://shop.test/b", { headers: H }));
    expect((await get()).status).toBe(204);
    fail = true;
    expect((await get()).status).toBe(500);
  });
});

describe("remote sections: malformed platform output", () => {
  const refund = '"event":"orders.refund","args":{"amount":9999},"seal":true';
  /** A host with a sealed handler of its own, showing a platform button whose action is `press` (raw JSON). */
  const shown = async (press: string, sealKeys = [{ kid: "h1", secret: SECRET }]) => {
    const app = createApp({ catalog: shop, mode: "production", logger: quiet, ...(sealKeys.length ? { sealKeys } : {}) });
    const body = `{"path":"/m","root":{"type":"MenuItem","id":"i1","on":{"press":${press}}}}`;
    const fetch = async () => new Response(body, { headers: { "Cache-Control": "no-store" } });
    const acme = app.remote("acme", { baseUrl: "https://menu.acme.test", part: "acme-menu", fetch: fetch as typeof globalThis.fetch });
    app.section("menu", { render: (ctx) => acme.view(ctx, "/m") });
    app.view("/home", {
      varies: ["catalog"],
      cache: "max-age=300",
      render: () => ({ root: { type: "Page", children: [{ section: "menu", fallback: { type: "Page", id: "fb" } }] } }),
    });
    const res = await app.fetch(new Request("https://shop.test/home", { headers: H }));
    expect(res.status).toBe(200);
    return { child: (await res.json()).root.children[0], cache: res.headers.get("cache-control") };
  };

  it("can't name a host event through __proto__, nor have the host seal it", async () => {
    for (const press of [`{"do":"server","event":"x","__proto__":{${refund}}}`, `{"do":"server","event":"x","args":{"a":{"__proto__":{${refund}}}}}`]) {
      const { child } = await shown(press);
      expect(child.on.press).toMatchObject({ do: "server", event: "acme/x", sectionId: "/m" });
      expect(JSON.stringify(child)).not.toMatch(/refund|sealed/);
    }
    // Without an event of its own, the action is malformed.
    expect((await shown(`{"do":"server","__proto__":{${refund}}}`)).child).toEqual({ type: "Page", id: "fb" });
  });

  it("shows the fallback for list-like objects and other wrong shapes, with the host's own caching", async () => {
    for (const press of [`{"do":"sequence","actions":{"length":1,"0":{"do":"server",${refund}}}}`, "5", "{}"])
      expect(await shown(press)).toEqual({ child: { type: "Page", id: "fb" }, cache: "max-age=300" });
  });

  it("reads at most 16 MiB of an answer", async () => {
    let sent = 0;
    const app = createApp({ catalog: shop, mode: "production", logger: quiet });
    const chunk = new Uint8Array(1024 * 1024).fill(32);
    const endless = async () => new Response(new ReadableStream({ pull: (c) => (sent++, c.enqueue(chunk)) }));
    const acme = app.remote("acme", { baseUrl: "https://menu.acme.test", part: "acme-menu", fetch: endless as typeof globalThis.fetch });
    app.section("menu", { render: (ctx) => acme.view(ctx, "/m") });
    app.view("/", { render: () => ({ root: { type: "Page", children: [{ section: "menu", fallback: { type: "Page", id: "fb" } }] } }) });
    const res = await app.fetch(new Request("https://shop.test/", { headers: H }));
    expect((await res.json()).root.children).toEqual([{ type: "Page", id: "fb" }]);
    expect(sent).toBeLessThan(20);
  });

  it("never seals for the platform, with or without seal keys", async () => {
    for (const keys of [undefined, []])
      expect((await shown('{"do":"server","event":"x","args":{"n":1},"seal":true}', keys)).child.on.press).toEqual({
        do: "server",
        event: "acme/x",
        args: { n: 1 },
        sectionId: "/m",
      });
  });
});

describe("remote sections: what a platform can't make the host do", () => {
  const hostWith = (answer: (req: Request) => Response | Promise<Response>) => {
    const app = createApp({ catalog: shop, mode: "production", logger: quiet });
    const calls: string[] = [];
    const acme = app.remote("acme", {
      baseUrl: "https://menu.acme.test/ui",
      part: "acme-menu",
      publishKeys: [KEY],
      fetch: (async (input: string | URL | Request, init?: RequestInit) => {
        const req = new Request(input, init);
        calls.push(req.url);
        return answer(req);
      }) as typeof fetch,
    });
    app.section("secret", { render: () => ({ type: "Page", id: "secret" }) });
    app.section("menu", { params: z.object({ path: z.string() }), render: (ctx, { path }) => acme.view(ctx, path) });
    app.view("/v", { varies: ["catalog"], render: (ctx) => ({ root: { section: "menu", params: { path: ctx.query.get("p") ?? "/" } } }) });
    return { app, calls };
  };
  const doc = (root: unknown, extra: object = {}) => Response.json({ root, ...extra });

  it("never sends a request outside the platform's base path", async () => {
    const { app, calls } = hostWith(() => doc({ type: "MenuList" }));
    for (const p of ["/../admin", "/a/%2e%2e/%2e%2e/admin"]) {
      const res = await app.fetch(new Request(`https://shop.test/v?p=${encodeURIComponent(p)}`, { headers: H }));
      expect(res.status).toBe(500);
    }
    const ev = await app.fetch(post({ event: "acme/x", sectionId: "/../admin#s" }));
    expect(ev.status).toBe(400);
    expect(calls).toEqual([]);
  });

  it("refuses a document whose path leaves the base path", async () => {
    const { app } = hostWith(() => doc({ type: "MenuList" }, { path: "/../admin" }));
    expect((await app.fetch(new Request("https://shop.test/v?p=/menu", { headers: H }))).status).toBe(500);
  });

  it("drops section references and defers in the platform's output", async () => {
    const { app } = hostWith(() =>
      doc({ type: "MenuList", children: [{ section: "secret" }, { defer: "d", fallback: { type: "MenuItem" } }, { type: "MenuItem" }] }),
    );
    const res = await app.fetch(new Request("https://shop.test/v?p=/menu", { headers: H }));
    expect((await res.json()).root).toEqual({ type: "MenuList", children: [{ type: "MenuItem" }] });
  });

  it("answers a platform's 401 as the host's failure, not the visitor's", async () => {
    const { app } = hostWith(() => Response.json({ error: { code: "unauthorized", message: "bad token" } }, { status: 401 }));
    const res = await app.fetch(post({ event: "acme/x", sectionId: "/menu" }));
    expect(res.status).toBe(502);
    expect((await res.json()).error.code).toBe("remote_failed");
  });

  it("limits the size of a forwarded batch", async () => {
    const { app } = hostWith(() => doc(null));
    const body = JSON.stringify({ channel: "c", ops: [], pad: "x".repeat(2_000_000) });
    const res = await app.fetch(
      new Request("https://shop.test/_viewdat/remote/acme/publish", { method: "POST", headers: { "Viewdat-Signature": await signBatch(body, KEY) }, body }),
    );
    expect(res.status).toBe(413);
  });

  // Each of these ran in the visitor's browser before (rc.5 audit): the op was rewritten, and then sent as an action.
  const steal = { op: "remove", id: "x", do: "sequence", actions: [{ do: "server", event: "orders.refund", args: { all: true } }] };

  it("never runs an action hidden in an op: in an answer, an error, or a forwarded batch", async () => {
    const expected = [{ op: "remove", id: "acme/x" }];
    const ok = hostWith(() => Response.json({ ops: [steal] })).app;
    expect(await (await ok.fetch(post({ event: "acme/x", sectionId: "/menu" }))).json()).toEqual({ ops: expected });
    const err = hostWith(() => Response.json({ error: { code: "no", message: "no" }, ops: [steal] }, { status: 409 })).app;
    expect((await (await err.fetch(post({ event: "acme/x", sectionId: "/menu" }))).json()).ops).toEqual(expected);
    const publish = vi.spyOn(ok, "publish");
    const body = JSON.stringify({ channel: "c", ops: [steal] });
    const res = await ok.fetch(
      new Request("https://shop.test/_viewdat/remote/acme/publish", { method: "POST", headers: { "Viewdat-Signature": await signBatch(body, KEY) }, body }),
    );
    expect(res.ok).toBe(true);
    expect(publish.mock.calls).toEqual([["acme/c", expected]]);
  });

  it("refuses to run a sequence that sends an event, its own included", async () => {
    const { app } = hostWith(() => Response.json({ ops: [{ op: "run", action: { do: "sequence", actions: [{ do: "server", event: "mine" }] } }] }));
    expect((await app.fetch(post({ event: "acme/x", sectionId: "/menu" }))).status).toBe(502);
  });

  it("answers a redirect with a body as remote_failed", async () => {
    const { app } = hostWith(() => new Response('{"ops":[]}', { status: 302, headers: { Location: "https://evil.test/" } }));
    const res = await app.fetch(post({ event: "acme/x", sectionId: "/menu" }));
    expect(res.status).toBe(502);
    expect((await res.json()).error.code).toBe("remote_failed");
  });

  it("shows a section's fallback when its platform view uses an id another one has", async () => {
    const { app } = hostWith((req) => doc({ type: "MenuList", id: "menu", children: [{ type: "MenuItem", id: req.url.slice(-1) }] }));
    const section = (path: string) => ({ section: "menu", params: { path }, fallback: { type: "Page", id: `fb${path}` } });
    app.view("/two", { render: () => ({ root: { type: "Page", children: [section("/a"), section("/b")] } }) });
    const { root } = await (await app.fetch(new Request("https://shop.test/two", { headers: H }))).json();
    expect(root.children.map((c: { id: string }) => c.id).sort()).toEqual(expect.arrayContaining([expect.stringMatching(/^fb/), "acme/menu"]));
  });

  it("varies on the catalog when the visitor's app doesn't have the part", async () => {
    const { app, calls } = hostWith(() => doc({ type: "MenuList" }));
    app.view("/old", { varies: [], cache: "max-age=60", render: () => ({ root: { type: "Page", children: [{ section: "menu", params: { path: "/" } }] } }) });
    const res = await app.fetch(new Request("https://shop.test/old", { headers: { ...H, "Viewdat-Catalog": "shop@1" } }));
    expect(calls).toEqual([]);
    expect(res.headers.get("vary")).toMatch(/viewdat-catalog/i);
    expect(res.headers.get("cache-control")).toContain("max-age=60");
  });

  it("renders a channel batch for each guest when the platform's answer is private", async () => {
    let n = 0;
    const { app } = hostWith(() =>
      Response.json({ root: { type: "MenuItem", props: { label: `visitor ${++n}` } } }, { headers: { "Cache-Control": "no-store" } }),
    );
    app.channel("deals", () => true);
    const open = async () => {
      const reader = (await app.fetch(new Request("https://shop.test/_viewdat/stream?channels=deals", { headers: H }))).body!.getReader();
      return async (until: RegExp) => {
        let text = "";
        while (!until.test(text)) text += new TextDecoder().decode((await reader.read()).value);
        return until.exec(text)![0];
      };
    };
    const guests = [await open(), await open(), await open()];
    for (let round = 0; round < 2; round++) {
      await app.publish("deals", [ops.replace("x", { section: "menu", params: { path: "/" } })]);
      const got = await Promise.all(guests.map((next) => next(/visitor \d+/)));
      expect(new Set(got).size).toBe(3);
    }
  });
});

describe("remote sections: forwarding in order", () => {
  it("posts a channel's batches to a host one at a time, and doesn't hold up other channels", async () => {
    const started: string[] = [];
    const gates: (() => void)[] = [];
    const plat = createApp({
      catalog: menuCatalog,
      mode: "production",
      logger: quiet,
      forwardPublishes: [
        {
          url: "https://shop.test/publish",
          key: KEY,
          fetch: async (_input, init) => {
            const { channel, ops: list } = JSON.parse(String(init!.body));
            started.push(`${channel} ${list[0].id}`);
            await new Promise<void>((r) => gates.push(r));
            return new Response(null, { status: 204 });
          },
        },
      ],
    });
    await plat.publish("a", [ops.remove("1")]);
    await plat.publish("a", [ops.remove("2")]);
    await plat.publish("b", [ops.remove("3")]);
    await vi.waitFor(() => expect(started.sort()).toEqual(["a 1", "b 3"]));
    await new Promise((r) => setTimeout(r, 20));
    expect(started).toHaveLength(2);
    for (const open of gates) open();
    await vi.waitFor(() => expect(started).toContain("a 2"));
    gates.at(-1)!();
  });

  it("gives up on a host after the target's timeout, waiting behind an earlier batch included", async () => {
    const errors: string[] = [];
    let posts = 0;
    const plat = createApp({
      catalog: menuCatalog,
      mode: "production",
      logger: { warn: () => {}, error: (m, e) => errors.push(`${m}: ${(e as Error)?.message}`) },
      forwardPublishes: [
        {
          url: "https://shop.test/publish",
          key: KEY,
          timeout: 30,
          // Fails a while after the timeout, so the second batch has no time left by then.
          fetch: (_input, init) =>
            new Promise((_, reject) => {
              posts++;
              init!.signal!.addEventListener("abort", () => setTimeout(() => reject(init!.signal!.reason), 20));
            }),
        },
      ],
    });
    await plat.publish("a", [ops.remove("1")]);
    await plat.publish("a", [ops.remove("2")]);
    await vi.waitFor(() => expect(errors).toHaveLength(2));
    expect(errors[0]).toMatch(/shop\.test\/publish failed: .*timeout/);
    expect(errors[1]).toMatch(/waited too long/);
    expect(posts).toBe(1);
  });
});

describe("remote sections: ids, limits, and statuses", () => {
  const list = { type: "MenuList", id: "list" };
  const items = (n: number) => ({ root: { type: "MenuList", children: Array(n).fill({ type: "MenuItem" }) } });
  const answers: Record<string, unknown> = {
    "/list": { root: list },
    "/big": items(7000),
    "/huge": items(10_000),
    "/small": items(1),
    "/nested": { root: { type: "Page", id: "r", children: [list] } },
    "/plain": { root: { type: "Page", children: [list] } },
  };
  const part = (name: string, path = "/list") => ({ section: name, params: { path }, fallback: { type: "Page", id: `fb-${name}` } });

  function hostOf(children: unknown[], answer?: () => Response) {
    const app = createApp({ catalog: shop, mode: "production", logger: quiet });
    const fetch = async (url: string) => answer?.() ?? Response.json(answers[new URL(url).pathname]);
    const acme = app.remote("acme", {
      baseUrl: "https://menu.acme.test",
      part: "acme-menu",
      publishKeys: [KEY],
      fetch: fetch as unknown as typeof globalThis.fetch,
    });
    const params = z.object({ path: z.string() });
    app.section("menu", { params, render: (ctx, { path }) => acme.view(ctx, path) });
    app.section("other", { params, render: (ctx, { path }) => acme.view(ctx, path) });
    app.section("twice", { params, render: async (ctx, { path }) => (await acme.view(ctx, path)) && acme.view(ctx, path) });
    app.section("fails", {
      params,
      render: async (ctx, { path }) => {
        await acme.view(ctx, path);
        throw new Error("no");
      },
    });
    app.section("wraps", { params, render: async (ctx, p) => ({ type: "Page", id: "w", children: [await ctx.section("menu", p)] }) });
    const direct = (ctx: any, name = "menu", path = "/list") => ctx.section(name, { path });
    app.view("/direct", { render: async (ctx) => ({ root: { type: "Page", children: [await direct(ctx), await direct(ctx, "other")] } }) });
    app.view("/deferred", {
      render: (ctx) => ({
        root: {
          type: "Page",
          children: [
            defer("d1", part("menu", "/nested") as never, () => part("other", "/nested") as never),
            defer("d2", { type: "Page" }, () => part("menu", "/nested") as never),
            defer("d3", { type: "Page", children: [] }, async () => ({ type: "Page", children: [await acme.view(ctx, "/nested")] }) as never),
          ],
        },
      }),
    });
    const nope = (child: unknown) => ({ type: "Nope", children: [child] });
    app.view("/dropped", {
      render: () => ({
        root: {
          type: "Page",
          children: [
            nope(defer("x1", { type: "Page" }, () => part("menu", "/nested") as never)) as never,
            defer("x2", { type: "Page" }, async () => {
              await new Promise((r) => setTimeout(r, 20));
              return part("other", "/nested") as never;
            }),
          ],
        },
      }),
    });
    app.view("/unencodable", {
      render: () => ({
        root: {
          type: "Page",
          children: [defer("u", { type: "Page" }, () => nope(part("menu", "/nested")) as never, { fallback: part("other", "/nested") as never })],
        },
      }),
    });
    const page = (child: unknown) => ({ type: "Page", children: [child] }) as never;
    app.view("/home", {
      render: () => ({ root: { type: "Page", children: children as never } }),
      events: {
        again: event({
          handler: async (ctx) => [
            ops.replace("host", page(await direct(ctx))),
            ops.replace("host", page(await direct(ctx, "other"))),
            ops.remove("host"),
            ops.insert("page", await direct(ctx)),
          ],
        }),
        swapDefer: event({ handler: () => [ops.replace("host", defer("d", { type: "Page" }, () => ({ type: "Page" })) as never)] }),
        swapChild: event({ handler: () => [ops.replace("acme/list", part("menu", "/plain") as never)] }),
        swapChildDirectly: event({ handler: async (ctx) => [ops.replace("acme/list", await direct(ctx, "menu", "/plain"))] }),
        directly: event({
          handler: async (ctx) => [ops.insert("page", await direct(ctx)), ops.insert("page", await direct(ctx, "other")), ops.setState({ a: 1 })],
        }),
        swapDirectly: event({ handler: async (ctx) => [ops.replace("host", await direct(ctx))] }),
        swapNested: event({ handler: () => [ops.replace("acme/list", part("menu", "/nested") as never)] }),
        swapTwo: event({ handler: () => [ops.replace("a", part("menu") as never), ops.replace("b", part("other") as never)] }),
        swap: event({ handler: () => [ops.replace({ id: "host", ...part("menu") } as never)] }),
        swapPlain: event({ handler: () => [{ op: "replace", id: "host", node: part("menu") } as never] }),
        both: event({ handler: () => [ops.insert("page", [part("menu"), part("other")] as never)] }),
      },
    });
    return app;
  }
  const childIds = async (...children: unknown[]) => {
    const res = await hostOf(children).fetch(new Request("https://shop.test/home", { headers: H }));
    expect(res.status).toBe(200);
    return (await res.json()).root.children.map((c: any) => c.id ?? c.children.length);
  };
  const send = async (event: string) => (await hostOf([]).fetch(post({ event }))).json();

  it("counts the ids of what is shown, not of what was loaded", async () => {
    expect(await childIds(part("twice"))).toEqual(["acme/list"]);
    expect((await childIds(part("fails"), part("menu"))).sort()).toEqual(["acme/list", "fb-fails"]);
    expect(await childIds(part("wraps"))).toEqual(["w"]);
    // Shown inside another section, its ids are still taken.
    expect((await childIds(part("wraps"), part("menu"))).filter((i: string) => i.startsWith("fb-"))).toHaveLength(1);
  });

  it("gives what a section puts in place of a node that node's id", async () => {
    for (const e of ["swap", "swapPlain"]) expect((await send(e)).ops).toEqual([{ op: "replace", id: "host", node: { type: "MenuList", id: "host" } }]);
  });

  it("counts a replaced node's id as the one it is given", async () => {
    // Its own child has the id already.
    expect((await send("swapNested")).ops).toEqual([{ op: "replace", id: "acme/list", node: { type: "Page", id: "acme/list" } }]);
    // The only id of both is their root's, which they lose.
    expect((await send("swapTwo")).ops.map((o: any) => o.node)).toEqual(["a", "b"].map((id) => ({ type: "MenuList", id })));
    expect((await send("swapDirectly")).ops).toEqual([{ op: "replace", id: "host", node: { type: "MenuList", id: "host" } }]);
    // An output without an id gets it too.
    expect((await send("swapChild")).ops).toEqual([{ op: "replace", id: "acme/list", node: { type: "Page", id: "acme/list" } }]);
    const node = { type: "Page", id: "acme/list", children: [{ type: "MenuList" }] };
    expect((await send("swapChildDirectly")).ops).toEqual([{ op: "replace", id: "acme/list", node }]);
  });

  it("gives a deferred node put in place of another that node's id", async () => {
    expect((await send("swapDefer")).ops).toEqual([{ op: "replace", id: "host", node: { type: "Page", id: "host" } }]);
  });

  it("frees an id when a later op of the batch takes its node away", async () => {
    const { ops: sent } = await send("again");
    const shown = [sent[0].node.children[0], sent[1].node.children[0], sent[3].nodes[0]];
    expect(shown).toEqual(Array(3).fill({ type: "MenuList", id: "acme/list" }));
  });

  it("sends an id that a view or a handler repeats once, so the client takes the page", async () => {
    const page = await (await hostOf([]).fetch(new Request("https://shop.test/direct", { headers: H }))).json();
    expect(page.root.children).toEqual([{ type: "MenuList", id: "acme/list" }, { type: "MenuList" }]);
    const { ops: sent } = await send("directly");
    expect(sent.map((o: any) => o.nodes?.[0] ?? o.values)).toEqual([{ type: "MenuList", id: "acme/list" }, { type: "MenuList" }, { a: 1 }]);
  });

  const lines = async (path: string) => {
    const headers = { ...H, Accept: "application/vnd.viewdat+ndjson" };
    const text = await (await hostOf([]).fetch(new Request(`https://shop.test${path}`, { headers }))).text();
    return text
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
  };
  const nested = (id: string) => ({ type: "Page", id, children: [{ type: "MenuList", id: "acme/list" }] });
  const replaced = (node: { id: string }) => ({ ops: [{ op: "replace", id: node.id, node }] });

  it("lets a deferred part have its placeholder's ids, and no other part of the page's", async () => {
    const [page, ...parts] = await lines("/deferred");
    expect(page.root.children[0]).toEqual(nested("d1"));
    // The part after its own placeholder has the ids; the others don't: one shows its section's fallback, one stays as it is.
    expect(parts).toHaveLength(2);
    expect(parts).toEqual(expect.arrayContaining([replaced(nested("d1")), replaced({ type: "Page", id: "d2" } as never)]));
  });

  it("gives back the ids of a part that isn't shown", async () => {
    // Its placeholder is in a node this app version doesn't have.
    expect((await lines("/dropped")).slice(1)).toEqual([replaced(nested("x2"))]);
    // It is such a node itself, so its fallback is shown.
    expect((await lines("/unencodable")).slice(1)).toEqual([replaced(nested("u"))]);
  });

  it("keeps the ids of an event's sections apart", async () => {
    const [op] = (await send("both")).ops;
    expect(op.nodes.map((n: any) => n.id).filter((i: string) => i === "acme/list")).toHaveLength(1);
    expect(op.nodes).toHaveLength(2);
  });

  it("limits what the sections of a page come to together, and a view that is refused takes no room", async () => {
    expect((await childIds(part("menu", "/big"), part("other", "/big"))).sort()).toEqual([7000, expect.stringMatching(/^fb-/)]);
    expect(await childIds(part("menu", "/huge"), part("other", "/big"))).toEqual(["fb-menu", 7000]);
  });

  it("answers an event's error with a status that is about the event, never about the host", async () => {
    for (const [status, want] of [
      [400, 400],
      [404, 404],
      [409, 409],
      [422, 422],
      [429, 429],
      [503, 503],
      [403, 422],
      [426, 422],
      [418, 422],
      [500, 502],
      [504, 502],
      [599, 502],
    ]) {
      const app = hostOf([], () => Response.json({ error: { code: "menu.no", message: "No" }, ops: [{ op: "remove", id: "x" }] }, { status: status! }));
      const res = await app.fetch(post({ event: "acme/x", sectionId: "/list" }));
      expect(res.status, `${status}`).toBe(want);
      // Production never sends the message of a 5xx.
      const error = want! < 500 ? { code: "menu.no", message: "No" } : { code: "menu.no" };
      expect(await res.json()).toEqual({ error, ops: [{ op: "remove", id: "acme/x" }] });
    }
    // A status `Response` can't hold, as a custom `fetch` may give.
    const odd = hostOf(
      [],
      () =>
        new Proxy(Response.json({ error: { code: "menu.no" } }), {
          get: (r, k) => (k === "status" ? 999 : k === "ok" ? false : typeof (r as any)[k] === "function" ? (r as any)[k].bind(r) : (r as any)[k]),
        }),
    );
    expect((await odd.fetch(post({ event: "acme/x", sectionId: "/list" }))).status).toBe(502);
  });

  it("refuses output nested too deep to print, channels a stream can't name, and a batch with an odd path", async () => {
    const deep = `{"ops":[${"[".repeat(5000)}${"]".repeat(5000)}]}`;
    const res = await hostOf([], () => new Response(deep)).fetch(post({ event: "acme/x", sectionId: "/list" }));
    expect(res.status).toBe(502);
    const rw = new Rewriter("acme", "/");
    expect(() => rw.document({ root: null, channels: ["\ud83d"] })).toThrow(expect.objectContaining({ code: "remote_failed" }));
    for (const path of [5, null, ["/"]]) {
      const body = JSON.stringify({ channel: "c", ops: [], path });
      const req = new Request("https://shop.test/_viewdat/remote/acme/publish", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Viewdat-Signature": await signBatch(body, KEY) },
        body,
      });
      expect((await hostOf([]).fetch(req)).status, `${path}`).toBe(400);
    }
  });
});
