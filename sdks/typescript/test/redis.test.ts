/** The Redis backend against a real Redis (`REDIS_URL`; those tests are skipped when it isn't set). Every test uses its own key prefix. */
import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes, createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { connect, createServer, type AddressInfo } from "node:net";
import { join } from "node:path";
import { createClient } from "redis";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "@viewdat/server";
import { jcs } from "../src/jcs.js";
import type { ChannelBackend } from "../src/channel-backend.js";
import { testClient } from "@viewdat/server/testing";
import { RedisBackend, type RedisCommands } from "@viewdat/server/redis";
import { AGE_SCRIPT, PUBLISH_SCRIPT, READ_SCRIPT } from "../src/redis-scripts.js";
import { quiet, settle, sleep, until } from "./helpers.js";
import { runStream } from "./streaming-fixtures.js";
import { shop } from "./shop.js";

const URL = process.env.REDIS_URL;

/** A node-redis client's shape without a server: `connect`, `scriptLoad`, `quit`, `evalSha`, and `subscribe` do what the test says. */
function stubClient(
  o: {
    connect?: () => Promise<unknown>;
    scriptLoad?: () => Promise<string>;
    quit?: () => Promise<unknown>;
    evalSha?: () => Promise<unknown>;
    subscribe?: () => Promise<unknown>;
  } = {},
) {
  const calls: string[] = [];
  const make = (name: string) => ({
    isOpen: false,
    async connect() {
      calls.push(`${name}.connect`);
      if (this.isOpen) throw new Error("Socket already opened");
      this.isOpen = true;
      await o.connect?.();
    },
    quit: async () => (calls.push(`${name}.quit`), o.quit?.()),
    destroy: () => void calls.push(`${name}.destroy`),
    on: () => {},
    scriptLoad: async () => o.scriptLoad?.() ?? "sha",
    evalSha: async () => (o.evalSha ? o.evalSha() : 7),
    subscribe: async () => o.subscribe?.(),
    unsubscribe: async (key: string) => void calls.push(`${name}.unsubscribe ${key}`),
    duplicate: () => make("sub"),
  });
  return { client: make("cmd") as unknown as RedisCommands, calls };
}
const never = () => new Promise<never>(() => {});

describe("RedisBackend without a working Redis", () => {
  it("starts again after a start that failed", async () => {
    let loading = true;
    const { client, calls } = stubClient({
      scriptLoad: async () => {
        if (loading) throw new Error("LOADING Redis is loading the dataset in memory");
        return "sha";
      },
    });
    const b = new RedisBackend({ client, logger: quiet });
    await expect(b.publish("c", "[]")).rejects.toThrow("LOADING");
    await expect(b.listen("c", () => {})).rejects.toThrow("LOADING");
    loading = false;
    expect(await b.publish("c", "[]")).toBe(7);
    await b.listen("c", () => {});
    expect(calls).toEqual(["cmd.connect", "sub.connect"]);
    await b.close();
    await expect(b.publish("c", "[]")).rejects.toThrow("closed");
  });

  it("fails calls after 5 s without a connection, and serves them once there is one", async () => {
    let up!: () => void;
    const { client } = stubClient({ connect: () => new Promise<void>((r) => (up = r)) });
    const b = new RedisBackend({ client, logger: quiet });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const failed = expect(b.publish("c", "[]")).rejects.toThrow("no connection to Redis after 5 s");
      await vi.advanceTimersByTimeAsync(5000);
      await failed;
    } finally {
      vi.useRealTimers();
    }
    const later = b.publish("c", "[]");
    up(); // the command connection, then the subscriber's
    await settle(1);
    up();
    expect(await later).toBe(7);
  });

  it("fails a publish and a listen that Redis doesn't answer within 5 s, and works once it does", async () => {
    let frozen = true;
    let confirm!: () => void;
    const { client, calls } = stubClient({
      evalSha: async () => (frozen ? never() : 7),
      subscribe: () => (frozen ? new Promise<void>((r) => (confirm = r)) : Promise.resolve()),
    });
    const b = new RedisBackend({ client, logger: quiet });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const failed = Promise.all([
        expect(b.publish("c", "[]")).rejects.toThrow("no answer from Redis after 5 s"),
        expect(b.listen("c", () => {})).rejects.toThrow("no answer from Redis after 5 s"),
        expect(b.listen("c", () => {})).rejects.toThrow("no answer from Redis after 5 s"), // waits for the same subscription
      ]);
      await vi.advanceTimersByTimeAsync(5000);
      await failed;
    } finally {
      vi.useRealTimers();
    }
    frozen = false;
    confirm(); // the old subscription, which nobody wants any more
    await settle(1);
    expect(calls.at(-1)).toBe("sub.unsubscribe viewdat:ch:c");
    expect(await b.publish("c", "[]")).toBe(7);
    await b.listen("c", () => {});
    await b.close();
  });

  it("closes while Redis never answers: at once before it started, and after a moment afterwards", async () => {
    const unstarted = stubClient({ connect: never });
    await new RedisBackend({ client: unstarted.client, logger: quiet }).close();
    expect(unstarted.calls).toEqual(["cmd.connect", "sub.destroy"]); // a client that was passed in stays the app's

    const gone = stubClient({ quit: never });
    const b = new RedisBackend({ client: gone.client, logger: quiet });
    await b.publish("c", "[]");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const closed = b.close();
      await vi.advanceTimersByTimeAsync(1000);
      await closed;
    } finally {
      vi.useRealTimers();
    }
    expect(gone.calls.slice(-2)).toEqual(["sub.quit", "sub.destroy"]);
  });

  it("closes its own clients while nothing listens at the URL", async () => {
    const b = new RedisBackend({ url: "redis://127.0.0.1:1", logger: quiet });
    await sleep(20);
    await b.close();
    const { cmd, sub } = b as unknown as Record<"cmd" | "sub", { isOpen: boolean }>;
    expect([cmd.isOpen, sub.isOpen]).toEqual([false, false]);
  });
});

