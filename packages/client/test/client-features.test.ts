import { afterEach, describe, expect, it, vi } from "vitest";
import type { Document } from "@viewdat/protocol";
import type { ClientEvent, ClientOptions, Persistence, ViewHost } from "@viewdat/client";
import { createRuntime } from "@viewdat/client/internal";
import { memoryPersistence, webStoragePersistence } from "@viewdat/client/persistence";

const catalogJson = {
  name: "shop",
  version: 14,
  minProtocol: "1.0",
  components: {
    Stack: { since: 1, props: { type: "object" }, children: true },
    Text: { since: 1, props: { type: "object" } },
  },
};

const doc = (path: string, text = "hi", extra: Partial<Document> = {}): Document => ({
  viewdat: "1.0",
  path,
  root: { type: "Stack", id: "root", children: [{ type: "Text", id: "t", props: { text } }] },
  state: { n: 1 },
  ...extra,
});

interface Call {
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: any;
}

const json = (body: unknown, init: ResponseInit = {}) =>
  new Response(JSON.stringify(body), { status: 200, ...init, headers: { "Content-Type": "application/vnd.viewdat+json", ...(init.headers ?? {}) } });

/** `client.observe` loads its chunk lazily: wait until it is attached. */
const observed = (client: { obs: unknown }) => vi.waitFor(() => expect(client.obs).not.toBeNull());

const flush = async () => {
  for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r));
};

afterEach(() => vi.unstubAllGlobals());

function env(responder: (call: Call, n: number) => Response | Promise<Response>, options: Partial<ClientOptions> = {}) {
  const calls: Call[] = [];
  const fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const call: Call = {
      method: init?.method ?? "GET",
      url: String(url),
      headers: init?.headers as Record<string, string>,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    };
    calls.push(call);
    return responder(call, calls.length - 1);
  });
  const timers: { at: number; fn: () => void }[] = [];
  let t = 0;
  const scheduler = {
    setTimeout: (fn: () => void, ms: number) => {
      const timer = { at: t + ms, fn };
      timers.push(timer);
      return timer;
    },
    clearTimeout: (h: unknown) => {
      const i = timers.indexOf(h as never);
      if (i >= 0) timers.splice(i, 1);
    },
  };
  const advance = async (ms: number) => {
    t += ms;
    for (const timer of timers.filter((x) => x.at <= t).sort((a, b) => a.at - b.at)) {
      timers.splice(timers.indexOf(timer), 1);
      timer.fn();
    }
    await flush();
  };
  const diagnostics: { code: string; message: string }[] = [];
  const client = createRuntime({
    baseUrl: "https://api.test",
    catalog: catalogJson,
    platform: "web",
    fetch: fetch as unknown as typeof fetch,
    scheduler,
    locale: () => "en",
    online: () => true,
    onDiagnostic: (d) => diagnostics.push(d),
    ...options,
  });
  return { client, calls, advance, diagnostics };
}

const host = (): ViewHost => ({ navigate: () => {}, back: () => {}, openUrl: () => {}, hasAppAction: () => false, runAppAction: () => {} });
const textOf = (s: { getSnapshot(): { store: any } }) => s.getSnapshot().store.getRoot().children[0].props.text;

