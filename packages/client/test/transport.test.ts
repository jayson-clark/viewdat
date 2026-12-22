import { describe, expect, it, vi } from "vitest";
import type { ClientOptions, Diagnostic } from "@viewdat/client";
import { DEFAULT_LIMITS, createRuntime, ndjsonLines, parseRetryAfter, utf8Length } from "@viewdat/client/internal";
import { cart, catalog, doc, fakeFetch, flush, host, json, setup } from "./fixtures.js";

describe("HTTP transport", () => {
  it("sends identity headers on loads and events, and posts events to the view path", async () => {
    const { fetch, calls } = fakeFetch((call) => (call.method === "GET" ? json(cart({ promo: "", count: 1 })) : json({ ops: [] })));
    const client = createRuntime({
      baseUrl: "https://api.test/ui/",
      catalog,
      platform: "ios",
      appVersion: "3.2.1",
      locale: () => "fr-CA",
      timezone: () => "America/Toronto",
      headers: async () => ({ Authorization: "Bearer t" }),
      fetch,
    });
    const view = client.openView("/cart", host());
    await view.load();
    expect(view.getSnapshot().status).toBe("ready");
    await view.dispatch({ do: "server", event: "cart.apply", args: { code: { $state: "promo" } }, send: ["promo"] });

    expect(calls[0]!.url).toBe("https://api.test/ui/cart");
    expect(calls[0]!.headers).toMatchObject({
      Accept: "application/vnd.viewdat+json",
      "Viewdat-Protocol": "1.0",
      "Viewdat-Catalog": "shop@14",
      "Viewdat-Platform": "ios",
      "Viewdat-App-Version": "3.2.1",
      "Viewdat-Locale": "fr-CA",
      "Viewdat-Timezone": "America/Toronto",
      Authorization: "Bearer t",
    });
    expect(calls[1]!.method).toBe("POST");
    expect(calls[1]!.url).toBe("https://api.test/ui/cart");
    expect(calls[1]!.headers["Viewdat-Idempotency-Key"]).toMatch(/^[0-9a-f-]{36}$/);
    expect(calls[1]!.body).toEqual({ event: "cart.apply", args: { code: "" }, state: { promo: "" } });
  });

  it("sends Viewdat-Platform: web when no platform is given", async () => {
    const { fetch, calls } = fakeFetch(() => json(cart({})));
    const client = createRuntime({ baseUrl: "https://api.test", catalog, fetch, onDiagnostic: () => {} });
    await client.openView("/cart", host()).load();
    expect(calls[0]!.headers["Viewdat-Platform"]).toBe("web");
  });

  it("rejects payloads over the size limit", async () => {
    const { fetch } = fakeFetch(() => json({ ...cart({}), meta: { blob: "x".repeat(2 * 1024 * 1024) } }));
    const client = createRuntime({ baseUrl: "https://api.test", catalog, platform: "web", fetch, onDiagnostic: () => {} });
    const view = client.openView("/cart", host());
    await view.load();
    expect(view.getSnapshot()).toMatchObject({ status: "error", error: { kind: "invalid_document" } });
  });

  it("announces one of its catalog's parts, at the version it contains, when created for that part", async () => {
    const withParts = { ...catalog, parts: { "acme-menu": { "5": 12, "7": 15 } } };
    const { client, calls } = setup(() => json(doc("/m")), { catalog: withParts, part: "acme-menu" });
    const v = client.openView("/m", host());
    await v.load();
    expect(calls[0]!.headers["Viewdat-Catalog"]).toBe("acme-menu@5");
    v.dispose();
    expect(() => setup(() => json(doc("/m")), { catalog: withParts, part: "loyalty" })).toThrow(/has no part "loyalty"/);
  });
});

