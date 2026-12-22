import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { get as httpGet } from "node:http";
import { createGunzip, constants as zc } from "node:zlib";
import { components, createApp, defer } from "@viewdat/server";
import { toNodeListener } from "@viewdat/server/node";
import { shop } from "./shop.js";

let server: Server | undefined;
afterEach(() => new Promise<void>((done) => (server ? server.close(() => done()) : done())));

/** Serves `handler` on a free port; `before` runs on each request first, like upstream middleware. */
async function listen(
  handler: (r: Request) => Promise<Response>,
  opts?: Parameters<typeof toNodeListener>[1],
  before?: (res: import("node:http").ServerResponse) => void,
) {
  const listener = toNodeListener(handler, opts);
  server = createServer((req, res) => {
    before?.(res);
    void listener(req, res);
  });
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
}

describe("toNodeListener", () => {
  it("passes method, URL, headers, and body through, and writes the response", async () => {
    let seen: { method: string; url: string; auth: string | null; body: string } | undefined;
    const base = await listen(async (r) => {
      seen = { method: r.method, url: r.url, auth: r.headers.get("authorization"), body: await r.text() };
      return new Response("ok!", { status: 201, headers: { "X-A": "1" } });
    });
    const res = await fetch(`${base}/cart?x=1`, { method: "POST", headers: { Authorization: "Bearer u1" }, body: '{"event":"e"}' });
    expect(res.status).toBe(201);
    expect(res.headers.get("x-a")).toBe("1");
    expect(await res.text()).toBe("ok!");
    expect(seen).toMatchObject({ method: "POST", auth: "Bearer u1", body: '{"event":"e"}' });
    expect(seen!.url).toMatch(/\/cart\?x=1$/);
  });

  it("answers 413 past maxBodyBytes without calling the handler", async () => {
    let called = false;
    const base = await listen(async () => ((called = true), new Response("")), { maxBodyBytes: 10 });
    const res = await fetch(`${base}/`, { method: "POST", body: "x".repeat(11) });
    expect(res.status).toBe(413);
    expect((await res.json()).error.code).toBe("payload_too_large");
    expect(called).toBe(false);
  });

  it("gives its own refusals (400, 413) the app's CORS headers", async () => {
    const app = createApp({ catalog: shop, mode: "production", cors: { origins: ["https://app.example"] }, maxBodyBytes: 10 });
    const listener = toNodeListener(app);
    server = createServer((req, res) => void listener(req, res));
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const big = await fetch(`${url}/`, { method: "POST", headers: { Origin: "https://app.example" }, body: "x".repeat(11) });
    expect(big.status).toBe(413);
    expect(big.headers.get("access-control-allow-origin")).toBe("https://app.example");
    expect(big.headers.get("vary")).toContain("Origin");
    // An unlisted origin gets Vary but no allow header.
    const other = await fetch(`${url}/`, { method: "POST", headers: { Origin: "https://evil.example" }, body: "x".repeat(11) });
    expect(other.status).toBe(413);
    expect(other.headers.get("access-control-allow-origin")).toBeNull();
    expect(other.headers.get("vary")).toContain("Origin");
    // A malformed Host: 400, with the headers too.
    const bad = await new Promise<import("node:http").IncomingMessage>((resolve) => {
      const port = (server!.address() as AddressInfo).port;
      httpGet({ host: "127.0.0.1", port, path: "/", headers: { Host: "a b", Origin: "https://app.example" } }, resolve);
    });
    expect(bad.statusCode).toBe(400);
    expect(bad.headers["access-control-allow-origin"]).toBe("https://app.example");
    bad.resume();
  });

  it("appends Vary to one set upstream, and keeps multiple Set-Cookie headers apart", async () => {
    const headers = new Headers({ Vary: "Accept-Encoding" });
    headers.append("Set-Cookie", "a=1; Path=/");
    headers.append("Set-Cookie", "b=2, c; Path=/");
    const base = await listen(
      async () => new Response(null, { status: 204, headers }),
      undefined,
      (res) => res.setHeader("Vary", "Origin"),
    );
    const res = await fetch(`${base}/`);
    expect(res.headers.get("vary")).toBe("Origin, Accept-Encoding");
    expect(res.headers.getSetCookie()).toEqual(["a=1; Path=/", "b=2, c; Path=/"]);
  });

  it("aborts the request's signal when the client goes away, and not after a whole response", async () => {
    const signals: AbortSignal[] = [];
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const base = await listen(async (r) => {
      signals.push(r.signal);
      if (r.url.endsWith("/slow")) await held;
      return new Response("ok");
    });
    expect(await (await fetch(`${base}/`, { headers: { Connection: "close" } })).text()).toBe("ok");
    const ac = new AbortController();
    const slow = fetch(`${base}/slow`, { signal: ac.signal }).catch(() => "gone");
    while (signals.length < 2) await new Promise((r) => setTimeout(r, 5));
    const aborted = new Promise((r) => signals[1]!.addEventListener("abort", r));
    ac.abort();
    expect(await slow).toBe("gone");
    await aborted; // while the handler still runs
    release();
    expect(signals[0]!.aborted).toBe(false);
  });

  it("answers 500 when the handler throws", async () => {
    const base = await listen(
      async () => {
        throw new Error("boom");
      },
      { onError: () => {} },
    );
    const res = await fetch(`${base}/`);
    expect(res.status).toBe(500);
    expect((await res.json()).error.code).toBe("internal");
  });
});

