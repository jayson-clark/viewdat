/** @jsxImportSource @viewdat/server */
import { AsyncLocalStorage } from "node:async_hooks";
import { describe, expect, it, vi } from "vitest";
import { createGunzip, gunzipSync, constants as zc } from "node:zlib";
import { z } from "zod";
import { ViewdatError, components, createApp, defer, ops, section, type StreamOptions } from "@viewdat/server";
import { MemoryBackend } from "../src/memory-backend.js";
import { parseChannels, parseLastEventId } from "../src/sse.js";
import { testClient } from "@viewdat/server/testing";
import { logs, sleep, until } from "./helpers.js";
import { shop } from "./shop.js";

const { Stack, Text, Carousel } = components(shop);

interface User {
  id: string;
}

function makeApp(o: { mode?: "development" | "production"; backend?: MemoryBackend; stream?: StreamOptions; channels?: boolean } = {}) {
  const { lines: log, logger } = logs();
  const app = createApp({
    catalog: shop,
    mode: o.mode ?? "development",
    logger,
    basePath: "/ui",
    auth: (req): User => {
      const id = req.headers.get("authorization")?.replace(/^Bearer /, "");
      if (!id) throw new ViewdatError("unauthorized", { status: 401 });
      return { id };
    },
    stream: { ...(o.backend ? { backend: o.backend } : {}), ...o.stream },
  });
  if (o.channels !== false) {
    app.channel("order/:id", (_ctx, { id }) => id !== "secret");
    app.channel("odd/:name", () => true);
    app.channel("user/:id/notifications", (ctx, { id }) => ctx.user.id === id);
    app.channel("throws", () => {
      throw new Error("authorizer bug");
    });
  }
  return { app, log };
}

const user = (id: string) => ({ user: { id } as User });
const sse = (path: string, headers: Record<string, string> = {}) =>
  new Request(`http://x/ui/_viewdat/stream${path}`, { headers: { Accept: "text/event-stream", Authorization: "Bearer u1", ...headers } });

describe("parsing", () => {
  it("parses channels: each name percent-encoded, empty items skipped, duplicates dropped", () => {
    expect(parseChannels("order%2F1,a%2Cb,,x%3Ay%3Az,caf%C3%A9%2F%E2%98%95,order%2F1")).toEqual(["order/1", "a,b", "x:y:z", "café/☕"]);
    expect(parseChannels(null)).toEqual([]);
    expect(parseChannels("")).toEqual([]);
    expect(parseChannels("order/1")).toEqual(["order/1"]);
    expect(parseChannels("bad%E0%A4%A")).toBeNull();
  });

  it("parses Last-Event-ID: the last colon separates the seq, names percent-encoded, junk ignored", () => {
    const m = parseLastEventId("order%2F1:42, a%2Cb:7,x%3Ay:3,x:y:9,nocolon,bad:-1,bad2:1.5,:5,caf%C3%A9:0,%E0%A4:1");
    expect([...m]).toEqual([
      ["order/1", 42],
      ["a,b", 7],
      ["x:y", 9],
      ["café", 0],
    ]);
  });
});

