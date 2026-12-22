/** @jsxImportSource @viewdat/server */
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { type Source, type ViewdatError, components, createApp, defer, event, ops, section, sequence, server } from "@viewdat/server";
import { Sealer, Unsealable, routedPath } from "../src/seal.js";
import { parseClient } from "../src/client.js";
import { testClient } from "@viewdat/server/testing";
import { quiet } from "./helpers.js";
import { shop } from "./shop.js";

const { Button, Stack } = components(shop);
const SECRET = "viewdat-test-secret-0123456789abcdef0123456789";
const KEYS = [{ kid: "k1", secret: SECRET }];
const SEALED_REMOVE = "k1.eyJlIjoiY2FydC5yZW1vdmUiLCJhIjp7InNrdSI6IkEiLCJxdHkiOjJ9LCJwIjoiL2NhcnQifQ.EPUN2Mt9rCDDXLSfmDor3Gaw2Oe2lFrG-lh97WGXA-c";

describe("the worked example (protocol §7.3.1)", () => {
  it("seals cart.remove on /cart", () => {
    expect(new Sealer(KEYS).seal("cart.remove", { sku: "A", qty: 2 }, "/cart")).toBe(SEALED_REMOVE);
  });

  it("an absent args is sealed as {}", () => {
    const s = new Sealer(KEYS);
    expect(s.open(s.seal("x.y", undefined, "/"), "x.y", "/")).toEqual({});
  });

  it("opens only for its own event and path", () => {
    const s = new Sealer(KEYS);
    expect(s.open(SEALED_REMOVE, "cart.remove", "/cart")).toEqual({ sku: "A", qty: 2 });
    expect(s.open(SEALED_REMOVE, "cart.clear", "/cart")).toBeUndefined();
    expect(s.open(SEALED_REMOVE, "cart.remove", "/other")).toBeUndefined();
  });

  it("seals any JSON, and its payload is readable but tamper-proof", () => {
    const s = new Sealer(KEYS);
    const args = { n: 1.5, é: [null, true, { $state: "x" }], s: 'a\u0001"\\ \u{1F600}' };
    const sealed = s.seal("e.v", args, "/");
    expect(s.open(sealed, "e.v", "/")).toEqual(args);
    expect(JSON.parse(Buffer.from(sealed.split(".")[1]!, "base64url").toString())).toEqual({ e: "e.v", a: args, p: "/" });
    const [kid, , mac] = sealed.split(".");
    const forged = Buffer.from(JSON.stringify({ e: "e.v", a: {}, p: "/" })).toString("base64url");
    expect(s.open(`${kid}.${forged}.${mac}`, "e.v", "/")).toBeUndefined();
  });
});

describe("args that aren't JSON", () => {
  it("can't be sealed: NaN, Infinity and an array's undefined are never written as null", () => {
    const s = new Sealer(KEYS);
    for (const args of [{ n: Number.NaN }, { a: [1, { b: Number.POSITIVE_INFINITY }] }, { a: [undefined] }]) {
      expect(() => s.seal("a.b", args, "/")).toThrow(Unsealable);
    }
    expect(s.open(s.seal("a.b", { x: undefined, y: 1 }, "/"), "a.b", "/")).toEqual({ y: 1 });
  });

  it("fail the render with 500 internal (like Python), for a client that is sent sealed", async () => {
    const bad = server("x.y", { args: { n: Number.NaN }, seal: true });
    const app = makeApp().view("/cart", () => ({
      root: (
        <Stack id="root">
          <Button id="a" label="a" onPress={bad} />
        </Stack>
      ),
    }));
    expect((await get(app, "/cart")).status).toBe(500);
  });
});