describe("prefetch and the document cache", () => {
  it("a cache hit renders at once, then a 304 keeps the document", async () => {
    const { client, calls } = env((c) =>
      c.headers["If-None-Match"] === '"v1"' ? new Response(null, { status: 304 }) : json(doc("/a", "cached"), { headers: { ETag: '"v1"' } }),
    );
    await client.prefetch("/a");
    expect(calls).toHaveLength(1);

    const s = client.openView("/a", host());
    const loaded = s.load();
    // Installed synchronously: no loading state.
    expect(s.getSnapshot().status).toBe("ready");
    expect(textOf(s)).toBe("cached");
    await loaded;
    await flush();
    expect(calls).toHaveLength(2);
    expect(calls[1]!.headers["If-None-Match"]).toBe('"v1"');
    expect(s.getSnapshot()).toMatchObject({ status: "ready", stale: false, refreshing: false });
    expect(textOf(s)).toBe("cached");
  });

  it("a changed document replaces the cached one on revalidation", async () => {
    let n = 0;
    const { client } = env(() => json(doc("/a", n++ === 0 ? "old" : "new"), { headers: { ETag: `"${n}"` } }));
    await client.prefetch("/a");
    const s = client.openView("/a", host());
    await s.load();
    expect(textOf(s)).toBe("old");
    await flush();
    expect(textOf(s)).toBe("new");
    // The next open starts from the new one.
    const again = client.openView("/a", host());
    void again.load();
    expect(textOf(again)).toBe("new");
  });

  it("meta.prefetch: prefetches the hinted views a moment after the view is shown, one at a time", async () => {
    const hints = ["/b", "/home", "//evil.test/x", "/b", 7, "/c"];
    const { client, calls, advance } = env((c) => json(doc(new URL(c.url).pathname, "x", c.url.endsWith("/home") ? { meta: { prefetch: hints } } : {})));
    const s = client.openView("/home", host());
    await s.load();
    expect(calls.map((c) => new URL(c.url).pathname)).toEqual(["/home"]);
    await advance(999);
    expect(calls).toHaveLength(1);
    await advance(1);
    await flush();
    // Its own path, duplicates, and anything that isn't a view path are skipped.
    expect(calls.map((c) => new URL(c.url).pathname)).toEqual(["/home", "/b", "/c"]);
    expect(client.prefetched!.get("/b")).toBeDefined();
    expect(client.prefetched!.get("/c")).toBeDefined();
  });

  it("meta.prefetch: a hidden view waits until it is shown, a disposed one never prefetches, and saveData turns hints off", async () => {
    const respond = (c: Call) => json(doc(new URL(c.url).pathname, "x", c.url.endsWith("/home") ? { meta: { prefetch: ["/b"] } } : {}));
    const hidden = env(respond);
    const s = hidden.client.openView("/home", host());
    s.setVisible(false);
    await s.load();
    await hidden.advance(5000);
    expect(hidden.calls).toHaveLength(1);
    s.setVisible(true);
    await hidden.advance(1000);
    expect(hidden.calls.map((c) => new URL(c.url).pathname)).toEqual(["/home", "/b"]);

    const gone = env(respond);
    const g = gone.client.openView("/home", host());
    await g.load();
    g.dispose();
    await gone.advance(5000);
    expect(gone.calls).toHaveLength(1);

    vi.stubGlobal("navigator", { connection: { saveData: true } });
    const saving = env(respond);
    await saving.client.openView("/home", host()).load();
    await saving.advance(5000);
    expect(saving.calls).toHaveLength(1);
  });

  it("prefetch skips cached documents and shares in-flight loads", async () => {
    const { client, calls } = env(() => json(doc("/a")));
    await Promise.all([client.prefetch("/a"), client.prefetch("/a")]);
    await client.prefetch("/a");
    expect(calls).toHaveLength(1);
  });

  it("evicts the least recently used document", async () => {
    const { client, calls } = env((c) => json(doc(new URL(c.url).pathname)), { cache: { size: 2 } });
    await client.prefetch("/a");
    await client.prefetch("/b");
    expect(client.prefetched!.get("/a")).toBeDefined(); // touches /a, so /b is now the oldest
    await client.prefetch("/c"); // evicts /b
    expect(client.prefetched!.get("/b")).toBeUndefined();
    expect(client.prefetched!.get("/a")).toBeDefined();
    expect(client.prefetched!.get("/c")).toBeDefined();
    expect(calls).toHaveLength(3);
  });

  it("size 0 disables the cache", async () => {
    const { client, calls } = env(() => json(doc("/a")), { cache: { size: 0 } });
    await client.prefetch("/a");
    expect(calls).toHaveLength(0);
    expect(client.prefetched?.get("/a")).toBeUndefined();
  });

  it("keys by locale", async () => {
    let locale = "en";
    const { client, calls } = env(() => json(doc("/a")), { locale: () => locale });
    await client.prefetch("/a");
    locale = "fr";
    expect(client.prefetched!.get("/a")).toBeUndefined();
    await client.prefetch("/a");
    expect(calls).toHaveLength(2);
  });

  it("refreshAll clears the cache and drops prefetches that were in flight", async () => {
    const { client } = env(() => json(doc("/a")));
    await client.prefetch("/a");
    client.refreshAll("identity");
    expect(client.prefetched!.get("/a")).toBeUndefined();
    const p = client.prefetch("/b");
    client.refreshAll("identity");
    await p;
    expect(client.prefetched!.get("/b")).toBeUndefined();
  });

  it("a failed prefetch resolves and reports a diagnostic", async () => {
    const { client, diagnostics } = env(() => new Response("nope", { status: 500 }));
    await expect(client.prefetch("/a")).resolves.toBeUndefined();
    expect(diagnostics.map((d) => d.code)).toContain("prefetch_failed");
  });
});