describe("GET /_viewdat/stream", () => {
  it("is 404 when the app registers no channels", async () => {
    const { app } = makeApp({ channels: false });
    expect((await app.fetch(sse("?channels=order%2F1"))).status).toBe(404);
  });

  it("authenticates before the response starts", async () => {
    const { app } = makeApp();
    const res = await app.fetch(new Request("http://x/ui/_viewdat/stream?channels=order%2F1"));
    expect(res.status).toBe(401);
    expect(res.headers.get("content-type")).toBe("application/vnd.viewdat+json");
    expect((await res.json()).error.code).toBe("unauthorized");
    expect(app.streamMetrics().connections).toBe(0);
    expect((await app.fetch(new Request("http://x/ui/_viewdat/stream", { method: "PUT" }))).status).toBe(405);
  });

  it("frames exactly: retry, hello, then one message per channel in request order", async () => {
    const { app } = makeApp();
    await app.publish("order/1", [ops.update("s", { props: { n: 1 } })]);
    await app.publish("order/1", [ops.update("s", { props: { n: 2 } })]);
    const ac = new AbortController();
    const res = await app.fetch(new Request(sse("?channels=order%2F1,order%2Fsecret,unknown%2Cname,odd%2Fx%3Ay,order%2F1"), { signal: ac.signal }));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/event-stream");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("content-encoding")).toBeNull();
    const reader = res.body!.getReader();
    let raw = "";
    while (raw.split("\n\n").length < 6) raw += new TextDecoder().decode((await reader.read()).value);
    expect(raw).toBe(
      `retry: 1000\ndata: {}\n\n` +
        `data: {"channel":"order/1","seq":2,"ops":[],"age":0}\n\n` +
        `data: {"channel":"order/secret","error":{"code":"forbidden"}}\n\n` +
        `data: {"channel":"unknown,name","error":{"code":"forbidden"}}\n\n` +
        `data: {"channel":"odd/x:y","seq":0,"ops":[]}\n\n`,
    );
    ac.abort();
    await sleep();
    expect(app.streamMetrics()).toMatchObject({ connections: 0, channels: 0 });
  });

  it("sends retry and recoveryWindow from the options", async () => {
    const { app } = makeApp({ stream: { retry: 2500, recoveryWindow: 10_000 } });
    const s = await testClient(app).stream({ ...user("u1") });
    expect(s.raw).toMatch(/^retry: 2500\ndata: \{"recoveryWindow":10000\}\n\n$/);
    s.close();
  });

  it("reports forbidden for denied, unmatched, too-long, and throwing channels, without probing", async () => {
    const { app, log } = makeApp();
    const s = await testClient(app).stream({
      channels: ["user/u2/notifications", "user/u1/notifications", "nope/1", "x".repeat(257), "throws"],
      ...user("u1"),
    });
    expect(await s.take(5)).toEqual([
      { channel: "user/u2/notifications", error: { code: "forbidden" } },
      { channel: "user/u1/notifications", seq: 0, ops: [] },
      { channel: "nope/1", error: { code: "forbidden" } },
      { channel: "x".repeat(257), error: { code: "forbidden" } },
      { channel: "throws", error: { code: "forbidden" } },
    ]);
    expect(log.some((l) => l.includes(`channel "throws": authorization failed`))).toBe(true);
    s.close();
  });

  it("quotes a channel name and the client's headers in the log", async () => {
    const { app, log } = makeApp();
    app.channel("room/:name", (_ctx, { name }) => {
      if (name.startsWith("bad")) throw new Error("authorizer bug");
      return true;
    });
    app.section("broken", {
      render: () => {
        throw new Error("section bug");
      },
    });
    const s = await testClient(app).stream({ channels: ["room/bad\nerror: forged", "room/ok"], ...user("u1"), client: { locale: "en\u0085error: forged" } });
    await s.take(2);
    await app.publish("room/ok", [ops.replace({ section: "broken", id: "b" })]);
    await s.next();
    expect(log.filter((l) => l.includes("forged")).length).toBeGreaterThan(1);
    expect(log.filter((l) => /[\n\u0085]/.test(l))).toEqual([]);
    expect(log).toContain('error: channel "room/bad\\nerror: forged": authorization failed; treated as forbidden');
    s.close();
  });

  it("delivers live batches with the channel seq, to every subscriber", async () => {
    const { app } = makeApp();
    const a = await testClient(app).stream({ channels: ["order/1"], ...user("u1") });
    const b = await testClient(app).stream({ channels: ["order/1", "order/2"], ...user("u2") });
    await a.next();
    await b.take(2);
    expect(await app.publish("order/1", [ops.update("status", { props: { step: 3 } })])).toBe(1);
    expect(await app.publish("order/2", [ops.remove("x")])).toBe(1);
    expect(await app.publish("order/1", [ops.update("status", { props: { step: 4 } })])).toBe(2);
    expect(await a.take(2)).toEqual([
      { channel: "order/1", seq: 1, ops: [{ op: "update", id: "status", props: { step: 3 } }] },
      { channel: "order/1", seq: 2, ops: [{ op: "update", id: "status", props: { step: 4 } }] },
    ]);
    expect((await b.take(3)).map((m) => `${m.channel}#${m.seq}`)).toEqual(["order/1#1", "order/2#1", "order/1#2"]);
    a.close();
    b.close();
  });

  it("listens again when the backend failed to, so a channel isn't left mute", async () => {
    const backend = new MemoryBackend();
    const listen = backend.listen.bind(backend);
    let calls = 0;
    backend.listen = async (ch, deliver) => {
      if (++calls < 3) throw new Error("backend down");
      return listen(ch, deliver);
    };
    const { app } = makeApp({ backend });
    const s = await testClient(app).stream({ channels: ["order/1"], ...user("u1") });
    await s.next();
    await app.publish("order/1", [ops.remove("x")]);
    expect(await s.next()).toMatchObject({ seq: 1 });
    s.close();
  });

  it("replays from Last-Event-ID when the buffer holds every missed batch, else sends the baseline", async () => {
    const backend = new MemoryBackend({ replay: { batches: 3, ms: 0 } });
    const { app } = makeApp({ backend });
    for (let i = 1; i <= 5; i++) await app.publish("order/1", [ops.update("s", { props: { n: i } })]);
    for (let i = 1; i <= 2; i++) await app.publish("odd/a,b:c", [ops.update("s", { props: { n: i } })]);
    // order/1 retains seqs 3..5: after 2 is replayable, after 1 is not.
    const s = await testClient(app).stream({
      channels: ["order/1", "odd/a,b:c", "order/9"],
      lastEventId: { "order/1": 2, "odd/a,b:c": 2, "order/9": 4 },
      ...user("u1"),
    });
    expect(await s.take(4)).toEqual([
      { channel: "order/1", seq: 3, ops: [{ op: "update", id: "s", props: { n: 3 } }] },
      { channel: "order/1", seq: 4, ops: [{ op: "update", id: "s", props: { n: 4 } }] },
      { channel: "order/1", seq: 5, ops: [{ op: "update", id: "s", props: { n: 5 } }] },
      // odd/a,b:c is current: nothing to send. order/9 never published, client claims 4: baseline.
      { channel: "order/9", seq: 0, ops: [] },
    ]);
    const t = await testClient(app).stream({ channels: ["order/1"], lastEventId: "order%2F1:1", ...user("u1") });
    expect(await t.next()).toEqual({ channel: "order/1", seq: 5, ops: [] });
    expect(app.streamMetrics()).toMatchObject({ connects: 2, reconnects: 2, replayHits: 2, replayMisses: 2 });
    s.close();
    t.close();
  });

  it("keeps batches published during the initial messages after them, without duplicates or gaps", async () => {
    const backend = new MemoryBackend();
    const { app } = makeApp({ backend });
    await app.publish("order/1", [ops.remove("a")]);
    // Publish while the connection is reading the replay buffer.
    const replay = backend.replay.bind(backend);
    backend.replay = async (ch, after) => {
      const r = await replay(ch, after);
      await app.publish("order/1", [ops.remove("b")]);
      return r;
    };
    const s = await testClient(app).stream({ channels: ["order/1", "order/2"], lastEventId: { "order/1": 0 }, ...user("u1") });
    expect(await s.take(3)).toEqual([
      { channel: "order/1", seq: 1, ops: [{ op: "remove", id: "a" }] },
      { channel: "order/2", seq: 0, ops: [] },
      { channel: "order/1", seq: 2, ops: [{ op: "remove", id: "b" }] },
    ]);
    await sleep(10);
    expect(s.drain()).toEqual([]);
    s.close();
  });

  it("pings idle connections", async () => {
    const { app } = makeApp({ stream: { pingInterval: 20 } });
    const s = await testClient(app).stream({ ...user("u1") });
    await sleep(70);
    expect(s.raw).toContain("\n\n: ping\n\n");
    s.close();
  });

  it("compresses with small-window gzip, flushed so each message decodes on arrival (never brotli)", async () => {
    const { app } = makeApp();
    const ac = new AbortController();
    const res = await app.fetch(new Request(sse("?channels=order%2F1", { "Accept-Encoding": "br, gzip" }), { signal: ac.signal }));
    expect(res.headers.get("content-encoding")).toBe("gzip");
    const gunzip = createGunzip({ finishFlush: zc.Z_SYNC_FLUSH });
    let text = "";
    // Event-driven: each wait resolves when gunzip emits the text it needs, however long that takes under load.
    const waiters = new Set<() => void>();
    gunzip.on("data", (c: Buffer) => {
      text += c.toString();
      for (const w of [...waiters]) w();
    });
    const reader = res.body!.getReader();
    void (async () => {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        gunzip.write(value);
      }
    })().catch(() => {});
    const until = (n: number) =>
      new Promise<void>((resolve) => {
        const check = () => {
          if (text.split("\n\n").length - 1 < n) return;
          waiters.delete(check);
          resolve();
        };
        waiters.add(check);
        check();
      });
    await until(2);
    expect(text).toMatch(/"channel":"order\/1","seq":0/);
    for (let i = 1; i <= 3; i++) {
      await app.publish("order/1", [ops.update("s", { props: { n: i } })]);
      await until(2 + i);
      expect(text.trimEnd().split("\n\n").at(-1)).toBe(`data: {"channel":"order/1","seq":${i},"ops":[{"op":"update","id":"s","props":{"n":${i}}}]}`);
    }
    ac.abort();
    const brOnly = await app.fetch(new Request(sse("", { "Accept-Encoding": "br" }), { signal: ac.signal }));
    expect(brOnly.headers.get("content-encoding")).toBeNull();
  });

  it("forgets an idle connection's compression history and resumes the same gzip stream, valid end to end", async () => {
    const { app } = makeApp({ stream: { pingInterval: 15 } });
    const ac = new AbortController();
    const res = await app.fetch(new Request(sse("?channels=order%2F1", { "Accept-Encoding": "gzip" }), { signal: ac.signal }));
    const reader = res.body!.getReader();
    const chunks: Uint8Array[] = [];
    const pump = (async () => {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
      }
    })();
    await until(() => chunks.length >= 3); // header, hello, initial message
    await app.publish("order/1", [ops.update("s", { props: { n: 1 } })]);
    await until(() => app.streamMetrics().renders === 1);
    // The text received so far (each segment is sync-flushed, so a prefix of the stream decompresses).
    const received = () => gunzipSync(Buffer.concat(chunks), { finishFlush: zc.Z_SYNC_FLUSH }).toString();
    // Idle: the ping cycle forgets the history (and sends its ping as a standalone segment). Waits on that, not on a clock.
    await until(() => app.streamMetrics().histories === 0 && received().includes(": ping\n\n"));
    await app.publish("order/1", [ops.update("s", { props: { n: 2 } })]);
    await app.publish("order/1", [ops.update("s", { props: { n: 3 } })]);
    await until(() => received().includes('"seq":3'));
    app.drainStreams();
    await pump;
    const text = gunzipSync(Buffer.concat(chunks)).toString(); // checks the CRC and length trailer too
    expect(text).toMatch(/^retry: 1000\ndata: \{\}\n\ndata: \{"channel":"order\/1","seq":0,"ops":\[\](,"age":0)?\}\n\n/);
    expect(text).toContain(`data: {"channel":"order/1","seq":1,"ops":[{"op":"update","id":"s","props":{"n":1}}]}\n\n`);
    expect(text).toContain(": ping\n\n");
    expect(text.endsWith(`data: {"channel":"order/1","seq":3,"ops":[{"op":"update","id":"s","props":{"n":3}}]}\n\n`)).toBe(true);
  });

  it("compresses a published batch once: every gzip subscriber gets the same segment bytes, each stream valid", async () => {
    const { app } = makeApp();
    const conns = await Promise.all(
      [0, 1, 2].map(async () => {
        const ac = new AbortController();
        const res = await app.fetch(new Request(sse("?channels=order%2F1", { "Accept-Encoding": "gzip" }), { signal: ac.signal }));
        const reader = res.body!.getReader();
        const chunks: Uint8Array[] = [];
        const pump = (async () => {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            chunks.push(value);
          }
        })();
        return { chunks, pump };
      }),
    );
    await until(() => conns.every((c) => c.chunks.length >= 3)); // header, hello, initial message
    const before = conns.map((c) => c.chunks.length);
    await app.publish("order/1", [ops.update("s", { props: { n: 1 } })]);
    await app.publish("order/1", [ops.update("s", { props: { n: 2 } })]);
    await until(() => conns.every((c, i) => c.chunks.length >= before[i]! + 2));
    const segments = conns.map((c, i) => Buffer.concat(c.chunks.slice(before[i])).toString("base64"));
    expect(new Set(segments).size).toBe(1);
    app.drainStreams();
    await Promise.all(conns.map((c) => c.pump));
    for (const c of conns) {
      const text = gunzipSync(Buffer.concat(c.chunks)).toString(); // checks the CRC and length trailer too
      expect(text.endsWith(`data: {"channel":"order/1","seq":2,"ops":[{"op":"update","id":"s","props":{"n":2}}]}\n\n`)).toBe(true);
    }
  });

  it("cleans up on disconnect: connections, channel listeners, and the ping timer", async () => {
    const backend = new MemoryBackend();
    const { app } = makeApp({ backend, stream: { pingInterval: 10 } });
    const streams = await Promise.all([1, 2, 3].map(() => testClient(app).stream({ channels: ["order/1", "order/2"], ...user("u1") })));
    expect(app.streamMetrics()).toMatchObject({ connections: 3, channels: 2 });
    expect(backend.stats().listeners).toBe(2);
    streams.forEach((s) => s.close());
    await sleep();
    expect(app.streamMetrics()).toMatchObject({ connections: 0, channels: 0 });
    expect(backend.stats().listeners).toBe(0);
    // Publishing to channels nobody holds anymore is harmless.
    await app.publish("order/1", [ops.remove("x")]);
  });

  it("closes a connection whose client stops reading", async () => {
    const { app, log } = makeApp({ stream: { maxBufferedBytes: 2000 } });
    const ac = new AbortController();
    const res = await app.fetch(new Request(sse("?channels=order%2F1"), { signal: ac.signal }));
    expect(res.status).toBe(200);
    await sleep();
    for (let i = 0; i < 40; i++) await app.publish("order/1", [ops.update("s", { props: { n: i } })]);
    await sleep();
    expect(app.streamMetrics()).toMatchObject({ connections: 0, slowClosed: 1 });
    expect(log.some((l) => l.includes("stopped reading"))).toBe(true);
  });

  it("renders a long replay a few batches at a time, and stops when the connection closes or the replay is too long", async () => {
    const run = async (stream: StreamOptions, during?: () => void) => {
      const { app } = makeApp({ stream });
      const seen = { renders: 0, now: 0, most: 0 };
      app.section("slow", {
        varies: [],
        params: z.object({ n: z.number() }),
        render: async (_ctx, { n }) => {
          seen.renders++;
          seen.most = Math.max(seen.most, ++seen.now);
          await sleep(1);
          seen.now--;
          if (seen.renders === 8) during?.();
          return <Text text={`row ${n}`} />;
        },
      });
      for (let n = 1; n <= 100; n++) await app.publish("order/1", [ops.replace({ section: "slow", params: { n }, id: "s" })]);
      return { app, seen };
    };
    const whole = await run({});
    const s = await testClient(whole.app).stream({ channels: ["order/1"], lastEventId: { "order/1": 0 }, ...user("u1") });
    expect((await s.take(100)).map((m) => m.seq)).toEqual(Array.from({ length: 100 }, (_, i) => i + 1));
    expect(whole.seen).toMatchObject({ renders: 100, most: 8 });
    s.close();

    // Past half the buffer limit the replay is a gap: the rest isn't rendered.
    const long = await run({ maxBufferedBytes: 4000 });
    const t = await testClient(long.app).stream({ channels: ["order/1"], lastEventId: { "order/1": 0 }, ...user("u1") });
    expect(await t.next()).toEqual({ channel: "order/1", seq: 100, ops: [] });
    expect(long.seen.renders).toBeLessThan(50);
    t.close();

    const ac = new AbortController();
    const gone = await run({}, () => ac.abort());
    await gone.app.fetch(new Request(sse("?channels=order%2F1", { "Last-Event-ID": "order%2F1:0" }), { signal: ac.signal }));
    await until(() => gone.app.streamMetrics().connections === 0 && gone.seen.renders > 0 && gone.seen.now === 0);
    await sleep(20);
    expect(gone.seen.renders).toBeLessThanOrEqual(16);
  });

  it("frees a connection it ended when the client never reads the rest", async () => {
    const { app } = makeApp();
    const res = await app.fetch(sse("?channels=order%2F1"));
    await until(() => app.streamMetrics().connections === 1);
    await sleep(5);
    vi.useFakeTimers();
    try {
      app.drainStreams();
      await vi.advanceTimersByTimeAsync(10_000);
    } finally {
      vi.useRealTimers();
    }
    await expect(res.body!.getReader().read()).rejects.toThrow("stopped reading");
  });

  it("closes every connection on drainStreams", async () => {
    const { app } = makeApp();
    const s = await testClient(app).stream({ channels: ["order/1"], ...user("u1") });
    await s.next();
    app.drainStreams();
    await expect(s.next(50)).rejects.toThrow(/ended/);
    expect(app.streamMetrics().connections).toBe(0);
  });
});

