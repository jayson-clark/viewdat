import { describe, expect, it, vi } from "vitest";
import type { Action, Document } from "@viewdat/protocol";
import type { Diagnostic, LoadResult, Transport } from "@viewdat/client";
import { createRuntime, type RuntimeOptions } from "@viewdat/client/internal";
import { memoryPersistence } from "@viewdat/client/persistence";
import { cart, catalog, clock, doc, fakeFetch, flush, host, json, setup } from "./fixtures.js";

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

describe("view loading", () => {
  it("maps HTTP errors and calls hooks", async () => {
    const onUnauthorized = vi.fn();
    const onUpgradeRequired = vi.fn();
    for (const [status, kind] of [
      [404, "not_found"],
      [401, "unauthorized"],
      [426, "upgrade_required"],
      [500, "http"],
    ] as const) {
      const { fetch } = fakeFetch(() => json({ error: { code: "x" } }, { status }));
      const client = createRuntime({
        baseUrl: "https://a",
        catalog,
        platform: "web",
        fetch,
        onUnauthorized,
        onUpgradeRequired,
        onDiagnostic: () => {},
      });
      const s = client.openView("/cart", host());
      await s.load();
      expect(s.getSnapshot().error?.kind).toBe(kind);
    }
    expect(onUnauthorized).toHaveBeenCalledOnce();
    expect(onUpgradeRequired).toHaveBeenCalledOnce();
  });

  it("retries 429/503 after Retry-After plus jitter", async () => {
    const c = clock();
    const { fetch, calls } = fakeFetch((_, n) =>
      n < 2 ? json({ error: { code: "busy" } }, { status: 503, headers: { "Retry-After": "2" } }) : json(cart({})),
    );
    const client = createRuntime({ baseUrl: "https://a", catalog, platform: "web", fetch, scheduler: c.scheduler, random: () => 0.5 });
    const s = client.openView("/cart", host());
    const loading = s.load();
    await flush();
    expect(calls).toHaveLength(1);
    await c.advance(2499); // 2000 * (1 + 0.5 * 0.5) = 2500
    expect(calls).toHaveLength(1);
    await c.advance(1);
    expect(calls).toHaveLength(2);
    await c.advance(2500);
    await loading;
    expect(s.getSnapshot().status).toBe("ready");
  });

  it("rejects documents with another major version", async () => {
    const { fetch } = fakeFetch(() => json({ ...cart({}), viewdat: "2.0" }));
    const client = createRuntime({ baseUrl: "https://a", catalog, platform: "web", fetch, onDiagnostic: () => {} });
    const s = client.openView("/cart", host());
    await s.load();
    expect(s.getSnapshot().error?.kind).toBe("invalid_document");
  });
});

describe("empty views", () => {
  const empty = (etag: string) => new Response(null, { status: 204, headers: { ETag: etag } });

  it("a 204 load is status empty; a refresh moves it to ready and back, with If-None-Match", async () => {
    let n = 0;
    const { client, calls } = setup((c) => {
      n++;
      if (n === 1) return empty('"e1"');
      if (n === 2) return json(doc("/v"), { headers: { ETag: '"d1"' } });
      return c.headers["If-None-Match"] === '"d1"' ? empty('"e2"') : json(doc("/v"));
    });
    const v = client.openView("/v", host());
    await v.load();
    expect(v.getSnapshot().status).toBe("empty");
    expect(v.getSnapshot().store!.toDocument()).toEqual({ viewdat: "1.0", path: "/v", root: null });
    v.refresh({ kind: "explicit" });
    await flush();
    expect(calls[1]!.headers["If-None-Match"]).toBe('"e1"');
    expect(v.getSnapshot().status).toBe("ready");
    v.refresh({ kind: "explicit" });
    await flush();
    expect(calls[2]!.headers["If-None-Match"]).toBe('"d1"');
    expect(v.getSnapshot().status).toBe("empty");
    expect(v.getSnapshot().store!.getRoot()).toBeNull();
    expect(v.getSnapshot().store!.getStateObject()).toEqual({});
    v.dispose();
  });

  it("an empty document keeps its state and channels, and root ops fill and empty it", async () => {
    const live = { viewdat: "1.0", path: "/v", root: null, state: { n: 1 }, channels: ["announcements"] };
    const { client } = setup(() => json(live, { headers: { ETag: '"l1"' } }));
    const v = client.openView("/v", host());
    await v.load();
    expect(v.getSnapshot().status).toBe("empty");
    expect(v.getSnapshot().store!.getSubscriptions()).toEqual(["announcements"]);
    await v.applyBatch([{ op: "root", node: { type: "Banner", id: "b", props: { text: "Sale" } } }], "channel");
    expect(v.getSnapshot().status).toBe("ready");
    expect(v.getSnapshot().store!.getNode("b")).toEqual({ type: "Banner", id: "b", props: { text: "Sale" } });
    await v.applyBatch([{ op: "root", node: null }], "channel");
    expect(v.getSnapshot().status).toBe("empty");
    expect(v.getSnapshot().store!.getStateObject()).toEqual({ n: 1 });
    v.dispose();
  });

  it("persists an empty result with its ETag and shows it offline", async () => {
    const persistence = memoryPersistence();
    const first = setup(() => empty('"e1"'), { persistence });
    const a = first.client.openView("/v", host());
    await a.load();
    await first.client.persister;
    await first.advance(600);
    await first.client.flushPersisted();
    expect(JSON.parse((await persistence.get("viewdat:default:en:/v"))!)).toEqual({
      path: "/v",
      document: null,
      etag: '"e1"',
      catalog: "shop@14",
      locale: "en",
    });
    const off = setup(() => Promise.reject(new TypeError("offline")), { persistence });
    const b = off.client.openView("/v", host());
    await b.load();
    expect(b.getSnapshot()).toMatchObject({ status: "empty", stale: true });
  });
});

