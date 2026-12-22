import { describe, expect, it, vi } from "vitest";
import type { Document, Op } from "@viewdat/protocol";
import type { ClientOptions, Diagnostic, LoadResult, UrlAllowList, Transport } from "@viewdat/client";
import {
  DEFAULT_LIMITS,
  Dispatcher,
  createRuntime,
  type RuntimeOptions,
  ViewStore,
  isExternalUrl,
  isViewPath,
  ndjsonLines,
  parseRetryAfter,
  urlMatches,
  utf8Length,
} from "@viewdat/client/internal";
import { cart, catalog, clock, dispatchHost, flush, host, json, setup } from "./fixtures.js";

type Answer = LoadResult | Promise<LoadResult>;
/** A transport whose loads are answered by `answer` (in call order); events answer with `event`. */
function transport(answer: (n: number, signal?: AbortSignal) => Answer, event?: () => any) {
  const loads: { signal?: AbortSignal }[] = [];
  const t: Transport = {
    loadDocument: (_path, opts) => {
      loads.push({ signal: opts.signal });
      return Promise.resolve(answer(loads.length - 1, opts.signal));
    },
    sendEvent: async () => (event ? event() : { ok: true, ops: [] }),
  };
  return { t, loads };
}
const ok = (d: Document = cart()): LoadResult => ({ kind: "document", document: structuredClone(d) });

function make(t: Transport, options: Partial<RuntimeOptions> = {}) {
  const diags: Diagnostic[] = [];
  const client = createRuntime({
    baseUrl: "https://api.test/ui",
    catalog,
    platform: "web",
    transport: t,
    onDiagnostic: (d) => diags.push(d),
    ...options,
  });
  return { client, diags };
}

describe("refresh failures", () => {
  it("keep a ready view and its input, report refreshError + stale, and retry() re-runs the refresh", async () => {
    let fail = true;
    const { t, loads } = transport((n) => (n === 0 ? ok() : fail ? { kind: "network", message: "offline" } : ok(cart({ promo: "", count: 7 }))));
    const { client, diags } = make(t);
    const s = client.openView("/cart", host());
    await s.load();
    const store = s.getSnapshot().store!;
    store.writeState("promo", "typed");
    s.refresh({ kind: "recovery", cause: "conflict" });
    await flush();
    expect(s.getSnapshot()).toMatchObject({ status: "ready", store, error: null, stale: true, refreshing: false, refreshError: { kind: "network" } });
    expect(store.getState("promo")).toBe("typed");
    expect(diags.map((d) => d.code)).toContain("refresh_failed");

    fail = false;
    await s.retry();
    expect(loads).toHaveLength(3);
    expect(s.getSnapshot()).toMatchObject({ status: "ready", store, stale: false, refreshError: null });
    expect(store.getStateObject()).toEqual({ promo: "typed", count: 7 });
  });

  it("an explicit refresh that failed keeps its `keep` when retried on becoming visible", async () => {
    let fail = true;
    const { t } = transport((n) => (n === 0 ? ok() : fail ? { kind: "error", status: 500 } : ok(cart({ promo: "", count: 1 }))));
    const { client } = make(t);
    const s = client.openView("/cart", host());
    await s.load();
    const store = s.getSnapshot().store!;
    store.writeStateValues({ draft: "keep me", promo: "x" });
    await s.dispatch({ do: "refresh", keep: ["draft"] });
    await flush();
    expect(s.getSnapshot().refreshError).toMatchObject({ kind: "http", status: 500 });
    fail = false;
    s.setVisible(false);
    s.setVisible(true);
    await flush();
    expect(store.getStateObject()).toEqual({ draft: "keep me", promo: "", count: 1 });
  });

  it("an invalid refreshed document keeps the view too", async () => {
    const { t } = transport((n) => (n === 0 ? ok() : ok({ ...cart(), viewdat: "9.0" })));
    const { client } = make(t);
    const s = client.openView("/cart", host());
    await s.load();
    s.refresh({ kind: "explicit" });
    await flush();
    expect(s.getSnapshot()).toMatchObject({ status: "ready", refreshError: { kind: "invalid_document", code: "unsupported_version" } });
  });

  it("a view with nothing to show still fails to the error view, and retry() loads it", async () => {
    const { t } = transport((n) => (n === 0 ? { kind: "network", message: "down" } : ok()));
    const { client } = make(t);
    const s = client.openView("/cart", host());
    await s.load();
    expect(s.getSnapshot()).toMatchObject({ status: "error", error: { kind: "network" } });
    await s.retry();
    expect(s.getSnapshot().status).toBe("ready");
  });
});

