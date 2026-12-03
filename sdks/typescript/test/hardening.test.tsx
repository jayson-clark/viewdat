/** @jsxImportSource @viewdat/server */
import { createServer, request as httpRequest, get as httpGet, type Server } from "node:http";
import { connect } from "node:net";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { ViewdatError, components, createApp, defer, ops, section, type Logger, type StreamOptions } from "@viewdat/server";
import { MemoryBackend } from "../src/memory-backend.js";
import { testClient } from "@viewdat/server/testing";
import { toNodeListener } from "@viewdat/server/node";
import { shop } from "./shop.js";

const { Stack, Text } = components(shop);

function logs() {
  const lines: string[] = [];
  const errors: unknown[] = [];
  const logger: Logger = {
    warn: (m) => lines.push(`warn: ${m}`),
    error: (m, e) => {
      lines.push(`error: ${m}`);
      errors.push(e);
    },
  };
  return { lines, errors, logger };
}

const until = async (cond: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out waiting for a condition");
    await new Promise((r) => setTimeout(r, 2));
  }
};
const settle = async (turns = 8) => {
  for (let i = 0; i < turns; i++) await new Promise((r) => setImmediate(r));
};

const sse = (path: string, user = "u1", headers: Record<string, string> = {}) => ({
  headers: { Accept: "text/event-stream", Authorization: user, ...headers },
  url: `http://x/_viewdat/stream${path}`,
});

function streamApp(stream: StreamOptions = {}, extra: Partial<Parameters<typeof createApp>[0]> = {}) {
  const { lines, errors, logger } = logs();
  const app = createApp({
    catalog: shop,
    mode: "production",
    logger,
    auth: (req) => {
      const id = req.headers.get("authorization");
      return id ? { id } : null;
    },
    stream,
    ...extra,
  });
  app.channel("*", () => true);
  return { app, lines, errors };
}

async function open(app: ReturnType<typeof streamApp>["app"], path: string, user = "u1") {
  const ac = new AbortController();
  const { url, headers } = sse(path, user);
  const res = await app.fetch(new Request(url, { headers, signal: ac.signal }));
  return { res, ac };
}

// ── 5xx messages ─────────────────────────────────────────────────────────────────

describe("5xx messages", () => {
  function make(mode: "development" | "production") {
    const { lines, errors, logger } = logs();
    const app = createApp({ catalog: shop, mode, logger });
    app.section("boom", {
      render: () => {
        throw new Error("password=hunter2 at db.internal:5432");
      },
    });
    app.view("/s", () => ({ root: section("boom") }));
    app.event("cart.crash", () => {
      throw new Error("secret detail");
    });
    app.event("cart.unavailable", () => {
      throw new ViewdatError("cart.down", { status: 503, message: "db host db1 is down" });
    });
    app.event("cart.notFound", () => {
      throw new ViewdatError("cart.not_found", { status: 404, message: "no such cart" });
    });
    return { app, lines, errors };
  }
  const post = (event: string) =>
    new Request("http://x/cart?q=1", {
      method: "POST",
      headers: { "Viewdat-Protocol": "1.0", "Content-Type": "application/json" },
      body: JSON.stringify({ event }),
    });

  it("production sends only the code for any 5xx, and logs the text with method, path, and event", async () => {
    const { app, lines, errors } = make("production");
    const s = await app.fetch(new Request("http://x/s"));
    expect(s.status).toBe(500);
    expect(await s.json()).toEqual({ error: { code: "render_failed" } });
    expect(lines.some((l) => l.includes("GET /s: 500 render_failed"))).toBe(true);
    expect(lines.some((l) => l.includes(`section "boom" threw: password=hunter2`))).toBe(true);

    const e = await app.fetch(post("cart.crash"));
    expect(await e.json()).toEqual({ error: { code: "internal" } });
    expect(lines.some((l) => l.startsWith(`error: POST /cart?q=1 event "cart.crash": 500 internal: secret detail`))).toBe(true);
    expect(errors.some((x) => (x as Error)?.message === "secret detail")).toBe(true);

    const u = await app.fetch(post("cart.unavailable"));
    expect(u.status).toBe(503);
    expect(await u.json()).toEqual({ error: { code: "cart.down" } });

    const n = await app.fetch(post("cart.notFound"));
    expect(await n.json()).toEqual({ error: { code: "cart.not_found", message: "no such cart" } });
  });

  it("development sends everything", async () => {
    const { app } = make("development");
    const s = await (await app.fetch(new Request("http://x/s"))).json();
    expect(s.error.message).toContain("hunter2");
    const u = await (await app.fetch(post("cart.unavailable"))).json();
    expect(u.error.message).toBe("db host db1 is down");
  });
});

