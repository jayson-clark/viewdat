import { describe, expect, it, vi } from "vitest";
import { createApp, ops, type StreamOptions } from "@viewdat/server";
import { MemoryBackend } from "../src/memory-backend.js";
import { testClient } from "@viewdat/server/testing";
import { logs, quiet, settle, sleep, until } from "./helpers.js";
import { shop } from "./shop.js";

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
  const headers = { Accept: "text/event-stream", Authorization: user };
  const res = await app.fetch(new Request(`http://x/_viewdat/stream${path}`, { headers, signal: ac.signal }));
  return { res, ac };
}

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

  it("treats a channel whose authorize takes over 10 s as forbidden, and counts from when it starts", async () => {
    const { lines, logger } = logs();
    const app = createApp({ catalog: shop, mode: "production", logger });
    let started = 0;
    app.channel("stuck/:n", () => (started++, new Promise<never>(() => {})));
    app.channel("ok", () => true);
    const channels = [...Array.from({ length: 17 }, (_, i) => `stuck/${i}`), "ok"]; // the 17th waits for one of the first 16
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let s: Awaited<ReturnType<ReturnType<typeof testClient>["stream"]>>;
    try {
      s = await testClient(app).stream({ channels });
      await settle(2);
      expect(started).toBe(16);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(started).toBe(17);
      expect(s.drain()).toEqual([]);
      await vi.advanceTimersByTimeAsync(10_000);
      await settle(2);
    } finally {
      vi.useRealTimers();
    }
    const got = await s.take(18);
    expect(got.slice(0, 17)).toEqual(channels.slice(0, 17).map((channel) => ({ channel, error: { code: "forbidden" } })));
    expect(got[17]).toEqual({ channel: "ok", seq: 0, ops: [] });
    expect(lines).toContain('error: channel "stuck/0": authorization failed; treated as forbidden');
    s.close();
  });

  it("counts the batches queued behind the initial messages toward maxBufferedBytes, unless there is only one", async () => {
    let release!: () => void;
    const held = new Promise<boolean>((r) => (release = () => r(true)));
    const start = async (channels: string[]) => {
      const app = createApp({ catalog: shop, mode: "production", logger: quiet, stream: { maxBufferedBytes: 1000 } });
      app.channel("held", () => held);
      app.channel("*", () => true);
      const s = await testClient(app).stream({ channels: ["held", ...channels] });
      await until(() => app.streamMetrics().channels === channels.length);
      await settle(2);
      const publish = (channel: string, size: number) => app.publish(channel, [ops.setState({ a: "x".repeat(size) })]);
      return { app, s, publish };
    };
    // Over the limit, summed over the channels.
    const over = await start(["a", "b"]);
    await over.publish("a", 600);
    expect(over.app.streamMetrics().connections).toBe(1);
    await over.publish("b", 600);
    expect(over.app.streamMetrics()).toMatchObject({ connections: 0, channels: 0, slowClosed: 1 });
    // One batch of any size, and several within the limit.
    const one = await start(["a"]);
    await one.publish("a", 5000);
    const few = await start(["a", "b"]);
    for (const ch of ["a", "b", "a"]) await few.publish(ch, 250);
    release();
    expect((await one.s.take(3))[2]).toMatchObject({ channel: "a", seq: 1 });
    expect((await few.s.take(6)).slice(3).map((m) => `${m.channel} ${m.seq}`)).toEqual(["a 1", "a 2", "b 1"]);
    // What was queued is no longer counted.
    for (const { app, s, publish } of [one, few]) {
      await publish("a", 900);
      await s.next();
      expect(app.streamMetrics()).toMatchObject({ connections: 1, slowClosed: 0 });
      s.close();
    }
  });

  it("renders at most maxConcurrentRenders batches at once, first come, first served, nested and shared renders included", async () => {
    const { app } = streamApp({ maxConcurrentRenders: 2, maxConnectionsPerUser: 100 });
    let active = 0;
    let peak = 0;
    const order: string[] = [];
    app.section("inner", { varies: ["user"], render: () => ({ type: "Text", props: { text: "in" } }) });
    // Declares less than its nested section varies on, so the first render stores its message under a wider key too.
    app.section("outer", {
      varies: ["locale"],
      render: async (ctx) => {
        order.push((ctx.user as { id: string }).id);
        peak = Math.max(peak, ++active);
        await settle(2);
        const node = await ctx.section("inner");
        active--;
        return node;
      },
    });
    const users = Array.from({ length: 12 }, (_, i) => `u${i}`);
    const streams = await Promise.all(users.map((id) => testClient(app).stream({ channels: ["a"], user: { id } })));
    await Promise.all(streams.map((s) => s.next()));
    const publish = () => app.publish("a", [ops.replace("x", { section: "outer" })]);
    await Promise.all([publish(), publish()]);
    for (const s of streams) expect((await s.take(2)).map((m) => m.seq)).toEqual([1, 2]);
    // By now it is known to vary on the user: a render for each, all wanted at once.
    order.length = 0;
    await publish();
    await Promise.all(streams.map((s) => s.next()));
    expect(order).toEqual(users);
    expect(peak).toBe(2);
    for (const s of streams) s.close();
  });

  it("doesn't count the wait for a render slot toward a section's 10 s", async () => {
    const { app } = streamApp({ maxConcurrentRenders: 1 });
    const done: (() => void)[] = [];
    app.section("slow", {
      varies: ["user"],
      render: () => new Promise((r) => done.push(() => r({ type: "Text", props: { text: "done" } }))),
    });
    const streams = await Promise.all(["u1", "u2"].map((id) => testClient(app).stream({ channels: ["a"], user: { id } })));
    await Promise.all(streams.map((s) => s.next()));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await app.publish("a", [ops.replace("x", { section: "slow" })]);
      for (let i = 0; i < 2; i++) {
        await settle(2);
        expect(done).toHaveLength(i + 1);
        await vi.advanceTimersByTimeAsync(8000);
        done[i]!();
      }
      await settle(2);
    } finally {
      vi.useRealTimers();
    }
    for (const s of streams) {
      expect(JSON.stringify((await s.next()).ops)).toContain("done");
      s.close();
    }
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

  it("takes a maxConnectionAge and a pingInterval longer than a timer can be", async () => {
    const { app } = streamApp({ maxConnectionAge: 60 * 86_400_000, pingInterval: Infinity });
    const s = await testClient(app).stream({ channels: ["a"] });
    await sleep(20);
    expect(app.streamMetrics()).toMatchObject({ connections: 1, ageClosed: 0 });
    s.close();
  });

  it("treats no auth hook (or a null user) as anonymous: not counted against the per-user cap", async () => {
    const { app } = streamApp({ maxConnectionsPerUser: 1 }, { auth: undefined as never });
    const a = await testClient(app).stream({ channels: [] });
    const b = await testClient(app).stream({ channels: [] });
    expect([a.status, b.status]).toEqual([200, 200]);
    a.close();
    b.close();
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
});