describe("offline persistence", () => {
  const offlineDoc = (path = "/o", text = "saved") => doc(path, text, { options: { offline: true } });

  it("persists only offline documents, debounced, with the latest state", async () => {
    const persistence = memoryPersistence();
    const set = vi.spyOn(persistence, "set");
    const { client, advance } = env((c) => json(c.url.endsWith("/o") ? offlineDoc() : doc("/plain")), { persistence });
    const plain = client.openView("/plain", host());
    await plain.load();
    const s = client.openView("/o", host());
    await s.load();
    await client.persister; // the persistence chunk loads on demand
    await flush();
    await advance(499);
    expect(set).not.toHaveBeenCalled();
    s.getSnapshot().store!.writeState("n", 2);
    await advance(499);
    expect(set).not.toHaveBeenCalled(); // the change restarted the debounce
    await advance(1);
    expect(set).toHaveBeenCalledTimes(1);
    const [key, value] = set.mock.calls[0]!;
    expect(key).toBe("viewdat:default:en:/o");
    expect(JSON.parse(value).document.state).toEqual({ n: 2 });
    plain.dispose();
    s.dispose();
  });

  it("onPersist: called with each saved copy after it is written; a failure is a persist_failed diagnostic", async () => {
    const persistence = memoryPersistence();
    const seen: { path: string; text: string; stored: boolean }[] = [];
    let fail = false;
    const onPersist = async (snap: { path: string; document: Document | null }) => {
      seen.push({
        path: snap.path,
        text: (snap.document!.root as any).children[0].props.text,
        stored: (await persistence.get("viewdat:default:en:/o")) !== null,
      });
      if (fail) throw new Error("disk full");
    };
    const { client, advance, diagnostics } = env((c) => json(c.url.endsWith("/o") ? offlineDoc() : doc("/plain")), { persistence, onPersist });
    await client.openView("/plain", host()).load();
    const s = client.openView("/o", host());
    await s.load();
    await client.persister;
    await advance(500);
    expect(seen).toEqual([{ path: "/o", text: "saved", stored: true }]);
    fail = true;
    s.getSnapshot().store!.writeState("n", 2);
    await advance(500);
    expect(seen).toHaveLength(2);
    expect(diagnostics.filter((d) => d.code === "persist_failed").map((d) => d.message)).toEqual(["persistence: onPersist failed: disk full"]);
    s.dispose();
  });

  it("deletes a stale entry when the document is no longer offline, once, when watching starts", async () => {
    const persistence = memoryPersistence();
    await persistence.set("viewdat:default:en:/o", JSON.stringify({ path: "/o", document: offlineDoc(), catalog: "shop@14" }));
    const del = vi.spyOn(persistence, "delete");
    const { client } = env(() => json(doc("/o")), { persistence }); // the server no longer marks it offline
    const s = client.openView("/o", host());
    await s.load();
    await client.persister;
    await flush();
    expect(del).toHaveBeenCalledTimes(1);
    expect(await persistence.keys()).toEqual([]);
    s.getSnapshot().store!.writeState("n", 5);
    await flush();
    expect(del).toHaveBeenCalledTimes(1);
    s.dispose();
  });

  it("deletes a loaded copy saved under another catalog version", async () => {
    const persistence = memoryPersistence();
    await persistence.set("viewdat:default:en:/o", JSON.stringify({ path: "/o", document: offlineDoc(), catalog: "shop@13" }));
    const { client } = env(() => Promise.reject(new TypeError("offline")), { persistence });
    const s = client.openView("/o", host());
    await s.load();
    await client.persister;
    await flush();
    expect(s.getSnapshot().status).toBe("error");
    expect(await persistence.keys()).toEqual([]);
  });

  it('opens an offline: "first" copy at once online, then revalidates it', async () => {
    const persistence = memoryPersistence();
    const first = (text: string) => doc("/f", text, { options: { offline: "first" } });
    await persistence.set("viewdat:default:en:/f", JSON.stringify({ path: "/f", document: first("saved"), catalog: "shop@14", locale: "en" }));
    let answer!: (r: Response) => void;
    const { client, calls } = env(() => new Promise<Response>((r) => (answer = r)), { persistence });
    const s = client.openView("/f", host());
    await s.load();
    const text = () => (s.getSnapshot().store!.toDocument().root as unknown as { children: { props: { text: string } }[] }).children[0]!.props.text;
    expect(s.getSnapshot()).toMatchObject({ status: "ready", stale: false });
    expect(text()).toBe("saved");
    await flush();
    expect(calls).toHaveLength(1); // revalidating
    answer(json(first("fresh")));
    await vi.waitFor(() => expect(text()).toBe("fresh"));
    s.dispose();
  });

  it("announces one of its catalog's parts, at the version it contains, when created for that part", async () => {
    const withParts = { ...catalogJson, parts: { "acme-menu": { "5": 12, "7": 15 } } };
    const { client, calls } = env(() => json(doc("/m")), { catalog: withParts, part: "acme-menu" });
    const v = client.openView("/m", host());
    await v.load();
    expect(calls[0]!.headers["Viewdat-Catalog"]).toBe("acme-menu@5");
    v.dispose();
    expect(() => env(() => json(doc("/m")), { catalog: withParts, part: "loyalty" })).toThrow(/has no part "loyalty"/);
  });

  it("keeps the served ETag with a copy until its document changes, so revalidating can be answered 304", async () => {
    const persistence = memoryPersistence();
    const first = doc("/f", "served", { options: { offline: "first" }, state: { n: 0 } });
    const saved = async () => JSON.parse((await persistence.get("viewdat:default:en:/f"))!) as { etag?: string };
    const one = env(() => json(first, { headers: { ETag: '"v1"' } }), { persistence });
    const s = one.client.openView("/f", host());
    await s.load();
    await one.client.persister;
    await one.client.persister!.then((p) => p!.flushAll());
    expect((await saved()).etag).toBe('"v1"');

    // Opened from the copy: revalidation sends the ETag and a 304 keeps it.
    s.dispose();
    const two = env((c) => (c.headers["If-None-Match"] === '"v1"' ? new Response(null, { status: 304 }) : json(first)), { persistence });
    const t = two.client.openView("/f", host());
    await t.load();
    await vi.waitFor(() => expect(two.calls).toHaveLength(1));
    expect(two.calls[0]!.headers["If-None-Match"]).toBe('"v1"');
    await flush();
    expect(t.getSnapshot()).toMatchObject({ status: "ready", refreshing: false, refreshError: null });

    // Local state changes the document: the copy no longer matches what was served, so it loses the ETag.
    t.getSnapshot().store!.writeState("n", 1);
    await two.client.persister!.then((p) => p!.flushAll());
    expect((await saved()).etag).toBeUndefined();
    t.dispose();
  });

  it("waits for the server online when the copy is plain offline: true", async () => {
    const persistence = memoryPersistence();
    await persistence.set("viewdat:default:en:/o", JSON.stringify({ path: "/o", document: offlineDoc("/o", "saved"), catalog: "shop@14", locale: "en" }));
    const { client } = env(() => json(offlineDoc("/o", "fresh")), { persistence });
    const s = client.openView("/o", host());
    await s.load();
    expect((s.getSnapshot().store!.toDocument().root as unknown as { children: { props: { text: string } }[] }).children[0]!.props.text).toBe("fresh");
    s.dispose();
  });

  it('opens a bundled snapshot (seed): at once for "first", else only offline, and never for another catalog', async () => {
    const text = (v: { getSnapshot(): { store: { toDocument(): Document } | null } }) =>
      (v.getSnapshot().store!.toDocument().root as unknown as { children: { props: { text: string } }[] }).children[0]!.props.text;
    const seed = [
      { path: "/f", document: doc("/f", "bundled", { options: { offline: "first" as const } }), catalog: "shop@14" },
      { path: "/o", document: offlineDoc("/o", "bundled"), catalog: "shop@14", locale: "en" },
      { path: "/old", document: doc("/old", "bundled", { options: { offline: "first" as const } }), catalog: "shop@13" },
    ];
    let down = false;
    let answer!: (r: Response) => void;
    const { client, calls } = env(
      (c) => {
        if (down) throw new TypeError("offline");
        if (c.url.endsWith("/f")) return new Promise<Response>((r) => (answer = r));
        return json(doc(new URL(c.url).pathname, "server"));
      },
      { seed },
    );
    const f = client.openView("/f", host());
    await f.load();
    expect(f.getSnapshot()).toMatchObject({ status: "ready", stale: false });
    expect(text(f)).toBe("bundled");
    await flush();
    expect(calls.map((c) => new URL(c.url).pathname)).toEqual(["/f"]);
    answer(json(doc("/f", "server", { options: { offline: "first" } })));
    await vi.waitFor(() => expect(text(f)).toBe("server"));

    const o = client.openView("/o", host());
    await o.load();
    expect(text(o)).toBe("server");
    const old = client.openView("/old", host());
    await old.load();
    expect(text(old)).toBe("server");

    down = true;
    const offline = client.openView("/o", host());
    await offline.load();
    expect(offline.getSnapshot()).toMatchObject({ status: "ready", stale: true });
    expect(text(offline)).toBe("bundled");
    for (const v of [f, o, old, offline]) v.dispose();
  });

  it("drops an entry in the format before snapshots", async () => {
    const persistence = memoryPersistence();
    await persistence.set("viewdat:default:en:/o", JSON.stringify({ v: "shop@14", doc: offlineDoc() }));
    const { client } = env(() => Promise.reject(new TypeError("offline")), { persistence });
    const s = client.openView("/o", host());
    await s.load();
    await client.persister;
    await flush();
    expect(s.getSnapshot().status).toBe("error");
    expect(await persistence.keys()).toEqual([]);
  });

  it("opens a persisted snapshot offline, and writes one", async () => {
    const persistence = memoryPersistence();
    await persistence.set("viewdat:default:en:/o", JSON.stringify({ path: "/o", document: offlineDoc(), catalog: "shop@14", locale: "en" }));
    const { client } = env(() => Promise.reject(new TypeError("offline")), { persistence });
    const s = client.openView("/o", host());
    await s.load();
    await client.persister;
    await flush();
    expect(s.getSnapshot()).toMatchObject({ status: "ready", stale: true });
    s.dispose();
  });

  it("flushes a pending write when the view goes away", async () => {
    const persistence = memoryPersistence();
    const { client } = env(() => json(offlineDoc()), { persistence });
    const s = client.openView("/o", host());
    await s.load();
    await client.persister;
    await flush();
    s.dispose();
    await flush();
    expect(await persistence.keys()).toEqual(["viewdat:default:en:/o"]);
  });

  it("opens a persisted copy as stale when offline, and refreshes on reconnect", async () => {
    const persistence = memoryPersistence();
    let offline = false;
    const online = new EventTarget();
    const g = globalThis as unknown as { addEventListener: EventTarget["addEventListener"] };
    const prevAdd = g.addEventListener;
    g.addEventListener = online.addEventListener.bind(online);
    try {
      const { client } = env(
        () => {
          if (offline) throw new TypeError("Failed to fetch");
          return json(offlineDoc("/o", "fresh"));
        },
        { persistence },
      );
      const first = client.openView("/o", host());
      await first.load();
      first.dispose(); // flushes
      await flush();

      offline = true;
      const s = client.openView("/o", host());
      await s.load();
      expect(s.getSnapshot()).toMatchObject({ status: "ready", stale: true });
      expect(textOf(s)).toBe("fresh");

      offline = false;
      online.dispatchEvent(new Event("online"));
      await flush();
      expect(s.getSnapshot().stale).toBe(false);
      s.dispose();
    } finally {
      g.addEventListener = prevAdd;
    }
  });

  it("without a persisted copy an offline load still fails", async () => {
    const { client } = env(
      () => {
        throw new TypeError("Failed to fetch");
      },
      { persistence: memoryPersistence() },
    );
    const s = client.openView("/o", host());
    await s.load();
    expect(s.getSnapshot().status).toBe("error");
    expect(s.getSnapshot().error?.kind).toBe("network");
  });

  it("namespaces entries by identity and clearPersisted removes them all", async () => {
    const persistence = memoryPersistence();
    let user = "u1";
    const { client } = env(() => json(offlineDoc()), { persistence, identity: () => user });
    const a = client.openView("/o", host());
    await a.load();
    a.dispose();
    await flush();
    user = "u2";
    const b = client.openView("/o", host());
    await b.load();
    b.dispose();
    await flush();
    expect([...(await persistence.keys())].sort()).toEqual(["viewdat:u1:en:/o", "viewdat:u2:en:/o"]);
    await persistence.set("other", "kept");
    await client.clearPersisted();
    expect(await persistence.keys()).toEqual(["other"]);
  });

  it("a different user's offline copy is never shown", async () => {
    const persistence = memoryPersistence();
    let user = "u1";
    let offline = false;
    const { client } = env(
      () => {
        if (offline) throw new TypeError("down");
        return json(offlineDoc());
      },
      { persistence, identity: () => user },
    );
    const a = client.openView("/o", host());
    await a.load();
    a.dispose();
    await flush();
    user = "u2";
    offline = true;
    const b = client.openView("/o", host());
    await b.load();
    expect(b.getSnapshot().status).toBe("error");
  });

  describe("with a view on screen while the user changes", () => {
    const mounted = async () => {
      const persistence = memoryPersistence();
      const state = { user: "u1", gate: null as Promise<void> | null };
      const e = env(
        async () => {
          const text = `of ${state.user}`;
          await state.gate;
          return json(offlineDoc("/o", text));
        },
        { persistence, identity: () => state.user },
      );
      await e.client.persister;
      const view = e.client.openView("/o", host());
      const saved = async () => {
        await e.advance(500);
        const out: Record<string, string> = {};
        for (const k of await persistence.keys()) out[k] = JSON.parse((await persistence.get(k))!).document.root.children[0].props.text;
        return out;
      };
      return { ...e, state, view, saved };
    };

    it("never saves one user's view as another's, and saves the new user's", async () => {
      const { client, state, view, saved } = await mounted();
      await view.load();
      await flush(); // u1's write is waiting
      state.user = "u2";
      client.refreshAll("login");
      await flush();
      expect(await saved()).toEqual({ "viewdat:u2:en:/o": "of u2" });
    });

    it("a document requested before the change isn't saved as the new user's", async () => {
      const { client, state, view, saved } = await mounted();
      let release!: () => void;
      state.gate = new Promise((r) => (release = r));
      const loading = view.load();
      await flush();
      state.user = "u2";
      release();
      await loading;
      await flush();
      // Dropped, and loaded again for the new user, before the app even says so.
      expect(await saved()).toEqual({ "viewdat:u2:en:/o": "of u2" });
      client.refreshAll("login");
      await flush();
      expect(await saved()).toEqual({ "viewdat:u2:en:/o": "of u2" });
    });

    it("switching back while the other user's document is in flight saves neither's as the other's", async () => {
      const { client, state, view, saved } = await mounted();
      await view.load();
      expect(await saved()).toEqual({ "viewdat:u1:en:/o": "of u1" });
      let release!: () => void;
      state.gate = new Promise((r) => (release = r));
      state.user = "u2";
      client.refreshAll("login");
      await flush();
      state.user = "u1";
      release();
      await flush();
      view.dispose();
      expect(await saved()).toEqual({ "viewdat:u1:en:/o": "of u1" });
    });

    it("clearPersisted before the change sticks: the view isn't written back until it loads again", async () => {
      const { client, state, view, saved } = await mounted();
      await view.load();
      await saved();
      await client.clearPersisted();
      view.getSnapshot().store!.writeState("n", 5);
      expect(await saved()).toEqual({});
      state.user = "u2";
      client.refreshAll("login");
      await flush();
      expect(await saved()).toEqual({ "viewdat:u2:en:/o": "of u2" });
    });

    it("a 304 for the new user makes the copy theirs", async () => {
      const persistence = memoryPersistence();
      let user = "u1";
      const { client, advance } = env(
        (c) => (c.headers["If-None-Match"] ? new Response(null, { status: 304 }) : json(offlineDoc(), { headers: { ETag: '"a"' } })),
        {
          persistence,
          identity: () => user,
        },
      );
      await client.persister;
      const view = client.openView("/o", host());
      await view.load();
      await advance(500);
      user = "u2";
      client.refreshAll("login");
      await flush();
      await advance(500);
      expect([...(await persistence.keys())].sort()).toEqual(["viewdat:u1:en:/o", "viewdat:u2:en:/o"]);
    });

    it("a failed refresh for the new user doesn't leave the old one's view on screen", async () => {
      let user = "u1";
      let status = 200;
      const { client } = env(() => (status === 200 ? json(doc("/o", `of ${user}`)) : new Response("{}", { status })), { identity: () => user });
      const view = client.openView("/o", host());
      await view.load();
      status = 401;
      client.refreshAll("session"); // the same user: the view stays, stale
      await flush();
      expect(view.getSnapshot()).toMatchObject({ status: "ready", stale: true, refreshError: { status: 401 } });
      user = "anonymous";
      client.refreshAll("logout");
      await flush();
      expect(view.getSnapshot()).toMatchObject({ status: "error", store: null, stale: false, refreshing: false, error: { status: 401 } });
      status = 200;
      user = "u2";
      await view.retry();
      expect(view.getSnapshot()).toMatchObject({ status: "ready", error: null });
      expect(view.getSnapshot().store!.toDocument().root).toMatchObject({ children: [{ props: { text: "of u2" } }] });
    });

    /** A client whose documents and event answers say which user they are for; `hold` makes requests wait for `release`. */
    async function signedIn(extra: Partial<ClientOptions> = {}) {
      const st = { user: "alice", hold: false, gates: [] as (() => void)[] };
      const form = (user: string) => ({
        ...doc("/profile", `of ${user}`, { options: { offline: true }, state: { note: "" } }),
        root: {
          type: "Stack",
          id: "root",
          children: [
            { type: "Text", id: "t", props: { text: `of ${user}` } },
            { type: "TextField", id: "n", props: { value: { $state: "note" } } },
          ],
        },
      });
      const persistence = memoryPersistence();
      const fields = { TextField: { since: 1, props: { type: "object" }, bindable: ["value"] } };
      const e = env(
        async (c) => {
          const user = st.user;
          if (st.hold) await new Promise<void>((r) => st.gates.push(r));
          return c.method === "POST" ? json({ ops: [{ op: "update", id: "t", props: { text: `answer for ${user}` } }] }) : json(form(user));
        },
        {
          identity: () => st.user,
          persistence,
          catalog: { ...catalogJson, components: { ...catalogJson.components, ...fields } } as never,
          ...extra,
        },
      );
      await e.client.persister;
      const view = e.client.openView("/profile", host());
      const text = () => (view.getSnapshot().store ? textOf(view) : null);
      const release = async () => {
        st.hold = false;
        for (const g of st.gates.splice(0)) g();
        await flush();
      };
      const switchTo = async (user: string) => {
        st.user = user;
        await e.client.clearPersisted();
        e.client.refreshAll("login");
      };
      return { ...e, st, view, text, release, switchTo, persistence };
    }

    it("what one user typed isn't shown to, saved for, or sent by the next", async () => {
      const { client, view, text, advance, switchTo, persistence, calls } = await signedIn();
      await view.load();
      view.getSnapshot().store!.writeState("note", "alice's draft");
      client.refreshAll("online"); // the same user: input is kept
      await flush();
      expect(view.getSnapshot().store!.getState("note")).toBe("alice's draft");
      const lineage = view.getSnapshot().store!.lineage;
      const change = switchTo("bob");
      await flush();
      await change;
      await flush();
      expect(text()).toBe("of bob");
      expect(view.getSnapshot().store!.getState("note")).toBe("");
      // A new lineage: a renderer mounts everything anew, so no component keeps what it held.
      expect(view.getSnapshot().store!.lineage).not.toBe(lineage);
      await advance(500);
      const saved = await Promise.all([...(await persistence.keys())].map((k) => persistence.get(k)));
      expect(saved.join()).not.toContain("alice");
      void view.dispatch({ do: "server", event: "profile.save", send: ["note"] });
      await flush();
      expect(calls.at(-1)!.body.state).toEqual({ note: "" });
    });

    it("what a visitor typed before signing in is kept", async () => {
      const { view, text, st, switchTo } = await signedIn();
      st.user = "";
      await view.load();
      view.getSnapshot().store!.writeState("note", "my order");
      await switchTo("alice");
      await flush();
      expect(text()).toBe("of alice");
      expect(view.getSnapshot().store!.getState("note")).toBe("my order");
    });

    it("the old user's document is gone at once, hidden views too", async () => {
      const { view, text, st, switchTo, release } = await signedIn();
      await view.load();
      view.setVisible(false);
      st.hold = true;
      await switchTo("bob");
      expect(view.getSnapshot()).toMatchObject({ status: "loading", store: null });
      await release();
      expect(text()).toBe("of bob");
    });

    it.each(["load", "refresh"] as const)("a %s in flight for the old user doesn't show its document", async (kind) => {
      const { view, text, st, switchTo, release } = await signedIn();
      if (kind === "refresh") await view.load();
      st.hold = true;
      if (kind === "load") void view.load();
      else view.refresh({ kind: "explicit" });
      await flush();
      view.setVisible(false);
      await switchTo("bob");
      await release();
      expect(text()).toBe("of bob");
    });

    describe("while a document waits for its theme", () => {
      /** Every document names a theme; `theme()` answers the requests for it, and `answers` the later documents. */
      async function themed(extra: Partial<ClientOptions> = {}) {
        const st = { user: "alice", hold: false, themes: [] as (() => void)[], docs: [] as (() => void)[] };
        const persistence = memoryPersistence();
        const e = env(
          async (c) => {
            if (c.url.includes("/_viewdat/themes/")) {
              await new Promise<void>((r) => st.themes.push(r));
              return new Response("{}", { status: 404 });
            }
            const { user } = st;
            if (st.hold) await new Promise<void>((r) => st.docs.push(r));
            return json(doc("/a", `of ${user}`, { theme: "shop@1", options: { offline: true } }));
          },
          { identity: () => st.user, persistence, ...extra },
        );
        await e.client.persister;
        const view = e.client.openView("/a", host());
        const answer = async (list: (() => void)[]) => {
          for (const f of list.splice(0)) f();
          await flush();
        };
        return { ...e, st, view, persistence, theme: () => answer(st.themes), answers: () => answer(st.docs) };
      }
      const savedTexts = async (p: Persistence) => (await Promise.all([...(await p.keys())].map((k) => p.get(k)))).join();

      it("a user who signs in never sees it, and it isn't saved as theirs", async () => {
        const { client, view, st, advance, persistence, theme, answers } = await themed();
        void view.load();
        await flush();
        st.user = "bob";
        st.hold = true;
        client.refreshAll("login");
        await flush();
        await theme();
        expect(view.getSnapshot()).toMatchObject({ status: "loading", store: null });
        await advance(500);
        expect(await savedTexts(persistence)).not.toContain("alice");
        await answers();
        await theme();
        expect(textOf(view)).toBe("of bob");
      });

      it("it is dropped when the user changed and the app hasn't called refreshAll yet", async () => {
        const { view, st, theme } = await themed();
        void view.load();
        await flush();
        st.user = "bob";
        await theme();
        await theme();
        expect(textOf(view)).toBe("of bob");
      });

      it("a newer load() ends it", async () => {
        const { view, calls, theme } = await themed();
        const first = view.load();
        await flush();
        const second = view.load();
        await flush();
        const installed = vi.fn();
        view.subscribe(() => view.getSnapshot().store && installed(view.getSnapshot().store));
        await theme();
        await Promise.all([first, second]);
        expect(new Set(installed.mock.calls.map(([store]) => store)).size).toBe(1);
        expect(calls.filter((c) => c.url.endsWith("/a"))).toHaveLength(2);
      });

      it("a recovery that a hidden view gets meanwhile isn't lost", async () => {
        const { view, calls, theme } = await themed();
        const loaded = view.load();
        await flush();
        view.setVisible(false);
        view.refresh({ kind: "recovery", cause: "gap" });
        await theme();
        await loaded;
        expect(view.getSnapshot()).toMatchObject({ status: "ready", stale: true });
        view.setVisible(true);
        await flush();
        expect(calls.filter((c) => c.url.endsWith("/a"))).toHaveLength(2);
        expect(view.getSnapshot()).toMatchObject({ status: "ready", stale: false });
      });
    });

    it("an event the old user sent doesn't change the new user's view", async () => {
      const { view, text, st, switchTo, release } = await signedIn();
      await view.load();
      st.hold = true;
      void view.dispatch({ do: "server", event: "x.y" });
      await flush();
      st.hold = false;
      await switchTo("bob");
      await flush();
      await release();
      expect(text()).toBe("of bob");
    });

    it("a refresh that comes back after the user changed isn't kept", async () => {
      const { view, text, st, release } = await signedIn();
      await view.load();
      st.hold = true;
      view.refresh({ kind: "explicit" });
      await flush();
      st.user = "bob"; // the app hasn't called refreshAll yet
      await release();
      expect(text()).toBe("of bob");
    });

    it("a change that comes while a hidden view loads refreshes it when it is shown", async () => {
      const { client, view, st, release, calls } = await signedIn();
      st.hold = true;
      void view.load();
      await flush();
      view.setVisible(false);
      client.refreshAll("locale");
      await release();
      expect(view.getSnapshot()).toMatchObject({ status: "ready", stale: true });
      view.setVisible(true);
      await flush();
      expect(view.getSnapshot()).toMatchObject({ status: "ready", stale: false });
      expect(calls).toHaveLength(2);
    });

    it("a document prefetched for one locale isn't replaced by another's", async () => {
      let locale = "en";
      const { client } = env((c) => json(doc("/v", `in ${c.headers["Viewdat-Locale"]}`)), { locale: () => locale });
      await client.prefetch("/v");
      const view = client.openView("/v", host());
      await view.load();
      await flush();
      locale = "fr";
      await view.retry();
      expect(textOf(view)).toBe("in fr");
      locale = "en";
      expect(client.prefetched!.get("/v")!.document!.root).toMatchObject({ children: [{ props: { text: "in en" } }] });
    });

    it("a document prefetched for one user isn't opened for another", async () => {
      const { client, state } = await mounted();
      await client.prefetch("/o");
      state.user = "u2";
      expect(client.prefetched!.get("/o")).toBeUndefined();
    });
  });

  it("storage errors don't throw", async () => {
    const failing: Persistence = {
      get: async () => {
        throw new Error("blocked");
      },
      set: async () => {
        throw new Error("QuotaExceededError");
      },
      delete: async () => {
        throw new Error("blocked");
      },
      keys: async () => {
        throw new Error("blocked");
      },
    };
    const { client, diagnostics, advance } = env(() => json(offlineDoc()), { persistence: failing });
    const s = client.openView("/o", host());
    await s.load();
    await client.persister;
    await flush();
    await advance(500);
    expect(diagnostics.some((d) => d.code === "persist_failed")).toBe(true);
    await expect(client.clearPersisted()).resolves.toBeUndefined();
    s.dispose();
  });

  it("webStoragePersistence caps entries and survives blocked or full storage", async () => {
    const data = new Map<string, string>();
    const storage = {
      getItem: (k: string) => data.get(k) ?? null,
      setItem: (k: string, v: string) => void data.set(k, v),
      removeItem: (k: string) => void data.delete(k),
      key: (i: number) => [...data.keys()][i] ?? null,
      get length() {
        return data.size;
      },
    };
    vi.stubGlobal("localStorage", storage);
    const p = webStoragePersistence({ maxEntryChars: 10 });
    await p.set("a", "short");
    expect(await p.get("a")).toBe("short");
    expect(await p.keys()).toEqual(["a"]);
    await expect(p.set("b", "x".repeat(11))).rejects.toThrow(/cap/);
    await p.delete("a");
    expect(await p.get("a")).toBeNull();

    const boom = () => {
      throw new Error("SecurityError");
    };
    vi.stubGlobal("localStorage", { ...storage, getItem: boom, removeItem: boom, key: boom, length: 1 });
    const blocked = webStoragePersistence();
    expect(await blocked.get("a")).toBeNull();
    expect(await blocked.keys()).toEqual([]);
    await expect(blocked.delete("a")).resolves.toBeUndefined();
    vi.stubGlobal("localStorage", { ...storage, setItem: boom });
    const full = webStoragePersistence();
    await expect(full.set("a", "v")).rejects.toThrow();
  });
});