describe("refresh", () => {
  it("recovery keeps bound input; server-written keys take the new values", async () => {
    let version = 1;
    const { fetch } = fakeFetch((call) =>
      call.method === "GET" ? json(cart({ promo: "", count: version++ })) : json({ ops: [{ op: "remove", id: "missing" }] }),
    );
    const client = createRuntime({ baseUrl: "https://a", catalog, platform: "web", fetch, onDiagnostic: () => {} });
    const s = client.openView("/cart", host());
    await s.load();
    const store = s.getSnapshot().store!;
    store.writeState("promo", "SAVE1");
    store.writeState("count", 99);
    await s.dispatch({ do: "server", event: "x.y" }); // invalid batch → recovery refresh
    await flush();
    expect(store.getStateObject()).toEqual({ promo: "SAVE1", count: 2 });
  });

  describe("while an event is outstanding", () => {
    const send: Action = {
      do: "server",
      event: "chat.send",
      send: ["promo"],
      pending: "sending",
      optimistic: [{ op: "setState", values: { promo: "" } }],
    };
    async function sending() {
      let answer!: (r: unknown) => void;
      const { t } = transport(
        () => ok(cart({ promo: "", count: 0, sending: false })),
        () => new Promise((r) => (answer = r)),
      );
      const { client } = make(t);
      const v = client.openView("/cart", host());
      await v.load();
      const store = v.getSnapshot().store!;
      store.writeState("promo", "Hello");
      const sent = v.dispatch(send);
      expect(store.getStateObject()).toEqual({ promo: "", count: 0, sending: true });
      const finish = async (r: unknown) => {
        answer(r);
        await sent;
      };
      return { v, store, finish };
    }
    const failed = { ok: false, status: 500 };

    it("a refresh carries the confirmed value under its preview, and its pending key until it settles", async () => {
      const { v, store, finish } = await sending();
      v.refresh({ kind: "recovery", cause: "test" });
      await flush();
      expect(store.getStateObject()).toEqual({ promo: "Hello", count: 0, sending: true });
      await finish(failed);
      expect(store.getStateObject()).toEqual({ promo: "Hello", count: 0, sending: false });
    });

    it("a refresh keeps what was typed over its preview", async () => {
      const { v, store, finish } = await sending();
      store.writeState("promo", "Next");
      v.refresh({ kind: "recovery", cause: "test" });
      await flush();
      expect(store.getState("promo")).toBe("Next");
      await finish(failed);
      expect(store.getState("promo")).toBe("Next");
    });

    it("an explicit refresh leaves its pending key true, and one after it settled doesn't", async () => {
      const { v, store, finish } = await sending();
      v.refresh({ kind: "explicit" });
      await flush();
      expect(store.getStateObject()).toEqual({ promo: "", count: 0, sending: true });
      await finish({ ok: true, ops: [] });
      v.refresh({ kind: "explicit" });
      await flush();
      expect(store.getState("sending")).toBe(false);
    });
  });

  it("explicit refresh keeps only `keep`", async () => {
    const { fetch } = fakeFetch(() => json(cart({ promo: "", count: 0 })));
    const client = createRuntime({ baseUrl: "https://a", catalog, platform: "web", fetch });
    const s = client.openView("/cart", host());
    await s.load();
    const store = s.getSnapshot().store!;
    store.writeStateValues({ promo: "typed", count: 5, other: "x" });
    await s.dispatch({ do: "refresh", keep: ["other"] });
    await flush();
    expect(store.getStateObject()).toEqual({ promo: "", count: 0, other: "x" });
  });

  it("sends If-None-Match only for an untouched view; 304 keeps it", async () => {
    const { fetch, calls } = fakeFetch((_, n) =>
      n === 0
        ? json(cart({ promo: "", count: 0 }, { options: { refreshOnFocus: true } }), { headers: { ETag: '"d-1"' } })
        : new Response(null, { status: 304 }),
    );
    const client = createRuntime({ baseUrl: "https://a", catalog, platform: "web", fetch });
    const s = client.openView("/cart", host());
    await s.load();
    s.setVisible(false);
    s.setVisible(true); // refreshOnFocus
    await flush();
    expect(calls[1]!.headers["If-None-Match"]).toBe('"d-1"');
    expect(s.getSnapshot().status).toBe("ready");

    s.getSnapshot().store!.writeState("promo", "x");
    s.setVisible(false);
    s.setVisible(true);
    await flush();
    expect(calls[2]!.headers["If-None-Match"]).toBeUndefined();
  });

  it("`within` delays a refresh randomly, or runs it when the view becomes visible", async () => {
    const c = clock();
    const { fetch, calls } = fakeFetch((call) =>
      call.method === "GET" ? json(cart({ promo: "", count: 0 })) : json({ ops: [{ op: "run", action: { do: "refresh", within: 10_000 } }] }),
    );
    const client = createRuntime({ baseUrl: "https://a", catalog, platform: "web", fetch, scheduler: c.scheduler, random: () => 0.25 });
    const s = client.openView("/cart", host());
    await s.load();
    await s.dispatch({ do: "server", event: "x.y" });
    expect(calls.filter((x) => x.method === "GET")).toHaveLength(1);
    await c.advance(2499);
    expect(calls.filter((x) => x.method === "GET")).toHaveLength(1);
    await c.advance(1);
    expect(calls.filter((x) => x.method === "GET")).toHaveLength(2);

    await s.dispatch({ do: "server", event: "x.y" });
    s.setVisible(false);
    s.setVisible(true);
    await flush();
    expect(calls.filter((x) => x.method === "GET")).toHaveLength(3);
  });

  it("a hidden view is marked stale instead of refreshing, and refreshes when visible", async () => {
    const { fetch, calls } = fakeFetch((call) => (call.method === "GET" ? json(cart({ promo: "", count: 0 })) : json({ ops: [{ op: "remove", id: "nope" }] })));
    const client = createRuntime({ baseUrl: "https://a", catalog, platform: "web", fetch, onDiagnostic: () => {} });
    const s = client.openView("/cart", host());
    await s.load();
    s.setVisible(false);
    await s.dispatch({ do: "server", event: "x.y" });
    await flush();
    expect(s.getSnapshot().stale).toBe(true);
    expect(calls.filter((x) => x.method === "GET")).toHaveLength(1);
    s.setVisible(true);
    await flush();
    expect(calls.filter((x) => x.method === "GET")).toHaveLength(2);
    expect(s.getSnapshot().stale).toBe(false);
  });
});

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

  it("a prefetched install resets `refreshing` when it aborts a refresh in flight", async () => {
    let n = 0;
    const gate: { release?: () => void } = {};
    const fetch = (async () => {
      if (n++ === 1) await new Promise<void>((r) => (gate.release = r)); // the refresh hangs
      return new Response(JSON.stringify(cart({})), { status: 200, headers: { "Content-Type": "application/vnd.viewdat+json" } });
    }) as unknown as typeof globalThis.fetch;
    const client = createRuntime({ baseUrl: "https://a", catalog, platform: "web", fetch, onDiagnostic: () => {} });
    const view = client.openView("/cart", host());
    await view.load();
    view.refresh({ kind: "explicit" });
    await new Promise((r) => setImmediate(r));
    expect(view.getSnapshot().refreshing).toBe(true);
    await client.prefetch("/cart"); // a cache hit for the next load
    void view.load(); // installs the cached copy and revalidates it
    await new Promise((r) => setImmediate(r));
    expect(n).toBe(4); // initial load, hung refresh, prefetch, revalidation (it wasn't queued behind the aborted refresh)
    expect(view.getSnapshot().refreshing).toBe(false);
    gate.release?.();
  });
});

describe("offline", () => {
  it("fails server events immediately without sending", async () => {
    let online = true;
    const { fetch, calls } = fakeFetch(() => json(cart({ promo: "", count: 0 })));
    const toasts: unknown[] = [];
    const client = createRuntime({ baseUrl: "https://a", catalog, platform: "web", fetch, online: () => online });
    const h = host();
    h.hasAppAction = () => true;
    h.runAppAction = (_n, _p, ctx) => void toasts.push(ctx.error);
    const s = client.openView("/cart", h);
    await s.load();
    online = false;
    expect(await s.dispatch({ do: "server", event: "x.y", onError: { do: "toast.show" } })).toBe("failed");
    expect(calls).toHaveLength(1);
    expect(toasts).toEqual([{ code: "offline" }]);
  });
});
