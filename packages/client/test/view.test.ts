import { describe, expect, it, vi } from "vitest";
import type { Document } from "@viewdat/protocol";
import type { ViewHost } from "@viewdat/client";
import { ViewStore, createRuntime } from "@viewdat/client/internal";

const catalogJson = {
  name: "shop",
  version: 14,
  minProtocol: "1.0",
  components: {
    Stack: { since: 1, props: { type: "object" }, children: true },
    TextField: { since: 1, props: { type: "object" }, bindable: ["value"] },
    Text: { since: 1, props: { type: "object" } },
  },
};

const doc = (state: Record<string, any>, extra: Partial<Document> = {}): Document => ({
  viewdat: "1.0",
  path: "/cart",
  root: {
    type: "Stack",
    id: "root",
    children: [
      { type: "TextField", props: { value: { $state: "promo" } } },
      { type: "Text", id: "count", props: { text: { $state: "count" } } },
    ],
  },
  state,
  ...extra,
});

interface Call {
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: any;
}

function fakeFetch(responder: (call: Call, n: number) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fn = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const call: Call = {
      method: init?.method ?? "GET",
      url: String(url),
      headers: init?.headers as Record<string, string>,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    };
    calls.push(call);
    return responder(call, calls.length - 1);
  });
  return { fetch: fn as unknown as typeof fetch, calls };
}

const json = (body: unknown, init: ResponseInit = {}) =>
  new Response(JSON.stringify(body), { status: 200, ...init, headers: { "Content-Type": "application/vnd.viewdat+json", ...(init.headers ?? {}) } });

const host = (): ViewHost & { navigated: any[] } => {
  const navigated: any[] = [];
  return {
    navigated,
    navigate: (r) => void navigated.push(r),
    back: () => {},
    openUrl: () => {},
    hasAppAction: () => false,
    runAppAction: () => {},
  };
};

/** A manually advanced clock. */
function clock() {
  let t = 0;
  const timers: { at: number; fn: () => void }[] = [];
  return {
    scheduler: {
      setTimeout: (fn: () => void, ms: number) => {
        const timer = { at: t + ms, fn };
        timers.push(timer);
        return timer;
      },
      clearTimeout: (h: unknown) => {
        const i = timers.indexOf(h as never);
        if (i >= 0) timers.splice(i, 1);
      },
    },
    async advance(ms: number) {
      t += ms;
      for (const timer of timers.filter((x) => x.at <= t).sort((a, b) => a.at - b.at)) {
        timers.splice(timers.indexOf(timer), 1);
        timer.fn();
        await new Promise((r) => setImmediate(r));
      }
      await new Promise((r) => setImmediate(r));
    },
  };
}

const flush = async () => {
  for (let i = 0; i < 4; i++) await new Promise((r) => setImmediate(r));
};

describe("HTTP transport", () => {
  it("sends identity headers on loads and events, and posts events to the view path", async () => {
    const { fetch, calls } = fakeFetch((call) => (call.method === "GET" ? json(doc({ promo: "", count: 1 })) : json({ ops: [] })));
    const client = createRuntime({
      baseUrl: "https://api.test/ui/",
      catalog: catalogJson,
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
    const { fetch, calls } = fakeFetch(() => json(doc({})));
    const client = createRuntime({ baseUrl: "https://api.test", catalog: catalogJson, fetch, onDiagnostic: () => {} });
    await client.openView("/cart", host()).load();
    expect(calls[0]!.headers["Viewdat-Platform"]).toBe("web");
  });

  it("rejects payloads over the size limit", async () => {
    const { fetch } = fakeFetch(() => json({ ...doc({}), meta: { blob: "x".repeat(2 * 1024 * 1024) } }));
    const client = createRuntime({ baseUrl: "https://api.test", catalog: catalogJson, platform: "web", fetch, onDiagnostic: () => {} });
    const view = client.openView("/cart", host());
    await view.load();
    expect(view.getSnapshot()).toMatchObject({ status: "error", error: { kind: "invalid_document" } });
  });
});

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
        catalog: catalogJson,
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
    const { fetch, calls } = fakeFetch((_, n) => (n < 2 ? json({ error: { code: "busy" } }, { status: 503, headers: { "Retry-After": "2" } }) : json(doc({}))));
    const client = createRuntime({ baseUrl: "https://a", catalog: catalogJson, platform: "web", fetch, scheduler: c.scheduler, random: () => 0.5 });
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
    const { fetch } = fakeFetch(() => json({ ...doc({}), viewdat: "2.0" }));
    const client = createRuntime({ baseUrl: "https://a", catalog: catalogJson, platform: "web", fetch, onDiagnostic: () => {} });
    const s = client.openView("/cart", host());
    await s.load();
    expect(s.getSnapshot().error?.kind).toBe("invalid_document");
  });
});