describe("keys", () => {
  it("count the secret in bytes (UTF-8)", () => {
    expect(() => new Sealer([{ kid: "k1", secret: "é".repeat(16) }])).not.toThrow();
    expect(() => new Sealer([{ kid: "k1", secret: "é".repeat(15) }])).toThrow(/32 bytes/);
  });

  it("are validated at startup", () => {
    expect(() => new Sealer([])).toThrow(/non-empty/);
    expect(() => new Sealer([{ kid: "", secret: SECRET }])).toThrow(/1 to 32/);
    expect(() => new Sealer([{ kid: "a.b", secret: SECRET }])).toThrow(/1 to 32/);
    expect(() => new Sealer([{ kid: "x".repeat(33), secret: SECRET }])).toThrow(/1 to 32/);
    expect(() => new Sealer([{ kid: "k1", secret: "short" }])).toThrow(/32 bytes/);
    expect(() => new Sealer([KEYS[0]!, KEYS[0]!])).toThrow(/twice/);
    expect(() => createApp({ catalog: shop, sealKeys: [{ kid: "k1", secret: "short" }] })).toThrow(/32 bytes/);
  });

  it("the first seals and every key opens", () => {
    const old = new Sealer([{ kid: "k1", secret: SECRET }]);
    const rotated = new Sealer([
      { kid: "k2", secret: "another-secret-0123456789abcdef012345" },
      { kid: "k1", secret: SECRET },
    ]);
    expect(rotated.seal("a.b", {}, "/").startsWith("k2.")).toBe(true);
    expect(rotated.open(old.seal("a.b", {}, "/"), "a.b", "/")).toEqual({});
    expect(old.open(rotated.seal("a.b", {}, "/"), "a.b", "/")).toBeUndefined();
  });

  it("a sealed handler without keys is a startup error", () => {
    const app = createApp({ catalog: shop });
    expect(() => app.view("/cart", { render: () => ({ root: <Stack /> }), events: { "cart.remove": { sealed: true, handler: () => [] } } })).toThrow(
      /sealKeys/,
    );
    expect(() => app.event("recs.go", { sealed: true, handler: () => [] })).toThrow(/sealKeys/);
  });
});

describe("the routed path", () => {
  it("is decoded once, without the query", () => {
    expect(routedPath("/caf%C3%A9?x=1")).toBe("/café");
    expect(routedPath("/café")).toBe("/café");
    expect(routedPath("/a%2520b")).toBe("/a%20b");
    expect(routedPath("/")).toBe("/");
  });
  it("is null for bad escapes, bad UTF-8, or no leading slash", () => {
    for (const p of ["/50%", "/%C3", "/%FF", "a/b", ""]) expect(routedPath(p), p).toBeNull();
  });
});

describe("protocol versions", () => {
  it("count a missing header as 1.0 and refuse another major", () => {
    const parse = (h?: string) => {
      try {
        return parseClient(new Headers(h ? { "Viewdat-Protocol": h } : {}), shop, { componentSince: () => 1, actionSince: () => 1 } as never);
      } catch (e) {
        return e as ViewdatError;
      }
    };
    expect(parse()).toMatchObject({ protocol: "1.0" });
    expect(parse("1.3")).toMatchObject({ protocol: "1.3" });
    expect(parse("2.0")).toMatchObject({ code: "protocol_unsupported", status: 426 });
    expect(parse("one")).toMatchObject({ code: "invalid_request" });
  });
});

// ── Encoding ────────────────────────────────────────────────────────────────

function makeApp(extra: Partial<Parameters<typeof createApp>[0]> = {}) {
  const app = createApp({ catalog: shop, mode: "production", logger: quiet, sealKeys: KEYS, ...extra });
  return app;
}

type Fetcher = { fetch: (request: Request) => Promise<Response> };
const get = (app: Fetcher, path: string, protocol: string | null = "1.0") =>
  app.fetch(new Request(`http://x${path}`, { headers: { Accept: "application/vnd.viewdat+json", ...(protocol ? { "Viewdat-Protocol": protocol } : {}) } }));