// ── user identity ─────────────────────────────────────────────────────────────

describe("user identity", () => {
  const body = () => ({
    root: (
      <Stack id="r">
        <Text text="x" />
      </Stack>
    ),
  });
  const tag = async (app: ReturnType<typeof createApp<typeof shop, any>>, auth: string) =>
    (await app.fetch(new Request("http://x/u", { headers: { Authorization: auth } }))).headers.get("etag");

  it("uses id, then sub, then a string or integer user", async () => {
    for (const make of [
      (a: string) => ({ id: a, iat: Math.random() }),
      (a: string) => ({ sub: a, iat: Math.random() }),
      (a: string) => a,
      (a: string) => a.length,
    ]) {
      const app = createApp({ catalog: shop, mode: "production", logger: logs().logger, auth: (r) => make(r.headers.get("authorization")!) });
      app.view("/u", { version: () => "v", varies: ["user"], render: body });
      // Stable per user despite changing claims (iat), distinct across users.
      expect(await tag(app, "alice")).toBe(await tag(app, "alice"));
      if (typeof make("x") !== "number") expect(await tag(app, "alice")).not.toBe(await tag(app, "bob"));
    }
  });

  it("uses the identity option when given", async () => {
    const app = createApp({
      catalog: shop,
      mode: "production",
      logger: logs().logger,
      auth: (r) => ({ email: r.headers.get("authorization")! }),
      identity: (u) => u.email,
    });
    app.view("/u", { version: () => "v", varies: ["user"], render: body });
    expect(await tag(app, "a@x")).not.toBe(await tag(app, "b@x"));
  });

  it("fails with 500 internal and logs a configuration error naming `identity` when nothing identifies the user, in every mode", async () => {
    for (const mode of ["development", "production"] as const) {
      const { app, lines } = (() => {
        const l = logs();
        const app = createApp({ catalog: shop, mode, logger: l.logger, auth: () => ({ name: "no id" }) });
        app.view("/u", { version: () => "v", varies: ["user"], render: body });
        return { app, lines: l.lines };
      })();
      const res = await app.fetch(new Request("http://x/u"));
      expect(res.status).toBe(500);
      expect((await res.json()).error.code).toBe("internal");
      expect(lines.some((l) => l.includes("configuration error") && l.includes("identity"))).toBe(true);
    }
  });

  it("treats an empty-string id as no id: it falls through to sub, then to the configuration error", async () => {
    const mk = (user: unknown) => createApp({ catalog: shop, mode: "production", logger: logs().logger, auth: (() => user) as () => any });
    const a = mk({ id: "", sub: "s1" });
    a.view("/u", { version: () => "v", varies: ["user"], render: body });
    const b = mk({ id: "", sub: "s2" });
    b.view("/u", { version: () => "v", varies: ["user"], render: body });
    expect(await tag(a, "x")).not.toBe(await tag(b, "x"));
    for (const user of [{ id: "" }, "", { id: true, sub: {} }, { id: 1.5 }, { id: 2 ** 53 }]) {
      const app = mk(user);
      app.view("/u", { version: () => "v", varies: ["user"], render: body });
      const res = await app.fetch(new Request("http://x/u"));
      expect(res.status, JSON.stringify(user)).toBe(500);
    }
  });

  it("falls through a boolean or non-scalar id to sub, and accepts safe integer ids", async () => {
    const app = createApp({
      catalog: shop,
      mode: "production",
      logger: logs().logger,
      auth: (r) => ({ id: r.headers.get("authorization") === "n" ? 7 : true, sub: "s" }),
    });
    app.view("/u", { version: () => "v", varies: ["user"], render: body });
    expect(await tag(app, "n")).not.toBe(await tag(app, "o"));
  });

  it("makes an identity option returning an empty or non-string value a configuration error", async () => {
    for (const ret of ["", 5, undefined]) {
      const app = createApp({ catalog: shop, mode: "production", logger: logs().logger, auth: () => ({ name: "a" }), identity: () => ret as never });
      app.view("/u", { version: () => "v", varies: ["user"], render: body });
      expect((await app.fetch(new Request("http://x/u"))).status).toBe(500);
    }
  });

  it("treats no auth hook (or a null user) as anonymous: not counted against the per-user cap", async () => {
    const { app } = streamApp({ maxConnectionsPerUser: 1 }, { auth: undefined as never });
    const a = await testClient(app).stream({ channels: [] });
    const b = await testClient(app).stream({ channels: [] });
    expect([a.status, b.status]).toEqual([200, 200]);
    a.close();
    b.close();
  });
});