describe("the platform default", () => {
  const options = (extra: Partial<ClientOptions> = {}): ClientOptions =>
    ({ baseUrl: "http://x", catalog, fetch: async () => new Response("{}"), ...extra }) as ClientOptions;

  it("warns in development when the core client runs on React Native without a platform", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubGlobal("navigator", { product: "ReactNative", languages: ["en"] });
    try {
      createRuntime(options());
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("@viewdat/react-native"));
      warn.mockClear();
      createRuntime(options({ platform: "ios" }));
      expect(warn).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
      warn.mockRestore();
    }
  });

  it("is quiet on the web", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    createRuntime(options());
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe("Retry-After", () => {
  it("is clamped to 30 s", () => {
    expect(parseRetryAfter("5")).toBe(5000);
    expect(parseRetryAfter("86400")).toBe(30_000);
    expect(parseRetryAfter(new Date(Date.now() + 3_600_000).toUTCString())).toBe(30_000);
    expect(parseRetryAfter("-3")).toBe(0);
    expect(parseRetryAfter("soon")).toBeUndefined();
    expect(parseRetryAfter("")).toBeUndefined();
  });
});

describe("the request timeout", () => {
  it("fails a page load or event without a response, even when the headers never arrive, and aborts the request", async () => {
    const signals: AbortSignal[] = [];
    const make = (headers?: () => Promise<Record<string, string>>) =>
      createRuntime({
        baseUrl: "https://a",
        catalog,
        platform: "web",
        timeout: 20,
        ...(headers ? { headers } : {}),
        fetch: ((_url: string, init: RequestInit) => {
          signals.push(init.signal!);
          return new Promise(() => {});
        }) as typeof fetch,
        onDiagnostic: () => {},
      });
    const view = make().openView("/cart", host());
    await view.load();
    expect(view.getSnapshot()).toMatchObject({ status: "error", error: { kind: "network", message: "no response within 0.02 s" } });
    const event = make().transport.sendEvent("/cart", { event: "x" }, { signal: new AbortController().signal });
    expect(await event).toMatchObject({ ok: false, status: 0, error: { code: "network" } });
    expect(signals.map((s) => s.aborted)).toEqual([true, true]);
    const stuck = make(() => new Promise(() => {})).transport.sendEvent("/cart", { event: "x" }, { signal: new AbortController().signal });
    expect(await stuck).toMatchObject({ ok: false, error: { code: "network" } });
  });
});

describe("payload limits", () => {
  const body = (text: string, headers: Record<string, string> = {}) =>
    new Response(text, { status: 200, headers: { "Content-Type": "application/vnd.viewdat+json", ...headers } });

  it("are configurable through limits.payloadBytes, and a declared Content-Length over it isn't read", async () => {
    const big = JSON.stringify({ ...cart(), meta: { blob: "x".repeat(5000) } });
    const res = body(big, { "Content-Length": String(big.length) });
    const read = vi.spyOn(res, "arrayBuffer");
    const client = createRuntime({
      baseUrl: "https://a",
      catalog,
      platform: "web",
      fetch: (async () => res) as typeof fetch,
      limits: { payloadBytes: 4096 },
      onDiagnostic: () => {},
    });
    expect(client.limits.payloadBytes).toBe(4096);
    const s = client.openView("/cart", host());
    await s.load();
    expect(s.getSnapshot()).toMatchObject({ status: "error", error: { kind: "invalid_document", code: "limit_exceeded" } });
    expect(read).not.toHaveBeenCalled();
  });

  it("stops reading a streamed body as soon as it passes the limit", async () => {
    let pulled = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(ctl) {
        pulled++;
        ctl.enqueue(new Uint8Array(1024).fill(32));
        if (pulled > 1000) ctl.close();
      },
    });
    const fetchFn = (async () => new Response(stream, { status: 200 })) as typeof fetch;
    const client = createRuntime({
      baseUrl: "https://a",
      catalog,
      platform: "web",
      fetch: fetchFn,
      limits: { payloadBytes: 8 * 1024 },
      onDiagnostic: () => {},
    });
    const s = client.openView("/cart", host());
    await s.load();
    expect(s.getSnapshot().error).toMatchObject({ code: "limit_exceeded" });
    expect(pulled).toBeLessThan(20);
  });

  it("an event response over the limit reports limit_exceeded and refreshes (protocol §11)", async () => {
    const calls: string[] = [];
    const fetchFn = (async (_url: string, init?: RequestInit) => {
      calls.push(init?.method ?? "GET");
      if (init?.method === "POST") return body(JSON.stringify({ ops: [{ op: "meta", values: { x: "y".repeat(5000) } }] }));
      return body(JSON.stringify(cart()));
    }) as typeof fetch;
    const diags: Diagnostic[] = [];
    const errors: unknown[] = [];
    const h = host();
    h.hasAppAction = () => true;
    h.runAppAction = (_n, _p, ctx) => void errors.push(ctx.error);
    const client = createRuntime({
      baseUrl: "https://a",
      catalog,
      platform: "web",
      fetch: fetchFn,
      limits: { payloadBytes: 4096 },
      onDiagnostic: (d) => diags.push(d),
    });
    const s = client.openView("/cart", h);
    await s.load();
    expect(await s.dispatch({ do: "server", event: "x.y", onError: { do: "toast.show" } })).toBe("failed");
    await flush();
    expect(errors).toEqual([{ code: "limit_exceeded" }]);
    expect(diags.map((d) => d.code)).toContain("limit_exceeded");
    expect(calls).toEqual(["GET", "POST", "GET"]);
  });

  it("the NDJSON size check is linear however the stream is chunked", async () => {
    async function* chunks() {
      yield '{"s":"';
      for (let i = 0; i < 12_000; i++) yield "x".repeat(50);
      yield '"}\n';
    }
    const t = performance.now();
    const lines = [];
    for await (const l of ndjsonLines(chunks(), 1024 * 1024)) lines.push(l);
    expect(lines).toHaveLength(1);
    expect(lines[0]!.ok).toBe(true);
    expect(performance.now() - t).toBeLessThan(1500);
  });

  it("DEFAULT_LIMITS is frozen", () => {
    expect(Object.isFrozen(DEFAULT_LIMITS)).toBe(true);
    expect(DEFAULT_LIMITS.payloadBytes).toBe(1024 * 1024);
  });
});

describe("utf8Length", () => {
  it("matches TextEncoder, including lone surrogates", () => {
    for (const s of ["", "abc", "é", "€", "😀", "a😀b", "\ud800", "\udc00x", "\ud800a", "a\udc00\ud800", "日本語"]) {
      expect(utf8Length(s), JSON.stringify(s)).toBe(new TextEncoder().encode(s).length);
    }
  });
  it("stops counting once past max", () => {
    expect(utf8Length("é".repeat(100), 10)).toBeGreaterThan(10);
  });
});