describe.skipIf(!URL)("RedisBackend", () => {
  const admin = createClient({ url: URL });
  const prefixes: string[] = [];
  const backends: RedisBackend[] = [];
  const prefix = () => {
    const p = `viewdat-test-${randomBytes(6).toString("hex")}`;
    prefixes.push(p);
    return p;
  };
  const backend = (p: string, opts: Partial<ConstructorParameters<typeof RedisBackend>[0]> = {}) => {
    const b = new RedisBackend({ url: URL!, prefix: p, logger: quiet, ...opts });
    backends.push(b);
    return b;
  };

  beforeAll(async () => {
    admin.on("error", () => {});
    await admin.connect();
  });
  afterEach(async () => {
    await Promise.all(backends.splice(0).map((b) => b.close()));
  });
  afterAll(async () => {
    // Only this run's own keys.
    for (const p of prefixes) for await (const keys of admin.scanIterator({ MATCH: `${p}:*`, COUNT: 200 })) if (keys.length) await admin.del(keys);
    await admin.quit();
  });

  it("uses the spec's scripts, verbatim", () => {
    const md = readFileSync(join(import.meta.dirname, "../../../spec/streaming.md"), "utf8");
    const blocks = [...md.matchAll(/```lua\n([\s\S]*?)```/g)].map((m) => m[1]!.trimEnd());
    expect(blocks).toContain(PUBLISH_SCRIPT);
    expect(blocks).toContain(READ_SCRIPT);
    expect(blocks).toContain(AGE_SCRIPT);
  });

  it("knows how long ago a channel last published", async () => {
    const b = backend(prefix());
    expect(await b.age("order/1")).toBeNull();
    await b.publish("order/1", "[]");
    await sleep(30);
    const age = (await b.age("order/1"))!;
    expect(age).toBeGreaterThanOrEqual(25);
    expect(age).toBeLessThan(5000);
  });

  it("starts a new channel at the Redis time in ms, and the first publish is baseline + 1", async () => {
    const b = backend(prefix());
    const before = Date.now();
    const base = await b.seq("order/1");
    expect(Math.abs(base - before)).toBeLessThan(5000);
    expect(await b.seq("order/1")).toBe(base);
    expect(await b.publish("order/1", "[]")).toBe(base + 1);
    expect(await b.publish("order/1", "[1]")).toBe(base + 2);
    expect(await b.seq("order/1")).toBe(base + 2);
    // A publish to a channel nobody read starts the same way.
    const first = await b.publish("fresh", "[]");
    expect(Math.abs(first - before)).toBeLessThan(5000);
  });

  it("replays the missed batches, or says there are none to give", async () => {
    const p = prefix();
    const b = backend(p);
    const base = await b.seq("c");
    for (let i = 1; i <= 5; i++) await b.publish("c", JSON.stringify([i]));
    const all = await b.replay("c", base);
    expect(all?.map((x) => [x.seq - base, x.ops])).toEqual([1, 2, 3, 4, 5].map((i) => [i, `[${i}]`]));
    expect(all![0]).toMatchObject({ channel: "c" });
    expect((await b.replay("c", base + 3))?.map((x) => x.seq - base)).toEqual([4, 5]);
    expect(await b.replay("c", base + 5)).toEqual([]); // up to date
    expect(await b.replay("c", base + 99)).toBeNull(); // ahead: the backend lost its state
    expect(await b.replay("c", base, 4)).toBeNull(); // more than the cap behind
    expect((await b.replay("c", base + 1, 4))?.length).toBe(4);
    expect(await b.replay("c", -1)).toBeNull();
    // The log lost batches (here: deleted): the baseline is all there is.
    await admin.del(`${p}:log:c`);
    expect(await b.replay("c", base)).toBeNull();
    expect(await b.seq("c")).toBe(base + 5);
  });

  it("falls back to EVAL when Redis doesn't know a script", async () => {
    const b = backend(prefix());
    await b.seq("x");
    (b as unknown as { shas: Map<string, string> }).shas.forEach((_v, k, m) => m.set(k, "0".repeat(40)));
    const base = await b.seq("x");
    expect(await b.publish("x", "[]")).toBe(base + 1);
  });

  it("trims a channel nobody listens to to the window, and keeps its seq", async () => {
    const p = prefix();
    const b = backend(p, { replay: { ms: 1, batches: 1000 } });
    await b.publish("idle", "[]");
    await sleep(20);
    const seq = await b.publish("idle", "[]");
    expect(await admin.xLen(`${p}:log:idle`)).toBeLessThanOrEqual(2);
    expect(await admin.pTTL(`${p}:seq:idle`)).toBeGreaterThan(86_400_000);
    expect(await b.seq("idle")).toBe(seq);
  });

  it("delivers a publish on one instance to a listener on another, in seq order, and stops after unlisten", async () => {
    const p = prefix();
    const a = backend(p);
    const b = backend(p);
    const got: number[] = [];
    const base = await a.seq("order/1");
    const stop = await b.listen("order/1", (m) => got.push(m.seq - base));
    for (let i = 0; i < 20; i++) void a.publish("order/1", `[${i}]`);
    await until(() => got.length === 20);
    expect(got).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
    stop();
    await sleep(50);
    await a.publish("order/1", "[]");
    await sleep(50);
    expect(got.length).toBe(20);
  });

  it("keeps batches for 24 h while somebody listens", async () => {
    const p = prefix();
    const a = backend(p);
    const stop = await a.listen("c", () => {});
    await a.publish("c", "[]");
    expect(await admin.pTTL(`${p}:log:c`)).toBeGreaterThan(120_000);
    stop();
  });

  it("recovers a dropped subscriber connection: it resubscribes and reads what it missed", async () => {
    const p = prefix();
    const a = backend(p);
    const b = backend(p);
    const base = await a.seq("c");
    const got: number[] = [];
    await b.listen("c", (m) => got.push(m.seq - base));
    await a.publish("c", "[]");
    await until(() => got.length === 1);
    // Drop b's subscriber connection (only that one), and publish at once.
    const sub = (b as unknown as { sub: { clientId(): Promise<number> } }).sub;
    const id = await sub.clientId();
    await admin.clientKill({ filter: "ID", id });
    await a.publish("c", "[]");
    await a.publish("c", "[]");
    await b.seq("c"); // a new subscriber's baseline, which the others haven't reached
    await until(() => got.length === 3);
    await a.publish("c", "[]");
    await until(() => got.length === 4);
    await sleep(100);
    expect(got).toEqual([1, 2, 3, 4]);
  });

  it("a channel listened to again after Redis didn't confirm it gets its batches", async () => {
    const to = new globalThis.URL(URL!);
    let held: (() => void)[] | null = null;
    const proxy = createServer((a) => {
      const b = connect(Number(to.port || 6379), to.hostname);
      for (const [from, dest] of [
        [a, b],
        [b, a],
      ] as const) {
        from.on("data", (d) => (held ? held.push(() => dest.write(d)) : dest.write(d)));
        from.on("close", () => dest.destroy());
        from.on("error", () => {});
      }
    });
    await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
    const b = backend(prefix(), { url: `redis://127.0.0.1:${(proxy.address() as AddressInfo).port}` });
    await b.publish("c", "[]");
    held = [];
    await expect(b.listen("c", () => {})).rejects.toThrow("no answer from Redis after 5 s");
    const got: number[] = [];
    const listening = b.listen("c", (x) => got.push(x.seq));
    await settle(1);
    const release = held;
    held = null;
    for (const send of release) send();
    await listening;
    await b.seq("c");
    await sleep(50); // the old subscription is cleaned up
    const seq = await b.publish("c", "[]");
    await until(() => got.length > 0);
    expect(got).toEqual([seq]);
    await b.close();
    proxy.close();
  }, 10_000);

  it("a batch published during the outage is replayed for a channel whose baseline came from seq()", async () => {
    const p = prefix();
    const a = backend(p);
    const b = backend(p);
    const got: number[] = [];
    await b.listen("c", (m) => got.push(m.seq));
    const base = await b.seq("c");
    const sub = (b as unknown as { sub: { clientId(): Promise<number> } }).sub;
    await admin.clientKill({ filter: "ID", id: await sub.clientId() });
    const seq = await a.publish("c", "[]");
    await until(() => got.length === 1);
    await sleep(100);
    expect(got).toEqual([seq]);
    expect(seq).toBe(base + 1);
  });

  describe("the shared expansion cache", () => {
    it("renders each key once across instances (single-flight) and shares the bytes", async () => {
      const p = prefix();
      const a = backend(p);
      const b = backend(p);
      let renders = 0;
      const render = (v: string) => async () => {
        renders++;
        await sleep(120);
        return v;
      };
      const key = jcs(["c", 1, { catalog: "shop@1", locale: "en" }]);
      const [x, y, z] = await Promise.all([a.expansion(key, render("Mone")), b.expansion(key, render("Mtwo")), b.expansion(key, render("Mthree"))]);
      expect(renders).toBe(1);
      expect([y, z]).toEqual([x, x]);
      // A later request is a hit, from either instance, stored under the SHA-256 of the key for 30 s.
      expect(await a.expansion(key, render("Mlate"))).toBe(x);
      expect(renders).toBe(1);
      const h = createHash("sha256").update(key).digest("hex");
      expect(await admin.get(`${p}:exp:${h}`)).toBe(x);
      expect(await admin.pTTL(`${p}:exp:${h}`)).toBeLessThanOrEqual(30_000);
      expect(await admin.exists(`${p}:lock:${h}`)).toBe(0);
    });

    it("a failed render releases the lock, and the next caller renders", async () => {
      const p = prefix();
      const a = backend(p);
      const b = backend(p);
      const key = jcs(["c", 2, { catalog: "shop@1" }]);
      await Promise.all([a.seq("warm"), b.seq("warm")]); // both started: `a` is first in line for the lock
      const failing = a.expansion(key, async () => {
        await sleep(60);
        throw new Error("render bug");
      });
      failing.catch(() => {});
      await sleep(10);
      const waiting = b.expansion(key, async () => "Mrecovered");
      await expect(failing).rejects.toThrow("render bug");
      expect(await waiting).toBe("Mrecovered");
    });

    it("user variants never touch Redis, and still collapse concurrent renders in the process", async () => {
      const p = prefix();
      const a = backend(p);
      const b = backend(p);
      const key = jcs(["c", 3, { catalog: "shop@1", user: "u1" }]);
      let renders = 0;
      const render = async () => (renders++, await sleep(20), "Mpersonal");
      await Promise.all([a.expansion(key, render, { personal: true }), a.expansion(key, render, { personal: true })]);
      expect(renders).toBe(1);
      await b.expansion(key, render, { personal: true });
      expect(renders).toBe(2); // another instance renders its own
      const keys: string[] = [];
      for await (const k of admin.scanIterator({ MATCH: `${p}:exp:*` })) keys.push(...k);
      expect(keys).toEqual([]);
    });

    it("learned widenings are shared", async () => {
      const p = prefix();
      const a = backend(p);
      const b = backend(p);
      const key = JSON.stringify(["orderStatus", "recs"]);
      expect(await b.widenings(key)).toEqual([]);
      await a.widen(key, ["catalog", "locale"]);
      await a.widen(key, ["catalog", "user"]);
      expect((await b.widenings(key)).sort()).toEqual(["catalog", "locale", "user"]);
      expect(await admin.pTTL(`${p}:widen:${createHash("sha256").update(key).digest("hex")}`)).toBeGreaterThan(0);
    });
  });

  describe("two app instances on one Redis", () => {
    function tier(p: string) {
      const make = () => {
        const be = backend(p);
        const renders = { n: 0 };
        const app = createApp({
          catalog: shop,
          mode: "production",
          logger: quiet,
          auth: (req) => ({ id: req.headers.get("authorization") ?? "u1" }),
          stream: { backend: be as ChannelBackend },
        });
        app.channel("*", () => true);
        app.section("greeting", {
          varies: ["user"],
          render: (ctx) => (renders.n++, { type: "Text", props: { text: `hi ${(ctx.user as { id: string }).id}` } }),
        });
        return { app, be, renders };
      };
      return { one: make(), two: make() };
    }
    it("publishes on one and delivers on the other, and replays after a reconnect", async () => {
      const { one, two } = tier(prefix());
      const s = await testClient(two.app).stream({ channels: ["order/1"], user: { id: "u1" } });
      const hello = (await s.next()) as unknown as { seq: number };
      const base = hello.seq;
      await one.app.publish("order/1", [{ op: "setState", values: { a: 1 } }]);
      expect(await s.next()).toEqual({ channel: "order/1", seq: base + 1, ops: [{ op: "setState", values: { a: 1 } }] });
      s.close();
      // Reconnect on the first instance with Last-Event-ID: replayed from Redis.
      const again = await testClient(one.app).stream({ channels: ["order/1"], lastEventId: { "order/1": base }, user: { id: "u1" } });
      expect(await again.next()).toEqual({ channel: "order/1", seq: base + 1, ops: [{ op: "setState", values: { a: 1 } }] });
      again.close();
    });

    it("renders in the async context of the subscriber's connection, whichever instance publishes", async () => {
      const als = new AsyncLocalStorage<string>();
      const { one, two } = tier(prefix());
      for (const { app } of [one, two]) app.section("who", { varies: ["user"], render: () => ({ type: "Text", props: { text: `in ${als.getStore()}` } }) });
      // Bob's connection is the first on the channel: it starts the Redis subscription.
      const open = (id: string) => als.run(id, () => testClient(two.app).stream({ channels: ["g"], user: { id } }));
      const streams = [await open("bob"), await open("ann")];
      await Promise.all(streams.map((s) => s.next()));
      for (const from of [one, two]) {
        await als.run("eve", () => from.app.publish("g", [{ op: "replace", id: "x", node: { section: "who" } }]));
        const got = await Promise.all(streams.map((s) => s.next()));
        expect(got.map((m) => /in \w+/.exec(JSON.stringify(m))![0])).toEqual(["in bob", "in ann"]);
      }
      for (const s of streams) s.close();
    });

    it("renders a user's section on the instance that holds the subscriber, never through the shared cache", async () => {
      const p = prefix();
      const { one, two } = tier(p);
      const a1 = await testClient(one.app).stream({ channels: ["g"], user: { id: "ann" } });
      const a2 = await testClient(two.app).stream({ channels: ["g"], user: { id: "bob" } });
      await Promise.all([a1.next(), a2.next()]);
      await one.app.publish("g", [{ op: "replace", id: "x", node: { section: "greeting", id: "x" } }]);
      const [m1, m2] = await Promise.all([a1.next(), a2.next()]);
      expect(JSON.stringify(m1)).toContain("hi ann");
      expect(JSON.stringify(m2)).toContain("hi bob");
      expect(one.renders.n + two.renders.n).toBe(2);
      const keys: string[] = [];
      for await (const k of admin.scanIterator({ MATCH: `${p}:exp:*` })) keys.push(...k);
      expect(keys.length).toBeLessThanOrEqual(1); // at most the narrow key's `W…` answer
      a1.close();
      a2.close();
    });
  });

  describe("the stream conformance fixtures", () => {
    const dir = join(import.meta.dirname, "../../../spec/conformance/fixtures/stream");
    const fixtures = readdirSync(dir)
      .filter((f) => f.endsWith(".json"))
      .flatMap((file) => {
        const data = JSON.parse(readFileSync(join(dir, file), "utf8"));
        return (Array.isArray(data) ? data : [data]).map((fx: any) => ({ file, fx }));
      });
    const canon = (v: unknown) => JSON.parse(jcs(v));
    for (const { file, fx } of fixtures) {
      // `retain` shrinks the replay buffer below Redis's approximate trimming granularity.
      it.skipIf(fx.retain !== undefined)(`${file}: ${fx.description}`, async () => {
        const r = await runStream(fx, { backend: backend(prefix()), relative: true });
        expect(r.hello).toEqual({});
        expect(canon(r.expect)).toEqual(canon(fx.expect));
        expect(canon(r.others)).toEqual(canon(fx.others ?? []));
        expect(canon(r.steps)).toEqual(canon(fx.steps ?? []));
      });
    }
  });
});