const post = (app: Fetcher, path: string, body: unknown, protocol: string | null = "1.0") =>
  app.fetch(
    new Request(`http://x${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(protocol ? { "Viewdat-Protocol": protocol } : {}) },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
  );

describe("sealing documents", () => {
  const view = (action = server("cart.remove", { args: { sku: "A", qty: 2 }, seal: true })) => ({
    root: (
      <Stack id="root">
        <Button id="b" label="remove" onPress={action} />
      </Stack>
    ),
  });

  it("seals a node's action in place of args", async () => {
    const app = makeApp().view("/cart", () => view());
    const res = await get(app, "/cart");
    expect(res.headers.get("viewdat-protocol")).toBe("1.0");
    const doc = await res.json();
    expect(doc.viewdat).toBe("1.0");
    expect(doc.root.children[0].on.press).toEqual({ do: "server", event: "cart.remove", sealed: SEALED_REMOVE });
  });

  it("seals for every client, with or without the protocol header", async () => {
    const app = makeApp().view("/cart", () => view());
    for (const p of ["1.0", null]) {
      const doc = await (await get(app, "/cart", p)).json();
      expect(doc.viewdat).toBe("1.0");
      expect(doc.root.children[0].on.press).toEqual({ do: "server", event: "cart.remove", sealed: SEALED_REMOVE });
    }
  });

  it("seal without sealKeys is a 500, never an unsealed action", async () => {
    const app = createApp({ catalog: shop, mode: "development", logger: quiet }).view("/cart", () => view());
    const res = await get(app, "/cart");
    expect(res.status).toBe(500);
    expect((await res.json()).error.message).toMatch(/sealKeys/);
  });

  it("seals steps of a sequence, onError, and the actions in the ops of an event response (with that request's path)", async () => {
    const step = server("cart.remove", { args: { sku: "A", qty: 2 }, seal: true });
    const app = makeApp().view("/cart", {
      render: () => ({
        root: (
          <Stack id="root">
            <Button id="a" label="a" onPress={sequence(step, server("x.y", { seal: true, onError: step }))} />
            <Button id="b" label="b" onPress={server("x.z", { onError: step })} />
          </Stack>
        ),
      }),
      events: { "cart.show": () => [ops.update("a", { on: { press: step } }), { do: "toast.show", text: "x" }] },
    });
    const doc = await (await get(app, "/cart")).json();
    const seq = doc.root.children[0].on.press;
    expect(seq.actions[0].sealed).toBe(SEALED_REMOVE);
    expect(seq.actions[1].sealed).toMatch(/^k1\./);
    expect(seq.actions[1].args).toBeUndefined();
    expect(seq.actions[1].onError.sealed).toBe(SEALED_REMOVE);
    expect(doc.root.children[1].on.press.onError.sealed).toBe(SEALED_REMOVE);
    const r = await (await post(app, "/cart?ref=1", { event: "cart.show" })).json();
    expect(r.ops[0].on.press.sealed).toBe(SEALED_REMOVE);
    // The path the router saw is sealed as it was spelled (a trailing slash is another path).
    const r2 = await (await post(app, "/cart/", { event: "cart.show" })).json();
    expect(r2.ops[0].on.press.sealed).toBe(new Sealer(KEYS).seal("cart.remove", { sku: "A", qty: 2 }, "/cart/"));
  });

  it("seals the actions an apply action's ops hold", async () => {
    const step = server("cart.remove", { args: { sku: "A", qty: 2 }, seal: true });
    const app = makeApp().view("/cart", () => ({
      root: (
        <Stack id="root">
          <Button id="a" label="a" onPress={{ do: "apply", ops: [ops.update("a", { on: { press: step } })] }} />
        </Stack>
      ),
    }));
    const doc = await (await get(app, "/cart")).json();
    expect(doc.root.children[0].on.press.ops[0].on.press.sealed).toBe(SEALED_REMOVE);
  });

  it("a path that doesn't decode fails a sealing action only", async () => {
    const app = makeApp()
      .view("/plain", () => ({ root: <Stack id="root" /> }))
      .view("/bad", () => ({
        path: "/caf%E9",
        root: (
          <Stack id="root">
            <Button id="a" label="a" onPress={server("x.y", { seal: true })} />
          </Stack>
        ),
      }))
      .view("/ok", () => ({
        path: "/caf%C3%A9?x=1",
        root: (
          <Stack id="root">
            <Button id="a" label="a" onPress={server("x.y", { seal: true })} />
          </Stack>
        ),
      }));
    expect((await get(app, "/plain")).status).toBe(200);
    expect((await get(app, "/bad")).status).toBe(500);
    expect((await get(app, "/ok")).status).toBe(200);
  });

  it("a preview never seals: the action keeps its args", async () => {
    const app = makeApp({ authorizePreview: () => true }).section("btn", {
      render: () => <Button label="x" onPress={server("cart.remove", { args: { sku: { $state: "sku" } } as never, seal: true })} />,
    });
    const res = await post(app, "/_viewdat/sections/btn/preview", {});
    expect(res.status).toBe(200);
    expect((await res.json()).node.on.press).toEqual({ do: "server", event: "cart.remove", args: { sku: { $state: "sku" } } });
  });
});

describe("sealing in published batches", () => {
  const sealed = <Button id="b" label="b" onPress={server("x.y", { seal: true })} />;

  it("a section that seals fails as render_failed of that section: its fallback is used, else it is removed", async () => {
    const lines: string[] = [];
    const app = createApp({ catalog: shop, mode: "production", sealKeys: KEYS, logger: { warn: () => {}, error: (m) => lines.push(m) } });
    app.channel("*", () => true);
    app.section("seals", { render: () => sealed });
    app.section("plain", { render: () => <Text2 /> });
    const s = await testClient(app).stream({ channels: ["c"] });
    await s.next();
    await app.publish("c", [
      ops.insert("root", { section: "seals", id: "one", fallback: { type: "Text", props: { text: "fb" } } }),
      ops.insert("root", { section: "seals", id: "two" }),
      ops.insert("root", { section: "plain", id: "three" }),
    ]);
    const m = await s.next();
    expect(m.ops!.map((o) => (o as { nodes: { id: string }[] }).nodes[0]!.id)).toEqual(["one", "three"]);
    expect(JSON.stringify(m)).toContain('"fb"');
    expect(lines.some((l) => /section "seals".*seals an action/.test(l))).toBe(true);
    s.close();
  });

  it("a section whose output references another with a sealed fallback fails, though that fallback isn't shown", async () => {
    const app = createApp({ catalog: shop, mode: "production", sealKeys: KEYS, logger: quiet });
    app.channel("*", () => true);
    app.section("plain", { render: () => <Text2 /> });
    app.section("outer", { render: () => <Stack id="outer">{section("plain", {}, { fallback: sealed })}</Stack> });
    const s = await testClient(app).stream({ channels: ["c"] });
    await s.next();
    await app.publish("c", [ops.insert("root", { section: "outer", fallback: { type: "Text", props: { text: "fb" } } })]);
    expect((await s.next()).ops).toEqual([{ op: "insert", parent: "root", nodes: [{ type: "Text", props: { text: "fb" } }] }]);
    s.close();
  });

  it("a deferred part of a section that seals fails as render_failed of that part: its fallback is used, else it is removed", async () => {
    const lines: string[] = [];
    const app = createApp({ catalog: shop, mode: "production", sealKeys: KEYS, logger: { warn: () => {}, error: (m) => lines.push(m) } });
    app.channel("*", () => true);
    const text = (t: string) => ({ type: "Text", props: { text: t } });
    const part = (id: string, fallback?: Source) => defer(id, text("…"), () => sealed, fallback === undefined ? {} : { fallback });
    app.section("parts", { render: () => <Stack id="s">{[part("one", text("fb")), part("two"), <Text2 />]}</Stack> });
    app.section("twice", { render: () => <Stack id="s">{part("three", sealed)}</Stack> });
    const s = await testClient(app).stream({ channels: ["c"] });
    await s.next();
    await app.publish("c", [
      ops.insert("root", { section: "parts" }),
      // The part's fallback seals too: the section fails.
      ops.insert("root", { section: "twice", fallback: text("section") }),
    ]);
    const m = JSON.stringify((await s.next()).ops);
    expect(m).toContain('"id":"one","props":{"text":"fb"}');
    expect(m).toContain('"text":"section"');
    for (const gone of ["x.y", '"two"', '"three"']) expect(m).not.toContain(gone);
    for (const id of ["one", "two"]) expect(lines.some((l) => new RegExp(`defer "${id}".*seals an action`).test(l))).toBe(true);
    s.close();
  });

  it("an action outside any section rejects the publish, and nothing is published", async () => {
    const app = createApp({ catalog: shop, mode: "production", sealKeys: KEYS, logger: quiet });
    app.channel("*", () => true);
    await expect(app.publish("c", [ops.insert("root", sealed)])).rejects.toThrow(/seal/);
    await expect(app.publish("c", [ops.update("root", { on: { press: server("x.y", { seal: true }) } })])).rejects.toThrow(/seal/);
    expect(await app.backend.seq("c")).toBe(0);
    // Nor does a section reference's fallback get to hold one.
    await expect(app.publish("c", [ops.insert("root", { section: "x", fallback: sealed })])).rejects.toThrow(/seal/);
    expect(await app.backend.seq("c")).toBe(0);
    // An unsealed action is fine.
    await expect(app.publish("c", [ops.insert("root", <Button id="b" label="b" onPress={server("x.y")} />)])).resolves.toBe(1);
  });
});

function Text2() {
  return components(shop).Text({ text: "p" });
}

// ── Verification ────────────────────────────────────────────────────────────

describe("sealed handlers", () => {
  const sealFor = (event: string, args: unknown, path: string) => new Sealer(KEYS).seal(event, args, path);
  const app = makeApp({ mode: "development" })
    .view("/cart", {
      render: () => ({ root: <Stack id="root" /> }),
      events: {
        "cart.remove": event({
          sealed: true,
          args: z.object({ sku: z.string(), qty: z.number().int() }),
          handler: (_ctx, { sku, qty }) => [{ do: "toast.show", text: `${sku}x${qty}` }],
        }),
        "cart.note": () => [],
      },
    })
    .event("cart.any", { sealed: true, handler: () => [] });

  const ev = (body: unknown, protocol: string | null = "1.0", path = "/cart") => post(app, path, body, protocol);
  const code = async (r: Response) => (await r.json()).error?.code;

  it("runs with the sealed args, ignoring the request's own", async () => {
    const r = await ev({ event: "cart.remove", args: { sku: "Z", qty: 9 }, sealed: SEALED_REMOVE });
    expect(r.status).toBe(200);
    expect((await r.json()).ops[0].action.text).toBe("Ax2");
    expect((await ev({ event: "cart.remove", sealed: SEALED_REMOVE }, "1.0", "/cart?ref=1")).status).toBe(200);
  });

  it("checks the seal (400 invalid_seal), then the args (400 invalid_args)", async () => {
    const good = sealFor("cart.remove", { sku: "A", qty: "x" }, "/cart");
    const r1 = await ev({ event: "cart.remove", args: { sku: "A", qty: "x" } });
    expect([r1.status, await code(r1)]).toEqual([400, "invalid_seal"]);
    const r2 = await ev({ event: "cart.remove", sealed: good });
    expect([r2.status, await code(r2)]).toEqual([400, "invalid_args"]);
  });

  it("every way of not matching looks the same", async () => {
    const base = { event: "cart.remove" };
    const [kid, payload, mac] = SEALED_REMOVE.split(".") as [string, string, string];
    const flip = (s: string) => s.slice(0, -1) + (s.endsWith("A") ? "B" : "A");
    const forged = Buffer.from(JSON.stringify({ e: "cart.remove", a: { sku: "B", qty: 1 }, p: "/cart" })).toString("base64url");
    const bad: unknown[] = [
      { ...base },
      { ...base, args: { sku: "A", qty: 2 } },
      { ...base, sealed: "" },
      { ...base, sealed: "garbage" },
      { ...base, sealed: `${kid}.${payload}` },
      { ...base, sealed: SEALED_REMOVE.slice(0, -1) },
      { ...base, sealed: `${SEALED_REMOVE}A` },
      { ...base, sealed: `${kid}.${payload}.${flip(mac)}` },
      { ...base, sealed: `${kid}.${flip(payload)}.${mac}` },
      { ...base, sealed: `${kid}.${forged}.${mac}` },
      { ...base, sealed: SEALED_REMOVE.replace("k1.", "k9.") },
      { event: "cart.any", sealed: SEALED_REMOVE },
    ];
    for (const b of bad) expect(await code(await ev(b)), JSON.stringify(b)).toBe("invalid_seal");
    expect(await code(await ev({ ...base, sealed: SEALED_REMOVE }, "1.0", "/other"))).toBe("unknown_event");
  });

  it("a seal made for another path doesn't verify", async () => {
    const other = createApp({ catalog: shop, sealKeys: KEYS, logger: quiet }).view("/other", {
      render: () => ({ root: <Stack /> }),
      events: { "cart.remove": { sealed: true, handler: () => [] } },
    });
    expect(await code(await post(other, "/other", { event: "cart.remove", sealed: SEALED_REMOVE }))).toBe("invalid_seal");
    expect((await post(other, "/other", { event: "cart.remove", sealed: sealFor("cart.remove", {}, "/other") })).status).toBe(200);
  });

  it("any JSON sealed by the server is opened as it was", async () => {
    const args = { n: 1.5, é: 1, $state: "x" };
    const hold = createApp({ catalog: shop, sealKeys: KEYS, logger: quiet }).event("cart.any", {
      sealed: true,
      handler: (_ctx, got) => [{ do: "toast.show", text: JSON.stringify(got) }],
    });
    const r = await post(hold, "/cart", { event: "cart.any", sealed: sealFor("cart.any", args, "/cart") });
    expect(JSON.parse((await r.json()).ops[0].action.text)).toEqual(args);
  });

  it("a sealed that isn't a string is invalid_request, and a sealed to a handler that isn't sealed is invalid_seal (the misconfiguration is never hidden)", async () => {
    expect(await code(await ev({ event: "cart.remove", sealed: 5 }))).toBe("invalid_request");
    const r = await ev({ event: "cart.note", sealed: SEALED_REMOVE });
    expect(r.status).toBe(400);
    expect(await code(r.clone())).toBe("invalid_seal");
    expect((await r.json()).error.message).toMatch(/not registered sealed/);
    expect((await ev({ event: "cart.note", args: {} })).status).toBe(200);
  });

  it("a mounted app verifies against the path under the mount, query removed and decoded", async () => {
    const mounted = makeApp({ basePath: "/api" }).view("/café", {
      render: () => ({ root: <Stack /> }),
      events: { "c.go": { sealed: true, handler: () => [] } },
    });
    const sealed = sealFor("c.go", {}, "/café");
    expect((await post(mounted, "/api/caf%C3%A9?x=1", { event: "c.go", sealed })).status).toBe(200);
    expect((await post(mounted, "/api/caf%C3%A9", { event: "c.go", sealed: sealFor("c.go", {}, "/api/café") })).status).toBe(400);
  });

  it("the test client passes sealed", async () => {
    await expect(testClient(app).event("/cart", "cart.remove", { sealed: SEALED_REMOVE })).resolves.toHaveLength(1);
    await expect(testClient(app).event("/cart", "cart.remove", { args: { sku: "A", qty: 2 } })).rejects.toMatchObject({ code: "invalid_seal" });
  });

  it("section events can be sealed", async () => {
    const a = makeApp();
    a.event("recs.dismiss", { sealed: true, handler: () => [] });
    expect(await code(await post(a, "/x", { event: "recs.dismiss", sealed: "k1.x.y" }))).toBe("invalid_seal");
    expect((await post(a, "/x", { event: "recs.dismiss", sealed: sealFor("recs.dismiss", {}, "/x") })).status).toBe(200);
  });
});
