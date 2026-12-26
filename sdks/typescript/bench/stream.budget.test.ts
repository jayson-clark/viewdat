import { expect, it } from "vitest";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { z } from "zod";
import { createServer, get as httpGet, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { components, createApp, ops } from "@viewdat/server";
import { toNodeListener } from "@viewdat/server/node";
import { shop } from "../test/shop.js";
import { machineSlowdown, memoryLimit, quiet, timeLimit } from "./fixtures.js";

// Results on the reference machine (M5 Pro, 2026-12-03): the regression baselines.
const BASELINE = {
  idleBytes: { plain: 10.3 * 1024, gzip: 9.6 * 1024 },
  fanOutP99Ms: { plain: 10, gzip: 10 },
  socketsP99Ms: 12.5,
};

/** Stream tier budgets from docs/guide/performance.md. */

setFlagsFromString("--expose-gc");
const gc = runInNewContext("gc") as () => void;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const { Text } = components(shop);

function streamApp(pingInterval = 20_000) {
  const app = createApp({ catalog: shop, mode: "production", logger: quiet, stream: { pingInterval } });
  app.channel("*", () => true);
  app.section("orderStatus", {
    params: z.object({ status: z.string(), n: z.number() }),
    varies: ["locale", "timezone"],
    render: (ctx, { status, n }) => Text({ text: `${ctx.client.locale}: ${status} #${n}` }),
  });
  return app;
}

/** Opens a connection through app.fetch and returns a reader that records when each chunk arrives. */
async function connect(app: ReturnType<typeof streamApp>, channels: string, gzip: boolean) {
  const ac = new AbortController();
  const headers: Record<string, string> = { Accept: "text/event-stream", "Viewdat-Locale": "en", "Viewdat-Timezone": "UTC" };
  if (gzip) headers["Accept-Encoding"] = "gzip";
  const res = await app.fetch(new Request(`http://x/_viewdat/stream?channels=${channels}`, { headers, signal: ac.signal }));
  const reader = res.body!.getReader();
  return { ac, reader };
}

function bytesPerConnection(gzip: boolean) {
  return async () => {
    const app = streamApp(40);
    const N = 2000;
    gc();
    gc();
    const before = process.memoryUsage();
    const conns = [];
    for (let i = 0; i < N; i++) {
      const c = await connect(app, `order%2F${i},shop%2Fprices`, gzip);
      await c.reader.read();
      conns.push(c);
    }
    // Some traffic, then idle long enough for the ping cycle to forget compression history.
    await app.publish("shop/prices", [ops.update("price", { props: { cents: 1999 } })]);
    // Wait for the ping cycle to forget every history, not a fixed time: on slow CI runners the
    // fan-out to 2,000 gzip connections alone can take longer than a few ping intervals.
    // Gzip histories appear once the batch's compression (off the event loop) is done, then go at the next ping cycle.
    if (gzip) for (let deadline = Date.now() + 5000; app.streamMetrics().histories === 0 && Date.now() < deadline; ) await sleep(5);
    for (let deadline = Date.now() + 5000; app.streamMetrics().histories > 0 && Date.now() < deadline; ) await sleep(20);
    await sleep(100);
    gc();
    gc();
    const after = process.memoryUsage();
    const heap = (after.heapUsed - before.heapUsed + after.external - before.external) / N;
    const rss = (after.rss - before.rss) / N;
    const m = app.streamMetrics();
    console.log(
      `idle ${gzip ? "gzip" : "uncompressed"} connection: ${(heap / 1024).toFixed(1)} KB heap+external, ${(rss / 1024).toFixed(1)} KB RSS (${m.histories} histories held)`,
    );
    expect(m.connections).toBe(N);
    expect(m.histories).toBe(0);
    expect(heap).toBeLessThan(memoryLimit(50 * 1024, gzip ? BASELINE.idleBytes.gzip : BASELINE.idleBytes.plain));
    for (const c of conns) c.ac.abort();
    app.drainStreams();
  };
}

it("idle connection memory < 50 KB (uncompressed)", bytesPerConnection(false), 60_000);
it("idle connection memory < 50 KB (gzip, history forgotten while idle)", bytesPerConnection(true), 60_000);

function fanOut(gzip: boolean) {
  return async () => {
    const budget = timeLimit(250, gzip ? BASELINE.fanOutP99Ms.gzip : BASELINE.fanOutP99Ms.plain, await machineSlowdown());
    const app = streamApp();
    const N = 5000;
    const conns = [];
    for (let i = 0; i < N; i++) conns.push(await connect(app, "order%2F881", gzip));
    // Read the hello and baseline, then record when each later chunk arrives.
    const arrivals: number[][] = conns.map(() => []);
    await Promise.all(
      conns.map(async (c, i) => {
        await c.reader.read();
        void (async () => {
          for (;;) {
            const { done } = await c.reader.read();
            if (done) return;
            arrivals[i]!.push(performance.now());
          }
        })();
      }),
    );
    await sleep(20);
    for (const a of arrivals) a.length = 0;
    const rounds = 20;
    const latencies: number[] = [];
    for (let r = 0; r < rounds; r++) {
      const t0 = performance.now();
      // A section reference rendered for the one variant (en, UTC): 1 render, 5,000 writes of the same bytes.
      await app.publish("order/881", [ops.replace({ section: "orderStatus", params: { status: "shipped", n: r }, id: "status" })]);
      while (arrivals.some((a) => a.length <= r)) await sleep(1);
      for (const a of arrivals) latencies.push(a[r]! - t0);
    }
    latencies.sort((a, b) => a - b);
    const p = (q: number) => latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * q))]!;
    const m = app.streamMetrics();
    console.log(
      `publish → delivery, ${N} subscribers in one variant (${gzip ? "gzip" : "uncompressed"}): p50 ${p(0.5).toFixed(1)} ms, p99 ${p(0.99).toFixed(1)} ms, max ${p(1).toFixed(1)} ms; ${m.rendersPerPublish.max} render(s) per publish`,
    );
    expect(m.rendersPerPublish).toMatchObject({ count: rounds, sum: rounds, max: 1 });
    expect(p(0.99)).toBeLessThan(budget);
    for (const c of conns) c.ac.abort();
    app.drainStreams();
  };
}