describe("sealed args", () => {
  it("sends sealed in place of args, unchanged, with the other fields", async () => {
    const { client, calls } = env((c) => (c.method === "GET" ? json(doc("/a")) : json({ ops: [] })));
    const s = client.openView("/a", host());
    await s.load();
    await s.dispatch({ do: "server", event: "buy", sealed: "k1.eyJhIjp7fX0.abc_-DEF", send: ["promo"], sectionId: "recs" });
    const post = calls.find((c) => c.method === "POST")!;
    expect(post.headers["Viewdat-Protocol"]).toBe("1.0");
    expect(post.body).toEqual({ event: "buy", sealed: "k1.eyJhIjp7fX0.abc_-DEF", state: { promo: null }, sectionId: "recs" });
    await s.dispatch({ do: "server", event: "plain" });
    expect(calls.at(-1)!.body).toEqual({ event: "plain" });
  });
});

describe("observe and inspect", () => {
  it("reports views, ops, state, diagnostics and requests", async () => {
    const { client } = env((c) => (c.method === "GET" ? json(doc("/a")) : json({ ops: [{ op: "update", id: "t", props: { text: "yo" } }] })));
    const events: ClientEvent[] = [];
    const off = client.observe((e) => events.push(e));
    await observed(client);
    const s = client.openView("/a", host());
    await s.load();
    s.getSnapshot().store!.writeState("n", 5);
    await s.dispatch({ do: "server", event: "go" });
    client.diagnostic({ code: "x", message: "m" }, "/a");

    const ofType = (t: string) => events.filter((e) => e.type === t);
    expect(ofType("view").map((e: any) => e.phase)).toEqual(["open", "ready"]);
    expect(ofType("request").map((e: any) => `${e.method}:${e.phase}`)).toEqual(["GET:start", "GET:end", "POST:start", "POST:end"]);
    expect((ofType("request")[1] as any).status).toBe(200);
    expect(ofType("ops").map((e: any) => [e.source, e.ok])).toContainEqual(["event", true]);
    expect(ofType("state").map((e: any) => e.keys)).toContainEqual(["n"]);
    expect(ofType("diagnostic")[0]).toMatchObject({ code: "x", path: "/a" });

    const snap = client.inspect();
    expect(snap.views).toHaveLength(1);
    expect(snap.views[0]).toMatchObject({ viewId: s.id, path: "/a", status: "ready" });
    expect(snap.views[0]!.state).toEqual({ n: 5 });
    expect(snap.views[0]!.document?.path).toBe("/a");

    off();
    const before = events.length;
    s.getSnapshot().store!.writeState("n", 9);
    s.dispose();
    expect(events).toHaveLength(before);
  });

  it("reports a rejected batch and the close phase", async () => {
    const { client } = env((c) => (c.method === "GET" ? json(doc("/a")) : json({ ops: [{ op: "remove", id: "missing" }] })));
    const events: ClientEvent[] = [];
    client.observe((e) => events.push(e));
    await observed(client);
    const s = client.openView("/a", host());
    await s.load();
    await s.dispatch({ do: "server", event: "go" });
    const bad = events.find((e) => e.type === "ops" && !e.ok) as Extract<ClientEvent, { type: "ops" }>;
    expect(bad.error?.code).toBeTruthy();
    s.dispose();
    expect(events.at(-1)).toMatchObject({ type: "view", phase: "close" });
  });

  it("builds no events and attaches no hooks without a listener", async () => {
    const { client } = env((c) => (c.method === "GET" ? json(doc("/a")) : json({ ops: [] })));
    const s = client.openView("/a", host());
    await s.load();
    expect(client.obs).toBeNull();
    expect(s.getSnapshot().store!.onState).toBeNull();
    s.getSnapshot().store!.writeState("n", 2);
    await s.dispatch({ do: "server", event: "go" });
    client.diagnostic({ code: "x", message: "m" });

    const off = client.observe(() => {});
    await observed(client);
    expect(client.obs).not.toBeNull();
    expect(s.getSnapshot().store!.onState).not.toBeNull();
    off();
    expect(client.obs).toBeNull();
    expect(s.getSnapshot().store!.onState).toBeNull();
  });

  it("a throwing observer does not break the client", async () => {
    const { client } = env(() => json(doc("/a")));
    client.observe(() => {
      throw new Error("boom");
    });
    const s = client.openView("/a", host());
    await s.load();
    expect(s.getSnapshot().status).toBe("ready");
  });
});