describe("the stream endpoint", () => {
  it("opens with GET only: there is no change endpoint (channels reconnect on change)", async () => {
    const { app } = makeApp();
    const post = (path: string) =>
      app.fetch(
        new Request(`http://x${path}`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "Viewdat-Protocol": "1.0", Authorization: "Bearer u1" },
          body: "{}",
        }),
      );
    const r = await post("/ui/_viewdat/stream");
    expect(r.status).toBe(405);
    expect(r.headers.get("allow")).toBe("GET");
    expect((await post("/ui/_viewdat/stream/c_abc")).status).toBe(400); // no such route: it is an event request without an event
  });

  it("starts with a hello that holds no connection id", async () => {
    const { app } = makeApp();
    const s = await testClient(app).stream({ channels: ["order/1"], ...user("u1") });
    expect(s.hello).toEqual({});
    s.close();
  });
});

describe("per-subscriber expansion", () => {
  function sectionApp(mode: "development" | "production" = "development", backend?: MemoryBackend) {
    const made = makeApp({ mode, ...(backend ? { backend } : {}) });
    const renders: string[] = [];
    made.app.section("orderStatus", {
      params: z.object({ status: z.string() }),
      varies: ["locale"],
      render: (ctx, { status }) => {
        renders.push(`${ctx.client.locale}`);
        return <Text text={`${ctx.client.locale}: ${status}`} />;
      },
    });
    made.app.section("perUser", { varies: ["user"], render: (ctx) => <Text text={`hi ${(ctx.user as User).id}`} /> });
    made.app.section("everything", { render: (ctx) => <Text text={`${ctx.client.locale}/${(ctx.user as User).id}`} /> });
    made.app.section("broken", {
      varies: [],
      render: () => {
        throw new Error("section bug");
      },
    });
    made.app.section("newer", { varies: ["catalog"], render: () => <Carousel title="new" /> });
    return { ...made, renders };
  }

  it("renders once per variant: 1,000 subscribers in 3 locales render 3 times", async () => {
    const { app, renders } = sectionApp("production");
    const locales = ["en", "fr", "de"];
    const streams = await Promise.all(
      Array.from({ length: 1000 }, (_, i) => testClient(app).stream({ channels: ["order/1"], ...user(`u${i}`), client: { locale: locales[i % 3]! } })),
    );
    await Promise.all(streams.map((s) => s.next()));
    await app.publish("order/1", [ops.replace({ section: "orderStatus", params: { status: "shipped" }, id: "status" })]);
    const got = await Promise.all(streams.map((s) => s.next()));
    expect(renders.sort()).toEqual(["de", "en", "fr"]);
    expect(got[0]).toEqual({
      channel: "order/1",
      seq: 1,
      ops: [{ op: "replace", id: "status", node: { type: "Text", id: "status", props: { text: "en: shipped" } } }],
    });
    expect(got[1]!.ops![0]).toMatchObject({ node: { props: { text: "fr: shipped" } } });
    expect(app.streamMetrics()).toMatchObject({ renders: 3, deliveries: 1, rendersPerPublish: { count: 1, sum: 3, max: 3 } });
    streams.forEach((s) => s.close());
  });

  it("renders in the async context of the subscriber's connection, never the publisher's: live, queued, and replayed", async () => {
    const als = new AsyncLocalStorage<string>();
    const { app } = sectionApp("production");
    app.section("who", { varies: ["user"], render: async (ctx) => (await sleep(), (<Text text={`${(ctx.user as User).id}/${als.getStore()}`} />)) });
    let hold: Promise<unknown> | undefined;
    app.channel("held", () => Promise.resolve(hold).then(() => true));
    const publish = (channel: string) => als.run("bob", () => app.publish(channel, [ops.replace({ section: "who", id: "w" })]));
    const open = (id: string, o: { channels: string[]; lastEventId?: Record<string, number> }) =>
      als.run(id, () => testClient(app).stream({ ...o, ...user(id) }));
    const text = (m: { ops?: unknown[] }) => (m.ops![0] as { node: { props: { text: string } } }).node.props.text;

    const live = [await open("alice", { channels: ["order/1"] }), await open("carol", { channels: ["order/1"] })];
    await Promise.all(live.map((s) => s.next()));
    await publish("order/1");
    expect((await Promise.all(live.map((s) => s.next()))).map(text)).toEqual(["alice/alice", "carol/carol"]);

    const replayed = await open("dave", { channels: ["order/1"], lastEventId: { "order/1": 0 } });
    expect(text(await replayed.next())).toBe("dave/dave");

    // Published while the connection still waits for another channel's authorization.
    let release!: () => void;
    hold = new Promise<void>((r) => (release = r));
    const queued = await open("erin", { channels: ["order/2", "held"] });
    await until(() => app.streamMetrics().channels === 2);
    await sleep();
    await publish("order/2");
    als.run("bob", release);
    expect(text((await queued.take(3))[2]!)).toBe("erin/erin");
    for (const s of [...live, replayed, queued]) s.close();
  });

  it("a hung section holds its channel up only so long, and the rest of its batch is sent", async () => {
    const { app } = sectionApp("production");
    app.section("hung", { varies: [], render: () => new Promise<never>(() => {}) });
    const s = await testClient(app).stream({ channels: ["order/1"], ...user("a") });
    await s.next();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await app.publish("order/1", [ops.replace({ section: "hung", id: "h" }), ops.update("s", { props: { n: 1 } })]);
      await app.publish("order/1", [ops.update("s", { props: { n: 2 } })]);
      // Twice: the failed section then counts as varying on everything, and renders again for this user.
      for (let i = 0; i < 2; i++) {
        for (let turn = 0; turn < 5; turn++) await new Promise((r) => setImmediate(r));
        vi.advanceTimersByTime(10_000);
      }
    } finally {
      vi.useRealTimers();
    }
    expect((await s.take(2)).map((m) => m.ops!.at(-1))).toEqual([1, 2].map((n) => ({ op: "update", id: "s", props: { n } })));
    s.close();
  });

  it("varies inline-only batches by catalog version alone, and strips what each subscriber's catalog lacks", async () => {
    const { app } = sectionApp("production");
    const old = await testClient(app).stream({ channels: ["order/1"], ...user("a"), client: { catalog: 6, locale: "en" } });
    const cur = await testClient(app).stream({ channels: ["order/1"], ...user("b"), client: { catalog: 15, locale: "fr" } });
    const cur2 = await testClient(app).stream({ channels: ["order/1"], ...user("c"), client: { catalog: 15, locale: "de" } });
    await Promise.all([old.next(), cur.next(), cur2.next()]);
    await app.publish("order/1", [ops.insert("list", <Text text="t" lines={2} />), ops.insert("list", <Carousel title="c" />)]);
    expect(await old.next()).toEqual({ channel: "order/1", seq: 1, ops: [{ op: "insert", parent: "list", nodes: [{ type: "Text", props: { text: "t" } }] }] });
    expect(await cur.next()).toEqual(await cur2.next());
    expect(app.streamMetrics().renders).toBe(2);
    [old, cur, cur2].forEach((s) => s.close());
  });

  it("renders per user when a section varies on the user, and by every dimension by default", async () => {
    const { app } = sectionApp("production");
    const a = await testClient(app).stream({ channels: ["order/1"], ...user("a"), client: { locale: "en" } });
    const a2 = await testClient(app).stream({ channels: ["order/1"], ...user("a"), client: { locale: "fr" } });
    const b = await testClient(app).stream({ channels: ["order/1"], ...user("b"), client: { locale: "en" } });
    await Promise.all([a.next(), a2.next(), b.next()]);
    await app.publish("order/1", [ops.replace({ section: "perUser", id: "hi" })]);
    await Promise.all([a.next(), a2.next(), b.next()]);
    expect(app.streamMetrics().renders).toBe(2);
    await app.publish("order/1", [ops.replace({ section: "everything", id: "e" })]);
    const msgs = await Promise.all([a.next(), a2.next(), b.next()]);
    expect(msgs.map((m) => (m.ops![0] as unknown as { node: { props: { text: string } } }).node.props.text)).toEqual(["en/a", "fr/a", "en/b"]);
    expect(app.streamMetrics().renders).toBe(5);
    [a, a2, b].forEach((s) => s.close());
  });

  it("shares expansions across instances through the backend and collapses concurrent renders (single-flight)", async () => {
    const backend = new MemoryBackend();
    const one = sectionApp("production", backend);
    const two = sectionApp("production", backend);
    const s1 = await testClient(one.app).stream({ channels: ["order/1"], ...user("a"), client: { locale: "en" } });
    const s2 = await testClient(two.app).stream({ channels: ["order/1"], ...user("b"), client: { locale: "en" } });
    await Promise.all([s1.next(), s2.next()]);
    await one.app.publish("order/1", [ops.replace({ section: "orderStatus", params: { status: "x" }, id: "s" })]);
    const [m1, m2] = await Promise.all([s1.next(), s2.next()]);
    expect(m1).toEqual(m2);
    expect(one.renders.length + two.renders.length).toBe(1);
    // A reconnect within the cache lifetime replays without rendering again.
    const s3 = await testClient(two.app).stream({ channels: ["order/1"], lastEventId: { "order/1": 0 }, ...user("c"), client: { locale: "en" } });
    expect(await s3.next()).toEqual(m1);
    expect(one.renders.length + two.renders.length).toBe(1);
    [s1, s2, s3].forEach((s) => s.close());
  });

  it("applies §2.2.2: fallback, removal, logged with channel, seq, and variant, and an empty batch when nothing remains", async () => {
    const { app, log } = sectionApp("development");
    const s = await testClient(app).stream({ channels: ["order/1"], ...user("a"), client: { catalog: 12, locale: "en" } });
    await s.next();
    await app.publish("order/1", [ops.replace({ section: "broken", id: "x", fallback: <Text text="fb" /> }), ops.update("y", { props: { n: 1 } })]);
    expect(await s.next()).toEqual({
      channel: "order/1",
      seq: 1,
      ops: [
        { op: "replace", id: "x", node: { type: "Text", id: "x", props: { text: "fb" } } },
        { op: "update", id: "y", props: { n: 1 } },
      ],
    });
    await app.publish("order/1", [
      ops.replace({ section: "broken", id: "x" }),
      ops.replace({ section: "newer", id: "n" }),
      ops.replace({ section: "unknown", id: "u" }),
    ]);
    expect(await s.next()).toEqual({ channel: "order/1", seq: 2, ops: [] });
    expect(
      log.some((l) =>
        l.startsWith(
          `error: channel "order/1" seq 2 variant {locale="en"&timezone=""&platform=""&catalog="shop@12"&user="a"}: section "broken" (id "x") threw: section bug`,
        ),
      ),
    ).toBe(true);
    expect(log.some((l) => l.includes(`channel "order/1" seq 2 variant {locale="en"&timezone=""&platform=""&catalog="shop@12"&user="a"}: stripped`))).toBe(
      true,
    );
    expect(log.some((l) => l.includes(`section "unknown" (id "u") is not registered`))).toBe(true);
    // seq 1 varied on nothing but the catalog: its failing section widened the key to every dimension.
    expect(log.some((l) => l.startsWith(`error: channel "order/1" seq 1 variant {catalog="shop@12"}: section "broken"`))).toBe(true);
    s.close();
  });

  it("warns in development when one publish renders more than 50 variants", async () => {
    const { lines: log, logger } = logs();
    const app = createApp({ catalog: shop, mode: "development", logger });
    app.channel("c", () => true);
    app.section("mine", { varies: ["user"], render: (ctx) => <Text text={String(ctx.user)} /> });
    const streams = await Promise.all(Array.from({ length: 51 }, (_, i) => testClient(app).stream({ channels: ["c"], user: `u${i}` as never })));
    await Promise.all(streams.map((s) => s.next()));
    await app.publish("c", [ops.replace({ section: "mine", id: "m" })]);
    await Promise.all(streams.map((s) => s.next()));
    await sleep();
    expect(log.some((l) => l.includes(`channel "c" seq 1 rendered 51 variants (more than 50)`))).toBe(true);
    streams.forEach((s) => s.close());
  });

  it("reports each delivery to onDelivered", async () => {
    const infos: unknown[] = [];
    const { app } = makeApp({ stream: { onDelivered: (i) => infos.push(i) } });
    const s = await testClient(app).stream({ channels: ["order/1"], ...user("u") });
    await s.next();
    await app.publish("order/1", [ops.remove("a")]);
    await s.next();
    await sleep();
    expect(infos).toEqual([expect.objectContaining({ channel: "order/1", seq: 1, renders: 1, variants: 1, subscribers: 1 })]);
    s.close();
  });
});