describe("toNodeListener streaming", () => {
  async function streamingApp(stream: Parameters<typeof createApp>[0]["stream"] = {}) {
    const app = createApp({ catalog: shop, mode: "production", logger: { warn: () => {}, error: () => {} }, stream });
    app.channel("c/:id", () => true);
    const base = await listen(app.fetch);
    return { app, base };
  }

  const until = async (cond: () => boolean, ms = 2000) => {
    const end = Date.now() + ms;
    while (!cond()) {
      if (Date.now() > end) throw new Error("timed out");
      await new Promise((r) => setTimeout(r, 5));
    }
  };

  it("streams SSE over a real socket and cleans up when the client disconnects", async () => {
    const { app, base } = await streamingApp();
    const ac = new AbortController();
    const res = await fetch(`${base}/_viewdat/stream?channels=c%2F1`, {
      headers: { Accept: "text/event-stream", "Accept-Encoding": "identity" },
      signal: ac.signal,
    });
    expect(res.headers.get("content-type")).toBe("text/event-stream");
    const reader = res.body!.getReader();
    let text = "";
    const read = async (n: number) => {
      while (text.split("\n\n").length - 1 < n) text += new TextDecoder().decode((await reader.read()).value);
    };
    await read(2);
    expect(text).toContain(`data: {"channel":"c/1","seq":0,"ops":[]}\n\n`);
    expect(app.streamMetrics().connections).toBe(1);
    await app.publish("c/1", [{ op: "remove", id: "x" }]);
    await read(3);
    expect(text.endsWith(`data: {"channel":"c/1","seq":1,"ops":[{"op":"remove","id":"x"}]}\n\n`)).toBe(true);
    ac.abort();
    await until(() => app.streamMetrics().connections === 0);
    expect(app.streamMetrics().channels).toBe(0);
  });

  it("streams gzip-compressed SSE, each message decodable as it arrives", async () => {
    const { app, base } = await streamingApp();
    const chunks: Buffer[] = [];
    const req = httpGet(`${base}/_viewdat/stream?channels=c%2F1`, { headers: { Accept: "text/event-stream", "Accept-Encoding": "gzip" } });
    const res = await new Promise<import("node:http").IncomingMessage>((r) => req.on("response", r));
    expect(res.headers["content-encoding"]).toBe("gzip");
    const gunzip = createGunzip({ finishFlush: zc.Z_SYNC_FLUSH });
    let text = "";
    gunzip.on("data", (c: Buffer) => (text += c.toString()));
    res.on("data", (c: Buffer) => (chunks.push(c), gunzip.write(c)));
    await until(() => text.includes(`"seq":0`));
    await app.publish("c/1", [{ op: "remove", id: "y" }]);
    await until(() => text.includes(`"seq":1`));
    req.destroy();
    await until(() => app.streamMetrics().connections === 0);
  });

  it("streams NDJSON lines as each deferred part completes", async () => {
    const app = createApp({ catalog: shop, mode: "production" });
    const { Stack, Text } = components(shop);
    let release!: () => void;
    const later = new Promise<void>((r) => (release = r));
    app.view("/", () => ({ root: Stack({ id: "root", children: [defer("a", Text({ text: "." }), async () => (await later, Text({ text: "A" })))] }) }));
    const base = await listen(app.fetch);
    const res = await fetch(`${base}/`, { headers: { Accept: "application/vnd.viewdat+ndjson" } });
    expect(res.headers.get("content-type")).toBe("application/vnd.viewdat+ndjson");
    const reader = res.body!.getReader();
    let text = "";
    while (!text.includes("\n")) text += new TextDecoder().decode((await reader.read()).value);
    expect(JSON.parse(text.split("\n")[0]!).deferred).toEqual(["a"]);
    release();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      text += new TextDecoder().decode(value);
    }
    expect(text.split("\n")).toEqual([expect.any(String), `{"ops":[{"op":"replace","id":"a","node":{"type":"Text","id":"a","props":{"text":"A"}}}]}`, ""]);
  });

  it("lets a slow client read a large last part to the end", async () => {
    const app = createApp({ catalog: shop, mode: "production", compress: false });
    const { Stack, Text } = components(shop);
    const text = "x".repeat(20_000_000); // more than the sockets hold
    app.view("/", () => ({ root: Stack({ id: "root", children: [defer("a", Text({ text: "." }), async () => Text({ text }))] }) }));
    const base = await listen(app.fetch);
    const req = httpGet(`${base}/`, { headers: { Accept: "application/vnd.viewdat+ndjson" } });
    const res = await new Promise<import("node:http").IncomingMessage>((r) => req.on("response", r));
    res.pause();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await new Promise<void>((r) => setImmediate(r));
      for (let i = 0; i < 20; i++) {
        await vi.advanceTimersByTimeAsync(5000);
        await new Promise<void>((r) => setImmediate(r));
      }
    } finally {
      vi.useRealTimers();
    }
    let got = 0;
    for await (const chunk of res) got += (chunk as Buffer).length;
    expect(got).toBeGreaterThan(text.length);
    expect(res.complete).toBe(true);
  });

  it("applies backpressure: a client that stops reading is eventually disconnected", async () => {
    const { app, base } = await streamingApp({ maxBufferedBytes: 64 * 1024 });
    const req = httpGet(`${base}/_viewdat/stream?channels=c%2F1`, { headers: { Accept: "text/event-stream" } });
    const res = await new Promise<import("node:http").IncomingMessage>((r) => req.on("response", r));
    res.pause();
    const big = "x".repeat(64 * 1024);
    for (let i = 0; i < 200 && app.streamMetrics().connections > 0; i++) {
      await app.publish("c/1", [{ op: "update", id: "x", props: { big } }]);
      await new Promise((r) => setTimeout(r, 1));
    }
    await until(() => app.streamMetrics().connections === 0);
    expect(app.streamMetrics().slowClosed).toBe(1);
    req.destroy();
  });
});
