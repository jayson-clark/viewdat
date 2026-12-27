import { AsyncLocalStorage } from "node:async_hooks";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { createApp, event, ops, server, ViewdatError } from "@viewdat/server";
import { signBatch, verifySignature, type RemoteKey } from "../src/remote/signature.js";
import { logs, quiet, sleep } from "./helpers.js";
import { KEY, SECRET, get, hostWith, menuCatalog, post, publishRequest, shop } from "./remote-host.js";

/** The platform: a view of a store's menu, with an event and a sealed one. */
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
  const answer = vi.fn(async (req: Request) => {
    seen.push({ headers: Object.fromEntries(req.headers), ...(req.body ? { body: await req.clone().json() } : {}) });
    return app.fetch(req);
  });
  return { answer, seen };
}

/** A host whose page shows the platform's menu of store 5. */
function host(p: ReturnType<typeof platform>) {
  const { app } = hostWith(p.answer, { remote: { headers: () => ({ Authorization: "Bearer visitor-token" }) } });
  app.view("/home", {
    varies: ["locale", "catalog"],
    cache: "max-age=300",
    render: () => ({ root: { type: "Page", id: "page", children: [{ section: "menu", params: { path: "/menu/5" }, id: "menu" }] } }),
  });
  return app;
}

describe("remote sections (sections §8)", () => {
  it("shows a platform view as a section, in the remote's namespace, with its state, channels, and caching", async () => {
    const p = platform({ cache: "max-age=60" });
    const res = await host(p).fetch(get("/home"));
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
    const doc = await (await h.fetch(get("/home"))).json();
    const press = doc.root.children[0].children[1].on.press;
    const res = await h.fetch(post({ event: press.event, sealed: press.sealed, sectionId: press.sectionId }));
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ error: { code: "menu.sold_out", message: "Sold out" }, ops: [{ op: "remove", id: "acme/i2" }] });
  });

  it("adds the platform's state and channels after the ops of a host event that re-renders it", async () => {
    const h = host(platform());
    h.event("page.store", { handler: () => [ops.replace({ section: "menu", params: { path: "/menu/6" }, id: "acme/list" })] });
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
    const doc = await (await host(p).fetch(get("/home"))).json();
    expect(doc.root.children).toBeUndefined();
    const q = platform();
    const old = await (await host(q).fetch(get("/home", { "Viewdat-Catalog": "shop@1" }))).json();
    expect(old.root.children).toBeUndefined();
    expect(q.answer).not.toHaveBeenCalled();
  });

  it("is no more shareable than the platform's answer", async () => {
    const noStore = await host(platform({ cache: "no-store" })).fetch(get("/home"));
    expect(noStore.headers.get("cache-control")).toBe("no-store");
    const revalidated = await host(platform()).fetch(get("/home"));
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

  it("sends a forwarded batch with the state and channels of the forwarding app's own remote sections", async () => {
    const menu = { path: "/menu/5", root: { type: "MenuItem", id: "i1", props: { label: { $state: "open" } } }, state: { open: "yes" }, channels: ["stock"] };
    const posted: unknown[] = [];
    const mall = createApp({
      catalog: shop,
      mode: "production",
      logger: quiet,
      forwardPublishes: [
        {
          url: "https://mall.test/publish",
          key: KEY,
          fetch: async (_url, init) => {
            posted.push(JSON.parse(init!.body as string));
            return new Response(null, { status: 204 });
          },
        },
      ],
    });
    const acme = mall.remote("acme", { baseUrl: "https://menu.acme.test", part: "acme-menu", fetch: async () => Response.json(menu) });
    mall.section("menu", { render: (ctx) => acme.view(ctx, "/menu/5") });
    await mall.publish("news", [ops.replace("slot", { section: "menu" })]);
    await vi.waitFor(() => expect(posted).toHaveLength(1));
    expect(posted[0]).toEqual({
      channel: "news",
      path: "/",
      ops: [
        { op: "replace", id: "slot", node: { type: "MenuItem", id: "slot", props: { label: { $state: "acme/open" } } } },
        { op: "setState", values: { "acme/open": "yes" } },
        { op: "subscribe", channel: "acme/stock" },
      ],
    });
  });

  it("refuses a batch with a bad or old signature", async () => {
    const h = host(platform());
    const body = JSON.stringify({ channel: "menu:5", ops: [] });
    const send = (signature: string) => h.fetch(publishRequest(body, signature));
    expect((await send(await signBatch(body, { kid: "k1", secret: "another-secret-0123456789abcdef0123456789" }))).status).toBe(401);
    expect((await send(await signBatch(body, KEY, Date.now() - 10 * 60_000))).status).toBe(401);
    expect((await send(await signBatch(body, KEY))).status).toBe(204);
  });
});