describe("load and refresh races", () => {
  it("dispose during an overload wait cancels the wait and its timer", async () => {
    const c = clock();
    const { t, loads } = transport(() => ({ kind: "error", status: 503, retryAfterMs: 5000 }));
    const { client } = make(t, { scheduler: c.scheduler });
    const s = client.openView("/cart", host());
    const loading = s.load();
    await flush();
    expect(c.timers.length).toBe(1);
    s.dispose();
    await loading;
    expect(c.timers.length).toBe(0);
    expect(loads).toHaveLength(1);
  });

  it("dispose during a load aborts the request and installs nothing", async () => {
    let release!: (r: LoadResult) => void;
    const { t, loads } = transport(() => new Promise((r) => (release = r)));
    const { client } = make(t);
    const s = client.openView("/cart", host());
    const loading = s.load();
    s.dispose();
    expect(loads[0]!.signal!.aborted).toBe(true);
    release(ok());
    await loading;
    expect(s.getSnapshot()).toMatchObject({ status: "loading", store: null });
  });

  it("a second load() aborts the first; only the latest document is installed", async () => {
    const pending: ((r: LoadResult) => void)[] = [];
    const { t, loads } = transport(() => new Promise((r) => pending.push(r)));
    const { client } = make(t);
    const s = client.openView("/cart", host());
    const first = s.load();
    const second = s.load();
    expect(loads[0]!.signal!.aborted).toBe(true);
    pending[1]!(ok(cart({ count: 2 })));
    pending[0]!(ok(cart({ count: 1 })));
    await Promise.all([first, second]);
    expect(s.getSnapshot().store!.getState("count")).toBe(2);
  });

  it("an immediate refresh absorbs a scheduled `within` one (and its keep)", async () => {
    const c = clock();
    let n = 0;
    const { t, loads } = transport(() => ok(cart({ promo: "", count: n++ })));
    const { client } = make(t, { scheduler: c.scheduler, random: () => 0.5 });
    const s = client.openView("/cart", host());
    await s.load();
    const store = s.getSnapshot().store!;
    store.writeStateValues({ a: "A", b: "B" });
    s.refresh({ kind: "explicit", keep: ["a"], within: 10_000 });
    s.refresh({ kind: "explicit", keep: ["b"] });
    await flush();
    expect(loads).toHaveLength(2);
    expect(c.timers.length).toBe(0);
    expect(store.getStateObject()).toEqual({ promo: "", count: 1, a: "A", b: "B" });
    await c.advance(10_000);
    expect(loads).toHaveLength(2);
  });

  it("refreshes queued behind one in flight are merged, so a queued keep isn't overwritten", async () => {
    let release!: (r: LoadResult) => void;
    const { t, loads } = transport((n) => (n === 0 ? ok() : new Promise((r) => (release = r))));
    const { client } = make(t);
    const s = client.openView("/cart", host());
    await s.load();
    const store = s.getSnapshot().store!;
    store.writeStateValues({ promo: "typed", draft: "d" });
    s.refresh({ kind: "explicit", keep: ["draft", "promo"] });
    s.refresh({ kind: "explicit", keep: ["draft"] });
    s.refresh({ kind: "recovery", cause: "again" }); // used to replace the queued explicit refresh
    release(ok());
    await flush();
    expect(loads).toHaveLength(3);
    release(ok(cart({ promo: "", count: 5 })));
    await flush();
    // The queued `keep` survives the later recovery, which still keeps the bound `promo`.
    expect(store.getStateObject()).toEqual({ promo: "typed", draft: "d", count: 5 });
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

describe("the event queue", () => {
  const make = (sent: string[], hang: Promise<void>, respond: (event: string) => any) => {
    const store = new ViewStore(cart({ busy: false }));
    const d = new Dispatcher(store, {
      transport: {
        sendEvent: async (_p, req) => {
          sent.push(`${req.event} ${JSON.stringify(req.args ?? {})}`);
          return respond(req.event);
        },
      },
      host: dispatchHost({ navigate: () => hang }),
    });
    return { store, d };
  };

  it("doesn't wait for an earlier event's side effects, and neither does its pending key", async () => {
    const sent: string[] = [];
    const { store, d } = make(sent, new Promise(() => {}), () => ({ ok: true, ops: [{ op: "run", action: { do: "navigate", to: "/x" } }] }));
    void d.dispatch({ do: "server", event: "e", args: { n: 1 }, pending: "busy" });
    void d.dispatch({ do: "server", event: "e", args: { n: 2 } });
    await flush();
    expect(sent).toEqual(['e {"n":1}', 'e {"n":2}']);
    expect(store.getState("busy")).toBe(false);
  });

  it("an onError that sends the same event behind a queued one doesn't deadlock", async () => {
    const sent: string[] = [];
    let n = 0;
    const { d } = make(sent, Promise.resolve(), () => (n++ === 0 ? { ok: false, status: 500 } : { ok: true, ops: [] }));
    const first = d.dispatch({ do: "server", event: "e", args: { n: 1 }, onError: { do: "server", event: "e", args: { retry: 1 } } });
    const second = d.dispatch({ do: "server", event: "e", args: { n: 2 } });
    expect(await Promise.all([first, second])).toEqual(["failed", "ok"]);
    expect(sent).toEqual(['e {"n":1}', 'e {"n":2}', 'e {"retry":1}']);
  });
});

describe("actions around a navigation, and once", () => {
  const make = () => {
    const ran: string[] = [];
    const store = new ViewStore(cart({}));
    const d: Dispatcher = new Dispatcher(store, {
      transport: {
        sendEvent: async (_p, req) => {
          ran.push(`event ${req.event}`);
          return { ok: true, ops: [] };
        },
      },
      host: dispatchHost({
        navigate: () => d.dispose(), // the view goes away
        runAppAction: (n, params) => void ran.push(`${n} ${JSON.stringify(params)}`),
      }),
    });
    return { ran, store, d };
  };
  const toast = (text: string) => ({ do: "toast.show", text });

  it("the rest of a batch or sequence runs after a navigate closed the view, except server events", async () => {
    const a = make();
    await a.d.applyBatch(
      [
        { op: "run", action: { do: "navigate", to: "/done" } },
        { op: "run", action: toast("Saved") },
      ],
      "event",
    );
    expect(a.ran).toEqual(['toast.show {"text":"Saved"}']);
    const b = make();
    const steps = [{ do: "navigate", to: "/done" }, toast("Saved"), { do: "server", event: "late" }];
    expect(await b.d.dispatch({ do: "sequence", actions: steps } as never)).toBe("cancelled");
    expect(b.ran).toEqual(['toast.show {"text":"Saved"}']);
    expect(await b.d.dispatch(toast("later"))).toBe("cancelled");
  });

  it("once counts each action of an event on its own", async () => {
    const { d, ran, store } = make();
    const origin = { node: store.getRoot()!, event: "appear" };
    const actions = [
      { ...toast("a"), once: true },
      { ...toast("b"), once: true },
    ];
    for (let i = 0; i < 2; i++) await d.dispatch({ do: "sequence", actions } as never, origin);
    expect(ran).toEqual(['toast.show {"text":"a"}', 'toast.show {"text":"b"}']);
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

describe("__proto__ keys stay data", () => {
  it("in state, props, slots, setState, and refresh carry-over", async () => {
    const parsed = JSON.parse(
      '{"viewdat":"1.0","path":"/p","root":{"type":"Stack","id":"r","props":{"__proto__":{"polluted":1}},"slots":{"__proto__":[{"type":"Text"}]}},"state":{"__proto__":{"polluted":1},"a":1}}',
    ) as Document;
    const store = new ViewStore(parsed);
    expect(Object.keys(store.getStateObject())).toEqual(["__proto__", "a"]);
    const root = store.getRoot()!;
    expect(Object.getPrototypeOf(root.props)).toBe(Object.prototype);
    expect((root.props as any).polluted).toBeUndefined();
    expect(Object.getPrototypeOf(root.slots)).toBe(Object.prototype);

    const r = store.apply(JSON.parse('[{"op":"update","id":"r","props":{"__proto__":{"evil":true}}}]'));
    expect(r.ok).toBe(true);
    expect((store.getRoot()!.props as any).evil).toBeUndefined();

    const log: string[] = [];
    const d = new Dispatcher(store, {
      transport: { sendEvent: async () => ({ ok: true, ops: [] }) },
      host: dispatchHost({ runAppAction: (_n, p) => void log.push(Object.keys(p).join()) }),
    });
    await d.dispatch(JSON.parse('{"do":"setState","values":{"__proto__":{"x":1},"b":2}}'));
    expect(store.getState("x")).toBeUndefined();
    expect(store.getState("b")).toBe(2);
    await d.dispatch(JSON.parse('{"do":"a.b","__proto__":{"y":1}}'));
    expect(log).toEqual(["__proto__"]);
    expect(({} as any).polluted ?? ({} as any).evil ?? ({} as any).x ?? ({} as any).y).toBeUndefined();
  });
});

describe("Dispatcher", () => {
  it("prunes concurrency scopes when they go idle", async () => {
    const store = new ViewStore(cart());
    const d = new Dispatcher(store, {
      transport: { sendEvent: async () => ({ ok: true, ops: [] }) },
      host: dispatchHost(),
    });
    for (let i = 0; i < 50; i++) await d.dispatch({ do: "server", event: "e", concurrencyKey: `k${i}` });
    expect((d as unknown as { scopes: Map<string, unknown> }).scopes.size).toBe(0);
    expect("setStore" in d).toBe(false);
  });
});

describe("URL allowlist", () => {
  const open = (options: Partial<ClientOptions> = {}, onEvent: Op[] = []) => {
    const { client, diagnostics } = setup((c) => json(c.method === "GET" ? cart() : { ops: onEvent }), options);
    const h = host();
    const s = client.openView("/cart", h);
    return { client, diagnostics, h, s };
  };

  it("allows https, mailto, and tel by default, and http on localhost outside production", async () => {
    const { client } = open();
    for (const u of ["https://example.com/x", "mailto:a@b.c", "tel:+15551234", "http://localhost:5173/x", "http://127.0.0.1/"])
      expect(client.allowsUrl(u), u).toBe(true);
    for (const u of [
      "javascript:alert(1)",
      " javascript:alert(1)",
      "java\tscript:alert(1)",
      "data:text/html,<script>",
      "http://example.com",
      "file:///etc/passwd",
      "vbscript:x",
    ]) {
      expect(client.allowsUrl(u), u).toBe(false);
    }
    // Relative and protocol-relative URLs resolve against baseUrl.
    expect(client.allowsUrl("/help")).toBe(true);
    expect(client.allowsUrl("//cdn.example.com/a")).toBe(true);
  });

  it("blocks openUrl and external navigate centrally, with url_blocked, failing the action", async () => {
    const { s, h, diagnostics } = open();
    await s.load();
    expect(await s.dispatch({ do: "openUrl", url: "javascript:alert(1)" })).toBe("failed");
    expect(await s.dispatch({ do: "navigate", to: "data:text/html,x" })).toBe("failed");
    expect(
      await s.dispatch({
        do: "sequence",
        actions: [
          { do: "openUrl", url: "javascript:x" },
          { do: "openUrl", url: "https://ok.test" },
        ],
      }),
    ).toBe("failed");
    expect(h.opened).toEqual([]);
    expect(h.navigated).toEqual([]);
    expect(diagnostics.filter((d) => d.code === "url_blocked")).toHaveLength(2);
    expect(diagnostics.some((d) => d.code === "action_failed")).toBe(false);
    // In-app paths and allowed URLs go through.
    expect(await s.dispatch({ do: "navigate", to: "/products/1" })).toBe("ok");
    expect(await s.dispatch({ do: "openUrl", url: "mailto:x@y.z" })).toBe("ok");
    expect(h.navigated).toEqual(["/products/1"]);
    expect(h.opened).toEqual(["mailto:x@y.z"]);
  });

  it("rejects navigate to an external URL, dispatched here and run by a server (in-app only)", async () => {
    const { h, s, diagnostics } = open({}, [{ op: "run", action: { do: "navigate", to: "javascript:alert(1)" } }]);
    await s.load();
    await s.dispatch({ do: "server", event: "x" });
    expect(h.navigated).toEqual([]);
    expect(diagnostics.map((d) => d.code)).toContain("invalid_action");
    const local = open();
    await local.s.load();
    expect(await local.s.dispatch({ do: "navigate", to: "//evil.test" })).toBe("failed");
    expect(local.diagnostics.map((d) => d.code)).toContain("invalid_action");
    expect(local.h.navigated).toEqual([]);
  });

  it("takes a list of schemes and URL prefixes, or a function", () => {
    const list = open({ allowUrls: ["https://docs.example.com/guide", "myapp:"] }).client;
    expect(list.allowsUrl("https://docs.example.com/guide/a")).toBe(true);
    expect(list.allowsUrl("https://docs.example.com/guide")).toBe(true);
    expect(list.allowsUrl("https://docs.example.com/guidebook")).toBe(false);
    expect(list.allowsUrl("https://docs.example.com.evil.test/guide/a")).toBe(false);
    expect(list.allowsUrl("myapp://open")).toBe(true);
    expect(list.allowsUrl("https://example.com")).toBe(false);
    const fn = open({ allowUrls: (u) => u.hostname.endsWith(".example.com") }).client;
    expect(fn.allowsUrl("https://a.example.com")).toBe(true);
    expect(fn.allowsUrl("https://example.org")).toBe(false);
  });

  it("refuses a scheme URL that fails to parse instead of resolving it against baseUrl (RN URL polyfill)", () => {
    const RealURL = globalThis.URL;
    class ThrowingURL extends RealURL {
      constructor(u: string | URL, b?: string | URL) {
        if (typeof u === "string" && /^javascript:/i.test(u)) throw new TypeError("Invalid URL");
        super(u, b);
      }
    }
    vi.stubGlobal("URL", ThrowingURL);
    try {
      const { client } = open();
      expect(client.allowsUrl("javascript:void(0)#x")).toBe(false);
      expect(client.allowsUrl(" JavaScript:void(0)")).toBe(false);
      expect(client.allowsUrl("/help")).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  describe("React Native's URL", () => {
    /** The getters of React Native's own `URL` (Libraries/Blob/URL.js), which keeps the string as it is. */
    class NativeURL {
      constructor(readonly href: string) {
        if (!/^[a-z][a-z0-9+.-]*:/i.test(href)) throw new TypeError("Invalid URL");
      }
      get protocol() {
        return `${/^([a-zA-Z][a-zA-Z\d+\-.]*):/.exec(this.href)?.[1] ?? ""}:`;
      }
      get hostname() {
        return /^https?:\/\/(?:[^@]+@)?([^:/?#]+)/.exec(this.href)?.[1] ?? "";
      }
      get port() {
        return /:(\d+)(?=[/?#]|$)/.exec(this.href)?.[1] ?? "";
      }
      get pathname() {
        return /https?:\/\/[^/]+(\/[^?#]*)?/.exec(this.href)?.[1] || "/";
      }
    }
    const matches = (raw: string, allow: UrlAllowList) =>
      [URL, NativeURL].map((U) => {
        vi.stubGlobal("URL", U);
        try {
          return urlMatches(new URL(raw), allow);
        } finally {
          vi.unstubAllGlobals();
        }
      });

    it("can't be made to read another host, port or path than the browser that opens the URL", () => {
      const site = ["https://www.example.com/docs", "https://api.example.com:8443"];
      for (const u of [
        "https://evil.test/@www.example.com/docs",
        "https://evil.test/docs?@www.example.com/docs",
        "https://evil.test#@www.example.com/docs",
        "https://evil.test\\@www.example.com/docs",
        "https://www.example.com@evil.test/docs",
        "https://www.example.com:x@evil.test/docs",
        "https://www.example.com/docs/../admin",
        "https://www.example.com/docs/%2e%2E/admin",
        "https://www.example.com?/docs",
        "https://api.example.com/x:8443",
        "http://www.example.com/docs",
      ]) {
        expect(matches(u, site), u).toEqual([false, false]);
      }
      const byHost = (u: URL) => u.hostname === "www.example.com" || u.hostname.endsWith(".example.com");
      for (const u of ["https://evil.test/@www.example.com/", "https://evil.test\\@www.example.com/", "https://evil.test?@a.example.com"])
        expect(matches(u, byHost), u).toEqual([false, false]);
      expect(matches("https://www.example.com?/docs/", (u) => u.pathname.startsWith("/docs/"))).toEqual([false, false]);
    });

    it("still allows what the list names", () => {
      const allow = ["https://www.example.com/docs", "https://api.example.com:8443", "myapp:", "other://settings/a"];
      for (const u of [
        "https://www.example.com/docs",
        "https://WWW.example.com:443/docs/a?next=/../x#@y",
        "https://api.example.com:8443",
        "https://api.example.com:8443/a@b",
        "myapp://open",
        "other://settings/a/b",
      ]) {
        expect(matches(u, allow), u).toEqual([true, true]);
      }
      expect(matches("other://elsewhere/a", allow)).toEqual([false, false]);
      expect(matches("https://www.example.com/a", (u) => u.hostname === "www.example.com")).toEqual([true, true]);
      expect(matches("https://www.example.com", (u) => u.hostname === "www.example.com")).toEqual([true, true]);
      expect(matches("mailto:a@b.test", (u) => u.protocol === "mailto:")).toEqual([true, true]);
    });
  });

  it("isViewPath refuses what browsers read as another host", () => {
    for (const p of ["/", "/a?b=//c", "/a//b", "/a\\b"]) expect(isViewPath(p), p).toBe(true);
    for (const p of ["//x", "/\\x", "/\t/x", "/\n\\x", "/a\u0000", "", "a", 1]) expect(isViewPath(p), String(p)).toBe(false);
  });

  it("with no baseUrl, a path never names another server", async () => {
    for (const baseUrl of ["", "/"]) {
      const t = createRuntime({ baseUrl, catalog }).transport as unknown as { url(path: string): string };
      expect(t.url("/a")).toBe("/a");
      for (const p of ["//evil.test/x", "/\\evil.test/x", "/\t/evil.test/x"]) {
        const u = new URL(t.url(p), "https://shop.test/page");
        expect([u.origin, u.pathname], p).toEqual(["https://shop.test", "//evil.test/x"]);
      }
    }
  });

  it("isExternalUrl matches what navigation adapters open externally", () => {
    for (const u of ["https://x", "mailto:a", "//host/x", "\\\\host", " javascript:x", "\tjavascript:x"]) expect(isExternalUrl(u), u).toBe(true);
    for (const u of ["/a", "a/b", "?q=1", "#top"]) expect(isExternalUrl(u), u).toBe(false);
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
