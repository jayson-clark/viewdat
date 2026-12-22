import { describe, expect, it } from "vitest";
import { createApp, ops } from "@viewdat/server";
import { MemoryBackend } from "../src/memory-backend.js";
import { testClient } from "@viewdat/server/testing";
import { logs, quiet, sleep, until } from "./helpers.js";
import { shop } from "./shop.js";

describe("MemoryBackend", () => {
  it("assigns seqs from 1 and keeps the last N batches or the last M ms, whichever keeps more", async () => {
    let now = 0;
    const b = new MemoryBackend({ replay: { batches: 2, ms: 100 }, now: () => now });
    expect(await b.seq("c")).toBe(0);
    for (let i = 0; i < 5; i++) await b.publish("c", "[]");
    expect(await b.seq("c")).toBe(5);
    expect((await b.replay("c", 0))?.map((x) => x.seq)).toEqual([1, 2, 3, 4, 5]); // all younger than 100 ms
    now = 200;
    expect(await b.replay("c", 2)).toBeNull();
    expect((await b.replay("c", 3))?.map((x) => x.seq)).toEqual([4, 5]);
    expect(await b.replay("c", 5)).toEqual([]);
    expect(await b.replay("c", 6)).toBeNull();
    expect(await b.replay("never", 0)).toEqual([]);
  });

  it("single-flights expansions and expires them", async () => {
    let now = 0;
    const b = new MemoryBackend({ cache: { ttl: 10 }, now: () => now });
    let runs = 0;
    const compute = async () => (runs++, await sleep(), "v");
    expect(await Promise.all([b.expansion("k", compute), b.expansion("k", compute)])).toEqual(["v", "v"]);
    expect(runs).toBe(1);
    now = 20;
    await b.expansion("k", compute);
    expect(runs).toBe(2);
    await expect(b.expansion("bad", async () => Promise.reject(new Error("x")))).rejects.toThrow("x");
    expect(await b.expansion("bad", async () => "ok")).toBe("ok");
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
    const app = createApp({ catalog: shop, mode: "production", logger: quiet, stream: { backend } });
    app.channel("*", () => true);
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