describe("persistence details", () => {
  const offlineDoc = (path = "/o") => doc(path, "saved", { options: { offline: true } });

  it("keys entries by locale, so another locale's copy is not shown offline", async () => {
    const persistence = memoryPersistence();
    let loc = "en";
    let down = false;
    const { client } = env(
      () => {
        if (down) throw new TypeError("down");
        return json(offlineDoc());
      },
      { persistence, locale: () => loc },
    );
    const a = client.openView("/o", host());
    await a.load();
    a.dispose();
    await flush();
    expect(await persistence.keys()).toEqual(["viewdat:default:en:/o"]);
    loc = "fr";
    down = true;
    const b = client.openView("/o", host());
    await b.load();
    expect(b.getSnapshot().status).toBe("error");
  });

  it("a mounted view never writes under another identity", async () => {
    const persistence = memoryPersistence();
    const set = vi.spyOn(persistence, "set");
    let user = "u1";
    const { client, advance } = env(() => json(offlineDoc()), { persistence, identity: () => user });
    const s = client.openView("/o", host());
    await s.load();
    await client.persister;
    await flush();
    await advance(500);
    expect(set).toHaveBeenCalledTimes(1);
    user = "u2";
    s.getSnapshot().store!.writeState("n", 7);
    await advance(500);
    expect(set).toHaveBeenCalledTimes(1);
    expect(await persistence.keys()).toEqual(["viewdat:u1:en:/o"]);
  });

  it("reports a failing write once per path until a write succeeds", async () => {
    let fail = true;
    const mem = memoryPersistence();
    const persistence: Persistence = {
      ...mem,
      set: async (k, v) => {
        if (fail) throw new Error("QuotaExceededError");
        await mem.set(k, v);
      },
    };
    const { client, diagnostics, advance } = env(() => json(offlineDoc()), { persistence });
    const s = client.openView("/o", host());
    await s.load();
    await client.persister;
    await flush();
    const count = () => diagnostics.filter((d) => d.code === "persist_failed").length;
    for (let i = 0; i < 3; i++) {
      s.getSnapshot().store!.writeState("n", i + 2);
      await advance(500);
    }
    expect(count()).toBe(1);
    fail = false;
    s.getSnapshot().store!.writeState("n", 10);
    await advance(500);
    fail = true;
    s.getSnapshot().store!.writeState("n", 11);
    await advance(500);
    expect(count()).toBe(2);
  });

  it("clearPersisted drops a write that was already underway", async () => {
    const mem = memoryPersistence();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const persistence: Persistence = { ...mem, set: async (k, v) => (await gate, mem.set(k, v)) };
    const { client, advance } = env(() => json(offlineDoc()), { persistence });
    const s = client.openView("/o", host());
    await s.load();
    await client.persister;
    await flush();
    await advance(500); // the write starts and waits on the gate
    const cleared = client.clearPersisted();
    release();
    await cleared;
    expect(await mem.keys()).toEqual([]);
  });

  it("writes pending changes when the page is hidden or goes away, and on flushPersisted", async () => {
    const handlers: Record<string, () => void> = {};
    const doc$ = { visibilityState: "visible", addEventListener: (t: string, f: () => void) => void (handlers[`doc:${t}`] = f) };
    vi.stubGlobal("addEventListener", (t: string, f: () => void) => void (handlers[t] = f));
    vi.stubGlobal("document", doc$);
    const persistence = memoryPersistence();
    const { client } = env(() => json(offlineDoc()), { persistence });
    const s = client.openView("/o", host());
    await s.load();
    await client.persister;
    await flush();
    expect(await persistence.keys()).toEqual([]); // still debouncing
    handlers["doc:visibilitychange"]!();
    await flush();
    expect(await persistence.keys()).toEqual([]); // visible: nothing
    doc$.visibilityState = "hidden";
    handlers["doc:visibilitychange"]!();
    await flush();
    expect(await persistence.keys()).toEqual(["viewdat:default:en:/o"]);

    s.getSnapshot().store!.writeState("n", 3);
    await client.flushPersisted();
    expect(JSON.parse((await persistence.get("viewdat:default:en:/o"))!).document.state).toEqual({ n: 3 });
    s.getSnapshot().store!.writeState("n", 4);
    handlers.pagehide!();
    await flush();
    expect(JSON.parse((await persistence.get("viewdat:default:en:/o"))!).document.state).toEqual({ n: 4 });
  });
});

describe("prefetch coalescing", () => {
  const gated = () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    return { gate, release };
  };

  it("opening a view during its prefetch waits for it instead of sending a second GET", async () => {
    const { gate, release } = gated();
    const { client, calls } = env(async () => (await gate, json(doc("/a"), { headers: { ETag: '"v1"' } })));
    const p = client.prefetch("/a");
    const s = client.openView("/a", host());
    const loading = s.load();
    await flush();
    expect(calls).toHaveLength(1);
    release();
    await p;
    await loading;
    await flush();
    expect(s.getSnapshot().status).toBe("ready");
    // the one extra request is the revalidation of the prefetched copy
    expect(calls).toHaveLength(2);
    expect(calls[1]!.headers["If-None-Match"]).toBe('"v1"');
  });

  it("a prefetch after refreshAll does not join the stale in-flight request", async () => {
    const { gate, release } = gated();
    const { client, calls } = env(async () => (await gate, json(doc("/a"))));
    void client.prefetch("/a");
    client.refreshAll("locale");
    void client.prefetch("/a");
    await flush();
    expect(calls).toHaveLength(2);
    release();
    await flush();
    expect(client.prefetched!.get("/a")).toBeDefined();
  });
});