describe("refresh", () => {
  it("recovery keeps bound input; server-written keys take the new values", async () => {
    let version = 1;
    const { fetch } = fakeFetch((call) =>
      call.method === "GET" ? json(doc({ promo: "", count: version++ })) : json({ ops: [{ op: "remove", id: "missing" }] }),
    );
    const client = createRuntime({ baseUrl: "https://a", catalog: catalogJson, platform: "web", fetch, onDiagnostic: () => {} });
    const s = client.openView("/cart", host());
    await s.load();
    const store = s.getSnapshot().store!;
    store.writeState("promo", "SAVE1");
    store.writeState("count", 99);
    await s.dispatch({ do: "server", event: "x.y" }); // invalid batch → recovery refresh
    await flush();
    expect(store.getStateObject()).toEqual({ promo: "SAVE1", count: 2 });
  });

  it("explicit refresh keeps only `keep`", async () => {
    const { fetch } = fakeFetch(() => json(doc({ promo: "", count: 0 })));
    const client = createRuntime({ baseUrl: "https://a", catalog: catalogJson, platform: "web", fetch });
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
      n === 0 ? json(doc({ promo: "", count: 0 }, { options: { refreshOnFocus: true } }), { headers: { ETag: '"d-1"' } }) : new Response(null, { status: 304 }),
    );
    const client = createRuntime({ baseUrl: "https://a", catalog: catalogJson, platform: "web", fetch });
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
      call.method === "GET" ? json(doc({ promo: "", count: 0 })) : json({ ops: [{ op: "run", action: { do: "refresh", within: 10_000 } }] }),
    );
    const client = createRuntime({ baseUrl: "https://a", catalog: catalogJson, platform: "web", fetch, scheduler: c.scheduler, random: () => 0.25 });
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
    const { fetch, calls } = fakeFetch((call) => (call.method === "GET" ? json(doc({ promo: "", count: 0 })) : json({ ops: [{ op: "remove", id: "nope" }] })));
    const client = createRuntime({ baseUrl: "https://a", catalog: catalogJson, platform: "web", fetch, onDiagnostic: () => {} });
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

describe("offline", () => {
  it("fails server events immediately without sending", async () => {
    let online = true;
    const { fetch, calls } = fakeFetch(() => json(doc({ promo: "", count: 0 })));
    const toasts: unknown[] = [];
    const client = createRuntime({ baseUrl: "https://a", catalog: catalogJson, platform: "web", fetch, online: () => online });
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

describe("listener isolation", () => {
  it("a throwing store listener is reported and doesn't keep the others from running", () => {
    const diags: string[] = [];
    const store = new ViewStore(
      { viewdat: "1.0", path: "/a", root: { type: "Stack", id: "root", children: [{ type: "Text", id: "t" }] }, state: { k: 1 } },
      { onDiagnostic: (d) => diags.push(d.code) },
    );
    const seen: string[] = [];
    store.subscribeState("k", () => {
      throw new Error("boom");
    });
    store.subscribeState("k", () => seen.push("state"));
    store.subscribe(() => seen.push("commit"));
    store.writeState("k", 2);
    expect(seen).toEqual(["state", "commit"]);
    expect(diags).toEqual(["listener_error"]);
    store.apply([{ op: "setState", values: { k: 3 } }]);
    expect(seen).toEqual(["state", "commit", "state", "commit"]);
  });

  it("a prefetched install resets `refreshing` when it aborts a refresh in flight", async () => {
    let n = 0;
    const gate: { release?: () => void } = {};
    const fetch = (async () => {
      if (n++ === 1) await new Promise<void>((r) => (gate.release = r)); // the refresh hangs
      return new Response(JSON.stringify(doc({})), { status: 200, headers: { "Content-Type": "application/vnd.viewdat+json" } });
    }) as unknown as typeof globalThis.fetch;
    const client = createRuntime({ baseUrl: "https://a", catalog: catalogJson, platform: "web", fetch, onDiagnostic: () => {} });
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