describe("publish", () => {
  it("warns in development about inline nodes with string props, but not tokens or update ops", async () => {
    const { app, log } = makeApp();
    await app.publish("order/1", [
      ops.insert(
        "l",
        <Stack gap="md">
          <Text text="Shipped!" variant="title" />
        </Stack>,
      ),
      ops.update("x", { props: { label: "ok" } }),
    ]);
    expect(log.filter((l) => l.startsWith("warn"))).toEqual([
      expect.stringContaining(`publish("order/1"): inline nodes go to every subscriber unchanged, but these carry string props (localized text?): Text.text`),
    ]);
    await app.publish("order/1", [ops.replace({ section: "s", id: "s", fallback: <Stack /> })]);
    expect(log.filter((l) => l.startsWith("warn"))).toHaveLength(1);
  });

  it("awaits defers when publishing, keeping section references for the subscribers", async () => {
    const backend = new MemoryBackend();
    const { app } = makeApp({ backend });
    await app.publish("order/1", [
      ops.replace(defer("x", <Text text="." />, async () => <Stack>{section("s")}</Stack>)),
      ops.insert("l", [
        defer(
          "y",
          <Text text="." />,
          () => {
            throw new Error("no");
          },
          { fallback: <Text text="fb" /> },
        ),
      ]),
      ops.replace(
        "z",
        defer("own", <Text text="." />, () => <Text text="new" />),
      ),
    ]);
    expect(JSON.parse((await backend.replay("order/1", 0))![0]!.ops)).toEqual([
      { op: "replace", id: "x", node: { type: "Stack", id: "x", children: [{ section: "s" }] } },
      { op: "insert", parent: "l", nodes: [{ type: "Text", id: "y", props: { text: "fb" } }] },
      { op: "replace", id: "z", node: { type: "Text", id: "z", props: { text: "new" } } },
    ]);
  });

  it("rejects bad channel names and non-arrays", async () => {
    const { app } = makeApp();
    await expect(app.publish("", [])).rejects.toThrow(TypeError);
    await expect(app.publish("x".repeat(257), [])).rejects.toThrow(TypeError);
    await expect(app.publish("a", {} as never)).rejects.toThrow(TypeError);
  });

  it("publish checks op shapes in development, before any subscriber renders them", async () => {
    const app = createApp({ catalog: shop, mode: "development", logger: logs().logger });
    await expect(app.publish("c", [{ op: "replace", id: "x" } as never])).rejects.toThrow(/ops\[0\]: replace needs a node/);
    await expect(app.publish("c", [{ op: "nope" } as never])).rejects.toThrow(/unknown op "nope"/);
    await expect(app.publish("c", [{ op: "update" } as never])).rejects.toThrow(/needs a string "id"/);
    expect(await app.publish("c", [ops.remove("x")])).toBe(1);
  });
});