it("publish to delivery for 5,000 subscribers in one variant: p99 < 250 ms (uncompressed)", fanOut(false), 120_000);
it("publish to delivery for 5,000 subscribers in one variant: p99 < 250 ms (gzip)", fanOut(true), 120_000);

it("10,000 connections in one process", async () => {
  const app = streamApp();
  const N = 10_000;
  const conns = [];
  for (let i = 0; i < N; i++) {
    const c = await connect(app, `user%2F${i}`, false);
    conns.push(c);
  }
  await Promise.all(conns.map((c) => c.reader.read()));
  await sleep(10); // that was the hello: the channels follow once they are authorized
  expect(app.streamMetrics()).toMatchObject({ connections: N, channels: N });
  for (const c of conns) c.ac.abort();
  await sleep(10);
  expect(app.streamMetrics()).toMatchObject({ connections: 0, channels: 0 });
}, 120_000);

it("publish to delivery over real sockets (node-http), 1,000 subscribers: p99 < 250 ms", async () => {
  const budget = timeLimit(250, BASELINE.socketsP99Ms, await machineSlowdown());
  const app = streamApp();
  const server = createServer(toNodeListener(app));
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  const N = 1000;
  const arrivals: number[][] = [];
  const reqs = [];
  for (let i = 0; i < N; i++) {
    const req = httpGet({
      host: "127.0.0.1",
      port,
      path: "/_viewdat/stream?channels=order%2F881",
      headers: { Accept: "text/event-stream", "Viewdat-Locale": "en", "Viewdat-Timezone": "UTC" },
    });
    const res = await new Promise<IncomingMessage>((r) => req.on("response", r));
    const a: number[] = [];
    let seen = 0;
    res.on("data", (chunk: Buffer) => {
      // One timestamp per published message (after the hello and the baseline).
      const n = chunk.toString().split("\n\n").length - 1;
      for (let k = 0; k < n; k++) if (seen++ >= 2) a.push(performance.now());
    });
    arrivals.push(a);
    reqs.push(req);
  }
  await new Promise<void>((resolve) => {
    const check = () => (app.streamMetrics().connections === N ? resolve() : setTimeout(check, 5));
    check();
  });
  await sleep(50);
  const rounds = 10;
  const latencies: number[] = [];
  for (let r = 0; r < rounds; r++) {
    const t0 = performance.now();
    await app.publish("order/881", [ops.replace({ section: "orderStatus", params: { status: "shipped", n: r }, id: "status" })]);
    while (arrivals.some((a) => a.length <= r)) await sleep(1);
    for (const a of arrivals) latencies.push(a[r]! - t0);
  }
  latencies.sort((a, b) => a - b);
  const p = (q: number) => latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * q))]!;
  console.log(`publish → delivery over real sockets, ${N} subscribers: p50 ${p(0.5).toFixed(1)} ms, p99 ${p(0.99).toFixed(1)} ms`);
  expect(p(0.99)).toBeLessThan(budget);
  for (const req of reqs) req.destroy();
  app.drainStreams();
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
}, 120_000);