// ── stream limits, shutdown, connection age ─────────────────────────────────────────────────────

describe("stream limits", () => {
  it("caps connections per user identity with 429 too_many_connections (anonymous ones aren't counted)", async () => {
    const { app } = streamApp({ maxConnectionsPerUser: 2 });
    const a = [await open(app, "", "u1"), await open(app, "", "u1")];
    const third = await open(app, "", "u1");
    expect(third.res.status).toBe(429);
    expect((await third.res.json()).error.code).toBe("too_many_connections");
    expect((await open(app, "", "u2")).res.status).toBe(200);
    for (let i = 0; i < 3; i++)
      expect((await app.fetch(new Request("http://x/_viewdat/stream", { headers: { Accept: "text/event-stream" } }))).status).toBe(200);
    a[0]!.ac.abort();
    await until(() => app.streamMetrics().connections === 5);
    expect((await open(app, "", "u1")).res.status).toBe(200);
    expect(app.streamMetrics().refused).toBe(1);
    app.drainStreams();
  });

  it("checks shutting_down and the process cap before running auth, and the per-user cap after", async () => {
    let auths = 0;
    const { app } = streamApp({ maxConnections: 1, maxConnectionsPerUser: 1 }, { auth: (r) => (auths++, { id: r.headers.get("authorization") ?? "u" }) });
    await open(app, "", "u1");
    expect(auths).toBe(1);
    expect((await open(app, "", "u2")).res.status).toBe(503);
    expect(auths).toBe(1); // overloaded: refused without calling auth
    app.drainStreams();
    expect((await open(app, "", "u2")).res.status).toBe(503);
    expect(auths).toBe(1); // shutting_down: likewise
    const per = streamApp({ maxConnectionsPerUser: 1 }, { auth: (r) => (auths++, { id: r.headers.get("authorization") ?? "u" }) });
    await open(per.app, "", "u1");
    const before = auths;
    expect((await open(per.app, "", "u1")).res.status).toBe(429);
    expect(auths).toBe(before + 1); // the per-user check needs the identity, so it follows auth
    per.app.drainStreams();
  });

  it("caps connections per process with 503 overloaded and Retry-After: 5", async () => {
    const { app } = streamApp({ maxConnections: 1 });
    await open(app, "", "u1");
    const r = await open(app, "", "u2");
    expect(r.res.status).toBe(503);
    expect(r.res.headers.get("retry-after")).toBe("5");
    expect((await r.res.json()).error.code).toBe("overloaded");
    app.drainStreams();
  });

  it("answers new streams 503 shutting_down with Retry-After: 1 once drainStreams ran", async () => {
    const { app } = streamApp();
    const s = await open(app, "?channels=a");
    app.drainStreams();
    const r = await open(app, "");
    expect(r.res.status).toBe(503);
    expect(r.res.headers.get("retry-after")).toBe("1");
    expect((await r.res.json()).error.code).toBe("shutting_down");
    // The existing stream ended.
    const reader = s.res.body!.getReader();
    for (;;) if ((await reader.read()).done) break;
  });

  it("bounds concurrent authorize calls per request", async () => {
    let active = 0;
    let peak = 0;
    const app = createApp({ catalog: shop, mode: "production", logger: logs().logger });
    app.channel("*", async () => {
      active++;
      peak = Math.max(peak, active);
      await settle(2);
      active--;
      return true;
    });
    const s = await testClient(app).stream({ channels: Array.from({ length: 40 }, (_, i) => `c${i}`) });
    expect((await s.take(40)).every((m) => m.seq === 0)).toBe(true);
    expect(peak).toBe(16);
    s.close();
  });

  it("closes connections at maxConnectionAge (jittered down by up to 10%)", async () => {
    const { app } = streamApp({ maxConnectionAge: 40 });
    const s = await testClient(app).stream({ channels: ["a"] });
    await s.next();
    const t0 = Date.now();
    await expect(s.next(2000)).rejects.toThrow(/ended/);
    expect(Date.now() - t0).toBeLessThan(1000);
    expect(app.streamMetrics()).toMatchObject({ connections: 0, ageClosed: 1 });
  });
});