describe("nested sections that vary on more than the outer one declares", () => {
  function nestedApp(o: { backend?: MemoryBackend; via?: "ref" | "ctx"; nested?: ("locale" | "timezone" | "user")[] } = {}) {
    const made = makeApp({ mode: "development", ...(o.backend ? { backend: o.backend } : {}) });
    const renders: string[] = [];
    made.app.section("orderStatus", {
      varies: ["locale"],
      render: async (ctx) => {
        renders.push(ctx.client.locale ?? "");
        const inner = o.via === "ctx" ? await ctx.section("greeting") : section("greeting");
        return (
          <Stack>
            <Text text={`status ${ctx.client.locale}`} />
            {inner}
          </Stack>
        );
      },
    });
    made.app.section("greeting", {
      varies: o.nested ?? ["user"],
      // Reads exactly what it declares (a development check, sections §2).
      render: (ctx) => {
        const dims = o.nested ?? ["user"];
        const who = dims.includes("user") ? (ctx.user as User).id : "";
        const zone = dims.includes("timezone") ? (ctx.client.timezone ?? "") : "";
        return <Text text={["hi", who, zone].filter(Boolean).join(" ")} />;
      },
    });
    return { ...made, renders };
  }
  const texts = (m: { ops?: unknown[] }) => (m.ops![0] as { node: { children: { props: { text: string } }[] } }).node.children.map((c) => c.props.text);
  const publish = (app: ReturnType<typeof makeApp>["app"]) => app.publish("order/1", [ops.replace({ section: "orderStatus", id: "status" })]);

  for (const via of ["ref", "ctx"] as const) {
    it(`gives each user their own render (nested ${via === "ref" ? "reference" : "ctx.section()"}), and keys later publishes by the wider variant`, async () => {
      const { app, log, renders } = nestedApp({ via });
      const a = await testClient(app).stream({ channels: ["order/1"], ...user("a"), client: { locale: "en" } });
      const b = await testClient(app).stream({ channels: ["order/1"], ...user("b"), client: { locale: "en" } });
      const c = await testClient(app).stream({ channels: ["order/1"], ...user("c"), client: { locale: "fr" } });
      await Promise.all([a.next(), b.next(), c.next()]);
      await publish(app);
      expect((await Promise.all([a.next(), b.next(), c.next()])).map(texts)).toEqual([
        ["status en", "hi a"],
        ["status en", "hi b"],
        ["status fr", "hi c"],
      ]);
      expect(renders.sort()).toEqual(["en", "en", "fr"]); // each user's group renders once
      const warns = log.filter((l) => l.includes(`section "orderStatus" declares varies ["locale"]`));
      expect(warns).toHaveLength(1);
      expect(warns[0]).toContain(`also varies on ["user"]`);
      // Learned: the next publish is keyed by locale and user up front, without re-splitting or another warning.
      renders.length = 0;
      await publish(app);
      expect((await Promise.all([a.next(), b.next(), c.next()])).map(texts).map((t) => t[1])).toEqual(["hi a", "hi b", "hi c"]);
      expect(renders.sort()).toEqual(["en", "en", "fr"]);
      expect(log.filter((l) => l.includes("declares varies"))).toHaveLength(1);
      expect(app.streamMetrics().rendersPerPublish).toMatchObject({ count: 2, sum: 6 });
      [a, b, c].forEach((s) => s.close());
    });
  }

  it("widens only as far as the nested sections vary: two time zones in one locale render twice for three users", async () => {
    const { app, renders } = nestedApp({ nested: ["timezone"] });
    const streams = await Promise.all(
      [
        ["a", "UTC"],
        ["b", "UTC"],
        ["c", "America/Toronto"],
      ].map(([id, tz]) => testClient(app).stream({ channels: ["order/1"], ...user(id!), client: { locale: "en", timezone: tz! } })),
    );
    await Promise.all(streams.map((s) => s.next()));
    await publish(app);
    expect((await Promise.all(streams.map((s) => s.next()))).map((m) => texts(m)[1])).toEqual(["hi UTC", "hi UTC", "hi America/Toronto"]);
    expect(renders).toHaveLength(2);
    streams.forEach((s) => s.close());
  });

  it("keys the shared cache by the effective variant across instances", async () => {
    const backend = new MemoryBackend();
    const keys: string[] = [];
    const expansion = backend.expansion.bind(backend);
    backend.expansion = (key, compute, opts) => (keys.push(key), expansion(key, compute, opts));
    const one = nestedApp({ backend });
    const two = nestedApp({ backend });
    const a = await testClient(one.app).stream({ channels: ["order/1"], ...user("a"), client: { locale: "en" } });
    const a2 = await testClient(two.app).stream({ channels: ["order/1"], ...user("a"), client: { locale: "en" } });
    const b = await testClient(two.app).stream({ channels: ["order/1"], ...user("b"), client: { locale: "en" } });
    await Promise.all([a.next(), a2.next(), b.next()]);
    await publish(one.app);
    const [ma, ma2, mb] = await Promise.all([a.next(), a2.next(), b.next()]);
    expect(texts(ma)[1]).toBe("hi a");
    expect(ma2).toEqual(ma);
    expect(texts(mb)[1]).toBe("hi b");
    // a's render is shared with a on the other instance through the widened key; b renders its own.
    expect(one.renders.length + two.renders.length).toBe(2);
    expect(new Set(keys)).toEqual(
      new Set([
        // The shared key (streaming A.6): compact JCS of [channel, seq, variant].
        `["order/1",1,{"catalog":"shop@15","locale":"en"}]`,
        `["order/1",1,{"catalog":"shop@15","locale":"en","user":"a"}]`,
        `["order/1",1,{"catalog":"shop@15","locale":"en","user":"b"}]`,
      ]),
    );
    [a, a2, b].forEach((s) => s.close());
  });
});