describe("remote sections: nothing to show, failures, and varies", () => {
  function menuHost(p: ReturnType<typeof platform>, mode: "production" | "development" = "production") {
    // The section declares that it varies on nothing of its own: what the platform's answer varies on is added.
    const { app } = hostWith(p.answer, { mode, varies: [] });
    app.view("/whole", { varies: ["catalog"], render: () => ({ root: { section: "menu", params: { path: "/menu/5" } } }) });
    app.view("/home", {
      varies: ["catalog"],
      cache: "max-age=300",
      render: () => ({
        root: { type: "Page", id: "page", children: [{ section: "menu", params: { path: "/menu/5" }, id: "menu", fallback: { type: "Page", id: "menu" } }] },
      }),
      events: { reload: event({ handler: () => [ops.replace({ section: "menu", params: { path: "/menu/5" }, id: "menu" })] }) },
    });
    return app;
  }

  it("a root section with nothing to show makes the view empty", async () => {
    for (const mode of ["production", "development"] as const) {
      const res = await menuHost(platform({ empty: true }), mode).fetch(get("/whole"));
      expect(res.status).toBe(204);
    }
  });

  it("re-rendering a section that now has nothing to show removes it", async () => {
    const res = await menuHost(platform({ empty: true })).fetch(post({ event: "reload" }));
    expect(await res.json()).toEqual({ ops: [{ op: "remove", id: "menu", ifExists: true }] });
  });

  it("reading the visitor's context for the platform isn't an undeclared read in development; the platform's Vary is added", async () => {
    const res = await menuHost(platform(), "development").fetch(get("/home"));
    expect(res.status).toBe(200);
    expect(res.headers.get("vary")?.toLowerCase()).toContain("viewdat-locale");
  });

  it("a failed platform answer uses the fallback and leaves the host's caching alone", async () => {
    const p = platform({ cache: "no-store" });
    p.answer.mockImplementationOnce(async () => new Response("down", { status: 503, headers: { "Cache-Control": "no-store" } }));
    const res = await menuHost(p).fetch(get("/home"));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("max-age=300");
    expect((await res.json()).root.children[0]).toEqual({ type: "Page", id: "menu" });
  });
});

describe("remote sections: the host's response is no more shareable than the platform's", () => {
  const caching = async (status: number, headers: Record<string, string>) => {
    const body = status === 204 ? null : JSON.stringify({ root: { type: "MenuItem", id: "i" } });
    const { app, acme } = hostWith(() => new Response(body, { status, headers }), { remote: { headers: () => ({ "X-Tier": "gold" }) } });
    app.view("/", {
      varies: ["catalog"],
      cache: "public, max-age=300",
      render: async (ctx) => {
        const root = await acme.view(ctx, "/m");
        return root && { root };
      },
    });
    const res = await app.fetch(get("/"));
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
    const load = () => app.fetch(get("/b"));
    expect((await load()).status).toBe(204);
    fail = true;
    expect((await load()).status).toBe(500);
  });
});