// ── delivery chain ──────────────────────────────────────────────────────────────────────

describe("the delivery chain", () => {
  it("survives a throwing onDelivered and a backend returning junk: later batches still arrive", async () => {
    class Junk extends MemoryBackend {
      bad = true;
      override expansion(key: string, compute: () => Promise<string>): Promise<string> {
        if (this.bad) {
          this.bad = false;
          return Promise.resolve(42 as unknown as string);
        }
        return super.expansion(key, compute);
      }
    }
    const { app, lines } = streamApp({
      backend: new Junk(),
      onDelivered: () => {
        throw new Error("metrics bug");
      },
    });
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => unhandled.push(e);
    process.on("unhandledRejection", onUnhandled);
    try {
      const s = await testClient(app).stream({ channels: ["a"] });
      await s.next();
      await app.publish("a", [ops.remove("x")]);
      await app.publish("a", [ops.remove("y")]);
      expect(await s.next()).toEqual({ channel: "a", seq: 1, ops: [] }); // the junk value: an empty batch, seq kept
      expect(await s.next()).toEqual({ channel: "a", seq: 2, ops: [{ op: "remove", id: "y" }] });
      await settle();
      expect(lines.some((l) => l.includes("onDelivered threw"))).toBe(true);
      expect(lines.some((l) => l.includes("expansion cache failed"))).toBe(true);
      expect(unhandled).toEqual([]);
      s.close();
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("MemoryBackend logs a listener's exception and keeps delivering to the others", async () => {
    const { lines, logger } = logs();
    const b = new MemoryBackend({ logger });
    const got: number[] = [];
    await b.listen("c", () => {
      throw new Error("listener bug");
    });
    await b.listen("c", (x) => got.push(x.seq));
    await b.publish("c", "[]");
    expect(got).toEqual([1]);
    expect(lines.some((l) => l.includes(`channel "c"`) && l.includes("threw"))).toBe(true);
  });
});

// ── retention ──────────────────────────────────────────────────────────────────────

describe("MemoryBackend retention", () => {
  it("frees expired batches of channels nobody listens to, keeping the last N only while someone listens", async () => {
    let now = 0;
    const b = new MemoryBackend({ replay: { batches: 1000, ms: 100 }, now: () => now, retention: { sweepInterval: 0 } });
    const un = await b.listen("busy", () => {});
    for (let i = 0; i < 5; i++) {
      await b.publish("busy", "[]");
      await b.publish("quiet", "[]");
    }
    now = 200;
    b.sweep();
    expect(b.stats()).toMatchObject({ channels: 1, idle: 1, retained: 5 }); // quiet: seq only; busy keeps its last 1,000
    expect(await b.seq("quiet")).toBe(5);
    expect(await b.replay("quiet", 2)).toBeNull();
    expect(await b.replay("quiet", 5)).toEqual([]);
    expect(await b.publish("quiet", "[]")).toBe(6);
    un();
    now = 400;
    b.sweep();
    expect(b.stats()).toMatchObject({ channels: 0, idle: 2, retained: 0, listeners: 0 });
  });

  it("forgets a never-published channel as soon as its last listener leaves", async () => {
    const b = new MemoryBackend();
    const uns = await Promise.all(Array.from({ length: 1000 }, (_, i) => b.listen(`user/${i}`, () => {})));
    expect(b.stats().channels).toBe(1000);
    uns.forEach((u) => u());
    expect(b.stats()).toMatchObject({ channels: 0, idle: 0 });
  });

  it("keeps seqs in an LRU; an evicted channel restarts at the current time in ms (a gap), a never-seen one at 0 until then", async () => {
    let now = 1_000;
    const b = new MemoryBackend({ replay: { ms: 0, batches: 0 }, now: () => now, retention: { sweepInterval: 0, maxIdleChannels: 2 } });
    for (const c of ["a", "b", "c"]) await b.publish(c, "[]");
    expect(await b.seq("fresh")).toBe(0); // nothing evicted yet: unknown means never seen
    b.sweep(); // a, b, c retire to the LRU; a is evicted
    expect(b.stats()).toMatchObject({ channels: 0, idle: 2 });
    now = 5_000;
    expect(await b.seq("b")).toBe(1);
    expect(await b.seq("a")).toBe(5_000);
    expect(await b.publish("a", "[]")).toBe(5_001);
    expect(await b.replay("a", 1)).toBeNull(); // the returning client sees a gap and recovers
  });

  it("sweeps on a timer, and the stream tier's channels are freed after unsubscribe and close", async () => {
    const backend = new MemoryBackend({ replay: { ms: 20 }, retention: { sweepInterval: 10 } });
    const { app } = streamApp({ backend });
    const streams = await Promise.all(
      Array.from({ length: 50 }, (_, i) => testClient(app).stream({ channels: [`cart/${i}`], user: { id: `u${i}` } as never })),
    );
    for (let i = 0; i < 50; i++) await app.publish(`cart/${i}`, [ops.remove("x")]);
    for (const s of streams) s.close();
    await until(() => backend.stats().channels === 0);
    expect(backend.stats()).toMatchObject({ channels: 0, idle: 50, retained: 0, listeners: 0 });
    backend.close();
  });
});

// ── types, routing, publish ─────────────────────────────────────────────

describe("types, routing and publish", () => {
  it("answers malformed percent-encoding in a path parameter 400, not 500", async () => {
    const app = createApp({ catalog: shop, mode: "production", logger: logs().logger });
    app.view("/p/:slug", (_ctx, { slug }) => ({ root: <Text text={slug} /> }));
    const res = await app.fetch(new Request("http://x/p/%E0%A4%A"));
    expect(res.status).toBe(400);
    expect((await res.json()).error.code).toBe("invalid_request");
  });

  it("405 is no-store with Allow; errors and compressed POSTs carry Vary: Accept-Encoding", async () => {
    const app = createApp({ catalog: shop, mode: "production", logger: logs().logger });
    app.event("big.one", () => [ops.setState({ blob: "x".repeat(5000) })]);
    const r = await app.fetch(new Request("http://x/", { method: "PUT" }));
    expect(r.status).toBe(405);
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(r.headers.get("allow")).toBe("GET, HEAD, POST");
    expect(r.headers.get("vary")).toBe("Accept-Encoding");
    const big = await app.fetch(
      new Request("http://x/", {
        method: "POST",
        headers: { "Viewdat-Protocol": "1.0", "Content-Type": "application/json", "Accept-Encoding": "gzip" },
        body: `{"event":"big.one"}`,
      }),
    );
    expect(big.headers.get("content-encoding")).toBe("gzip");
    expect(big.headers.get("vary")).toBe("Accept-Encoding");
  });

  it("ctx.section() throws, never resolves null, when the section's output fails without a fallback", async () => {
    const app = createApp({ catalog: shop, mode: "production", logger: logs().logger });
    app.section("inner", {
      render: () => {
        throw new Error("x");
      },
    });
    app.section("outer", { render: () => section("inner") });
    let got: unknown = "unset";
    app.view("/", async (ctx) => {
      got = await ctx.section("outer").catch((e: ViewdatError) => e.code);
      return { root: <Text text="ok" /> };
    });
    await app.fetch(new Request("http://x/"));
    expect(got).toBe("render_failed");
  });

  it("global events validate their args with the schema, and answer at any path", async () => {
    const app = createApp({ catalog: shop, mode: "development", logger: logs().logger });
    app.event("recs.dismiss", { args: z.object({ sku: z.string() }), handler: (_ctx, { sku }) => [ops.remove(`rec-${sku.toLowerCase()}`)] });
    app.event("recs.old", () => []);
    expect(await testClient(app).event("/", "recs.dismiss", { args: { sku: "A" } })).toEqual([{ op: "remove", id: "rec-a" }]);
    expect(await testClient(app).event("/anywhere", "recs.old")).toEqual([]);
    await expect(testClient(app).event("/", "recs.dismiss", { args: { sku: 1 as never } })).rejects.toMatchObject({ code: "invalid_args" });
  });

  it("TestView narrows on status: a 304 has no document", async () => {
    const app = createApp({ catalog: shop, mode: "development", logger: logs().logger });
    app.view("/", { version: () => "v1", render: () => ({ root: <Text id="t" text="hi" /> }) });
    const first = await testClient(app).view("/");
    if (first.status !== 200) throw new Error("expected 200");
    expect(first.document.root!.type).toBe("Text");
    const again = await testClient(app).view("/", { headers: { "If-None-Match": first.etag } });
    expect(again.status).toBe(304);
    expect(again.document).toBeUndefined();
    expect(again.find("t")).toBeUndefined();
  });

  it("publish checks op shapes in development, before any subscriber renders them", async () => {
    const app = createApp({ catalog: shop, mode: "development", logger: logs().logger });
    await expect(app.publish("c", [{ op: "replace", id: "x" } as never])).rejects.toThrow(/ops\[0\]: replace needs a node/);
    await expect(app.publish("c", [{ op: "nope" } as never])).rejects.toThrow(/unknown op "nope"/);
    await expect(app.publish("c", [{ op: "update" } as never])).rejects.toThrow(/needs a string "id"/);
    expect(await app.publish("c", [ops.remove("x")])).toBe(1);
  });

  it("defer() throws when the placeholder already has a different id", () => {
    expect(() => defer("a", <Text id="b" text="." />, () => <Text text="x" />)).toThrow(/placeholder has another id/);
    expect(() => defer("a", <Text id="a" text="." />, () => <Text text="x" />)).not.toThrow();
  });

  it("app.test.stream goes through fetch (auth, limits) and wakes concurrent next() calls", async () => {
    const { app } = streamApp({ maxConnections: 1 });
    const s = await testClient(app).stream({ channels: ["a"] });
    await s.next();
    await expect(testClient(app).stream({ channels: [] })).rejects.toMatchObject({ code: "overloaded", status: 503 });
    const both = Promise.all([s.next(), s.next()]);
    await app.publish("a", [ops.remove("1")]);
    await app.publish("a", [ops.remove("2")]);
    expect((await both).map((m) => m.seq)).toEqual([1, 2]);
    s.close();
  });
});

// ── node-http over real sockets ─────────────────────────────────────

let server: Server | undefined;
afterEach(
  () =>
    new Promise<void>((done) => {
      if (!server) return done();
      server.closeAllConnections();
      server.close(() => ((server = undefined), done()));
    }),
);

async function listen(handler: Parameters<typeof toNodeListener>[0], opts?: Parameters<typeof toNodeListener>[1]) {
  const listener = toNodeListener(handler, opts);
  server = createServer((req, res) => void listener(req, res));
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
  return (server!.address() as AddressInfo).port;
}

/** Sends a raw HTTP/1.1 request and returns the raw response. */
function raw(port: number, text: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const sock = connect(port, "127.0.0.1", () => sock.write(text));
    let out = "";
    sock.on("data", (d) => (out += d.toString()));
    sock.on("end", () => resolve(out));
    sock.on("error", reject);
  });
}

describe("toNodeListener request URL", () => {
  const echo = async (r: Request) => new Response(JSON.stringify({ url: r.url }), { headers: { "Content-Type": "application/json" } });

  it("parses the request target alone: a Host with a path can't reroute it", async () => {
    const port = await listen(echo);
    const res = await raw(port, "GET /admin HTTP/1.1\r\nHost: evil.example/public?\r\nConnection: close\r\n\r\n");
    expect(res).toMatch(/^HTTP\/1\.1 400/);
    expect(res).toContain(`"code":"invalid_request"`);
  });

  it("400s a malformed target, keeps a valid Host, and takes absolute-form targets' path only", async () => {
    const port = await listen(echo);
    expect(await raw(port, "GET * HTTP/1.1\r\nHost: a.test\r\nConnection: close\r\n\r\n")).toMatch(/^HTTP\/1\.1 400/);
    const ok = await raw(port, "GET /x?y=1 HTTP/1.1\r\nHost: a.test:8080\r\nConnection: close\r\n\r\n");
    expect(ok).toContain(`"url":"http://a.test:8080/x?y=1"`);
    const abs = await raw(port, "GET http://other.test/p?q HTTP/1.1\r\nHost: a.test\r\nConnection: close\r\n\r\n");
    expect(abs).toContain(`"url":"http://a.test/p?q"`);
    const slashes = await raw(port, "GET //evil.test/x HTTP/1.1\r\nHost: a.test\r\nConnection: close\r\n\r\n");
    expect(slashes).toContain(`"url":"http://a.test//evil.test/x"`);
  });

  it("accepts underscore and IDN hosts, and 400s out-of-range ports, userinfo, and unparseable hosts", async () => {
    const port = await listen(echo);
    const get = (host: string) => raw(port, `GET /x HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`);
    expect(await get("my_service:3000")).toContain(`"url":"http://my_service:3000/x"`);
    expect(await get("xn--bcher-kva.example")).toContain(`"url":"http://xn--bcher-kva.example/x"`);
    expect(await get("[::1]:8080")).toContain(`"url":"http://[::1]:8080/x"`);
    for (const bad of ["a.b.c.d:99999", "a.test:70000", "u:p@a.test", "evil.example/public?", "a.test#x", "a b"]) {
      const res = await get(bad);
      expect(res, bad).toMatch(/^HTTP\/1\.1 400/);
      expect(res).toContain(`"code":"invalid_request"`);
    }
  });

  it("uses a configured publicUrl, ignoring Host; trustProxy takes X-Forwarded-Proto/Host", async () => {
    let port = await listen(echo, { publicUrl: "https://shop.example" });
    expect(await raw(port, "GET /x HTTP/1.1\r\nHost: evil.example\r\nConnection: close\r\n\r\n")).toContain(`"url":"https://shop.example/x"`);
    await new Promise<void>((r) => server!.close(() => r()));
    port = await listen(echo, { trustProxy: true });
    expect(
      await raw(port, "GET /x HTTP/1.1\r\nHost: internal:3000\r\nX-Forwarded-Proto: https\r\nX-Forwarded-Host: shop.example\r\nConnection: close\r\n\r\n"),
    ).toContain(`"url":"https://shop.example/x"`);
    expect(() => toNodeListener(echo, { publicUrl: "https://a.test/path" })).toThrow(/publicUrl/);
  });

  it("logs handler failures to the app's logger", async () => {
    const { lines, logger } = logs();
    const port = await listen({
      fetch: async () => {
        throw new Error("adapter boom");
      },
      logger,
    });
    const res = await fetch(`http://127.0.0.1:${port}/x`);
    expect(res.status).toBe(500);
    expect(lines.some((l) => l.includes("GET /x failed"))).toBe(true);
  });
});

describe("slow clients over a real socket", () => {
  it("drops the backlog and destroys the socket at once", async () => {
    const { app } = streamApp({ maxBufferedBytes: 64 * 1024 });
    const port = await listen(app);
    const req = httpGet({ port, host: "127.0.0.1", path: "/_viewdat/stream?channels=c", headers: { Accept: "text/event-stream", Authorization: "u1" } });
    const res = await new Promise<import("node:http").IncomingMessage>((r) => req.on("response", r));
    res.pause(); // the client stops reading
    const clientClosed = new Promise<void>((r) => req.socket!.once("close", () => r()));
    const big = "x".repeat(64 * 1024);
    for (let i = 0; i < 400 && app.streamMetrics().connections > 0; i++) {
      await app.publish("c", [ops.update("x", { props: { big } })]);
      await settle(1);
    }
    await until(() => app.streamMetrics().connections === 0);
    expect(app.streamMetrics().slowClosed).toBe(1);
    // The server freed the socket: no connection left, and the paused client's socket closed.
    let open = -1;
    await until(() => {
      server!.getConnections((_e, c) => (open = c));
      return open === 0;
    });
    // Once the client reads again, it finds the connection closed (truncated), not a continuing stream.
    res.resume();
    await clientClosed;
  });

  it("keeps a reading client connected", async () => {
    const { app } = streamApp({ maxBufferedBytes: 64 * 1024 });
    const port = await listen(app);
    const req = httpRequest({ port, host: "127.0.0.1", path: "/_viewdat/stream?channels=c", headers: { Accept: "text/event-stream", Authorization: "u1" } });
    req.end();
    const res = await new Promise<import("node:http").IncomingMessage>((r) => req.on("response", r));
    let bytes = 0;
    res.on("data", (d: Buffer) => (bytes += d.length));
    const big = "x".repeat(16 * 1024);
    // 3 MiB in total, far past maxBufferedBytes, at the pace the client reads.
    for (let i = 1; i <= 200; i++) {
      await app.publish("c", [ops.update("x", { props: { big } })]);
      await until(() => bytes > i * 16 * 1024);
    }
    expect(app.streamMetrics()).toMatchObject({ connections: 1, slowClosed: 0 });
    req.destroy();
    await until(() => app.streamMetrics().connections === 0);
  });
});

describe("portability", () => {
  it("the built SDK runs through app.fetch alone (the Bun/Deno smoke script, here under Node)", async () => {
    const { execFileSync } = await import("node:child_process");
    const out = execFileSync(process.execPath, [new URL("./runtimes/smoke.mjs", import.meta.url).pathname], { encoding: "utf8" });
    expect(out).toMatch(/^smoke ok/);
  });
});