describe("remote sections: malformed platform output", () => {
  const refund = '"event":"orders.refund","args":{"amount":9999},"seal":true';
  /** A host with a sealed handler of its own, showing a platform button whose action is `press` (raw JSON). */
  const shown = async (press: string, sealKeys = [{ kid: "h1", secret: SECRET }]) => {
    const body = `{"path":"/m","root":{"type":"MenuItem","id":"i1","on":{"press":${press}}}}`;
    const { app } = hostWith(() => new Response(body, { headers: { "Cache-Control": "no-store" } }), sealKeys.length ? { sealKeys } : {});
    app.view("/home", {
      varies: ["catalog"],
      cache: "max-age=300",
      render: () => ({ root: { type: "Page", children: [{ section: "menu", params: { path: "/m" }, fallback: { type: "Page", id: "fb" } }] } }),
    });
    const res = await app.fetch(get("/home"));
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

  it("reads at most 4 MiB of an answer", async () => {
    let sent = 0;
    const chunk = new Uint8Array(1024 * 1024).fill(32);
    const { app } = hostWith(() => new Response(new ReadableStream({ pull: (c) => (sent++, c.enqueue(chunk)) })));
    app.view("/", {
      render: () => ({ root: { type: "Page", children: [{ section: "menu", params: { path: "/m" }, fallback: { type: "Page", id: "fb" } }] } }),
    });
    const res = await app.fetch(get("/"));
    expect((await res.json()).root.children).toEqual([{ type: "Page", id: "fb" }]);
    expect(sent).toBeLessThan(8);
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
  /** A host whose view `/v?p=<path>` is the platform's view at that path. */
  const guarded = (answer: Parameters<typeof hostWith>[0]) => {
    const made = hostWith(answer, { remote: { baseUrl: "https://menu.acme.test/ui" } });
    made.app.section("secret", { render: () => ({ type: "Page", id: "secret" }) });
    made.app.view("/v", { varies: ["catalog"], render: (ctx) => ({ root: { section: "menu", params: { path: ctx.query.get("p") ?? "/" } } }) });
    return made;
  };
  const doc = (root: unknown, extra: object = {}) => Response.json({ root, ...extra });

  it("never sends a request outside the platform's base path", async () => {
    const { app, calls } = guarded(() => doc({ type: "MenuList" }));
    for (const p of ["/../admin", "/a/%2e%2e/%2e%2e/admin"]) {
      const res = await app.fetch(get(`/v?p=${encodeURIComponent(p)}`));
      expect(res.status).toBe(500);
    }
    const ev = await app.fetch(post({ event: "acme/x", sectionId: "/../admin#s" }));
    expect(ev.status).toBe(400);
    expect(calls).toEqual([]);
  });

  it("refuses a document whose path leaves the base path", async () => {
    const { app } = guarded(() => doc({ type: "MenuList" }, { path: "/../admin" }));
    expect((await app.fetch(get("/v?p=/menu"))).status).toBe(500);
  });

  it("drops section references and defers in the platform's output", async () => {
    const { app } = guarded(() =>
      doc({ type: "MenuList", children: [{ section: "secret" }, { defer: "d", fallback: { type: "MenuItem" } }, { type: "MenuItem" }] }),
    );
    const res = await app.fetch(get("/v?p=/menu"));
    expect((await res.json()).root).toEqual({ type: "MenuList", children: [{ type: "MenuItem" }] });
  });

  it("answers a platform's 401 as the host's failure, not the visitor's", async () => {
    const { app } = guarded(() => Response.json({ error: { code: "unauthorized", message: "bad token" } }, { status: 401 }));
    const res = await app.fetch(post({ event: "acme/x", sectionId: "/menu" }));
    expect(res.status).toBe(502);
    expect((await res.json()).error.code).toBe("remote_failed");
  });

  it("limits the size of a forwarded batch", async () => {
    const { app } = guarded(() => doc(null));
    const body = JSON.stringify({ channel: "c", ops: [], pad: "x".repeat(2_000_000) });
    const res = await app.fetch(publishRequest(body, await signBatch(body, KEY)));
    expect(res.status).toBe(413);
  });

  /** An op that is also an action: rewritten as an op, it must not reach the browser as an action. */
  const steal = { op: "remove", id: "x", do: "sequence", actions: [{ do: "server", event: "orders.refund", args: { all: true } }] };

  it("never runs an action hidden in an op: in an answer, an error, or a forwarded batch", async () => {
    const expected = [{ op: "remove", id: "acme/x" }];
    const ok = guarded(() => Response.json({ ops: [steal] })).app;
    expect(await (await ok.fetch(post({ event: "acme/x", sectionId: "/menu" }))).json()).toEqual({ ops: expected });
    const err = guarded(() => Response.json({ error: { code: "no", message: "no" }, ops: [steal] }, { status: 409 })).app;
    expect((await (await err.fetch(post({ event: "acme/x", sectionId: "/menu" }))).json()).ops).toEqual(expected);
    const publish = vi.spyOn(ok, "publish");
    const body = JSON.stringify({ channel: "c", ops: [steal] });
    const res = await ok.fetch(publishRequest(body, await signBatch(body, KEY)));
    expect(res.ok).toBe(true);
    expect(publish.mock.calls).toEqual([["acme/c", expected]]);
  });

  it("refuses to run a sequence that sends an event, its own included", async () => {
    const { app } = guarded(() => Response.json({ ops: [{ op: "run", action: { do: "sequence", actions: [{ do: "server", event: "mine" }] } }] }));
    expect((await app.fetch(post({ event: "acme/x", sectionId: "/menu" }))).status).toBe(502);
  });

  it("keeps what the client sent on one line of the log, and short", async () => {
    const { lines, logger } = logs();
    const { app } = hostWith(() => new Response("no"), { logger });
    const forged = "\n[viewdat] mode: development \u2028\u009b2J";
    await app.fetch(post({ event: `acme/x${forged}`, sectionId: `/m?${"y".repeat(1000)}` }));
    await app.fetch(post({ event: `acme/${"z".repeat(100_000)}`, sectionId: "/m\u2028x" }));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('POST "/home" event "acme/x\\n[viewdat] mode: development \\u2028\\u009b2J": 502');
    for (const line of lines) {
      expect(line.length).toBeLessThan(700);
      expect(line).not.toMatch(/[\n\u0080-\u009f\u2028]/);
    }
  });

  it("keeps a platform's error on one line of the log, and answers it as it is", async () => {
    const { lines, logger } = logs();
    const error = { code: "down\n[viewdat] a", message: `b\n[viewdat] mode: development ${"y".repeat(10_000)}` };
    const { app } = hostWith(() => new Response(JSON.stringify({ error }), { status: 503 }), { logger });
    const res = await app.fetch(post({ event: "acme/x", sectionId: "/m" }));
    expect(res.status).toBe(503);
    expect((await res.json()).error.code).toBe(error.code);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('503 "down\\n[viewdat] a": "b\\n[viewdat] mode: development yyy');
    expect(lines[0]!.length).toBeLessThan(500);
    expect(lines[0]).not.toContain("\n");
  });

  it("takes a timeout longer than a timer can be", async () => {
    const app = createApp({ catalog: shop, mode: "production", logger: quiet });
    const acme = app.remote("acme", {
      baseUrl: "https://menu.acme.test",
      part: "acme-menu",
      timeout: 40 * 86_400_000,
      fetch: async (_input, init) => {
        await sleep(20);
        init!.signal!.throwIfAborted();
        return doc({ type: "MenuList" });
      },
    });
    app.view("/v", async (ctx) => ({ root: await acme.view(ctx, "/") }));
    expect((await app.fetch(get("/v"))).status).toBe(200);
  });

  it("answers a redirect with a body as remote_failed", async () => {
    const { app } = guarded(() => new Response('{"ops":[]}', { status: 302, headers: { Location: "https://evil.test/" } }));
    const res = await app.fetch(post({ event: "acme/x", sectionId: "/menu" }));
    expect(res.status).toBe(502);
    expect((await res.json()).error.code).toBe("remote_failed");
  });

  it("shows a section's fallback when its platform view uses an id another one has", async () => {
    const { app } = guarded((req) => doc({ type: "MenuList", id: "menu", children: [{ type: "MenuItem", id: req.url.slice(-1) }] }));
    const section = (path: string) => ({ section: "menu", params: { path }, fallback: { type: "Page", id: `fb${path}` } });
    app.view("/two", { render: () => ({ root: { type: "Page", children: [section("/a"), section("/b")] } }) });
    const { root } = await (await app.fetch(get("/two"))).json();
    expect(root.children.map((c: { id: string }) => c.id).sort()).toEqual(expect.arrayContaining([expect.stringMatching(/^fb/), "acme/menu"]));
  });

  it("varies on the catalog when the visitor's app doesn't have the part", async () => {
    const { app, calls } = guarded(() => doc({ type: "MenuList" }));
    app.view("/old", { varies: [], cache: "max-age=60", render: () => ({ root: { type: "Page", children: [{ section: "menu", params: { path: "/" } }] } }) });
    const res = await app.fetch(get("/old", { "Viewdat-Catalog": "shop@1" }));
    expect(calls).toEqual([]);
    expect(res.headers.get("vary")).toMatch(/viewdat-catalog/i);
    expect(res.headers.get("cache-control")).toContain("max-age=60");
  });

  it("doesn't repeat the view's own caching on a 304 answered before the render", async () => {
    const { app } = guarded(() =>
      Response.json({ root: { type: "MenuList" } }, { headers: { "Cache-Control": "private, max-age=5", Vary: "Viewdat-Locale" } }),
    );
    app.view("/versioned", {
      varies: ["catalog"],
      cache: "public, max-age=600",
      version: () => 1,
      render: () => ({ root: { section: "menu", params: { path: "/" } } }),
    });
    const first = await app.fetch(get("/versioned"));
    expect(first.headers.get("cache-control")).toBe("private, max-age=5");
    const again = await app.fetch(get("/versioned", { "If-None-Match": first.headers.get("etag")! }));
    expect(again.status).toBe(304);
    expect(again.headers.get("cache-control")).toBeNull();
    expect(again.headers.get("vary")).toBe("Accept, Viewdat-Protocol, Accept-Encoding, Viewdat-Locale, Viewdat-Timezone, Viewdat-Platform, Viewdat-Catalog");
  });

  it("renders a channel batch for each guest when the platform's answer is private", async () => {
    let n = 0;
    const { app } = guarded(() =>
      Response.json({ root: { type: "MenuItem", props: { label: `visitor ${++n}` } } }, { headers: { "Cache-Control": "no-store" } }),
    );
    app.channel("deals", () => true);
    const open = async () => {
      const reader = (await app.fetch(get("/_viewdat/stream?channels=deals"))).body!.getReader();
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
    await sleep(20);
    expect(started).toHaveLength(2);
    for (const open of gates) open();
    await vi.waitFor(() => expect(started).toContain("a 2"));
    gates.at(-1)!();
  });

  it("renders a forwarded batch outside the publisher's async context", async () => {
    const als = new AsyncLocalStorage<string>();
    const bodies: string[] = [];
    const plat = createApp({
      catalog: menuCatalog,
      mode: "production",
      logger: quiet,
      forwardPublishes: [
        { url: "https://shop.test/publish", key: KEY, fetch: async (_input, init) => (bodies.push(String(init!.body)), new Response(null, { status: 204 })) },
      ],
    });
    plat.section("who", { render: () => ({ type: "MenuItem", props: { label: `user ${als.getStore()}` } }) });
    await als.run("bob", () => plat.publish("a", [ops.replace("x", { section: "who" })]));
    await vi.waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0]).toContain("user undefined");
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

describe("batch signatures", () => {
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
    await expect(signBatch("{}", empty)).rejects.toThrow(/32 bytes/);
    await expect(verifySignature(await signBatch("{}", KEY), "{}", [empty])).rejects.toThrow(/32 bytes/);
  });

  it("checks the keys of a remote and of a forward target at startup, as seal keys are", () => {
    const remote = (...publishKeys: RemoteKey[]) =>
      createApp({ catalog: shop }).remote("acme", { baseUrl: "https://menu.acme.test", part: "acme-menu", publishKeys });
    const target = (key: RemoteKey) => createApp({ catalog: shop, forwardPublishes: [{ url: "https://shop.test/publish", key }] });
    for (const app of [remote, target]) {
      expect(() => app({ kid: "k1", secret: "é".repeat(16) })).not.toThrow();
      expect(() => app({ kid: "k1", secret: "" })).toThrow(/^publish key( 1)?: its secret must be at least 32 bytes/);
      expect(() => app({ kid: "k1", secret: "é".repeat(15) })).toThrow(/32 bytes/);
      expect(() => app({ kid: "k1,v1", secret: SECRET })).toThrow(/1 to 32/);
    }
    expect(() => remote(KEY, KEY)).toThrow('publish key 2: its kid "k1" is used twice');
    // Swapped, the kid is the secret: no error repeats it.
    expect(() => remote(KEY, { kid: "0123456789abcdef0123456789abcdef", secret: "k2" })).toThrow(/^publish key 2: (?!.*0123)/);
    expect(() => remote()).not.toThrow();
  });
});
