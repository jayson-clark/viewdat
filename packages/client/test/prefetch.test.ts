import { afterEach, describe, expect, it, vi } from "vitest";
import { type Call, doc, flush, host, json, setup, textOf } from "./fixtures.js";

afterEach(() => vi.unstubAllGlobals());

describe("prefetch and the document cache", () => {
  it("a cache hit renders at once, then a 304 keeps the document", async () => {
    const { client, calls } = setup((c) =>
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
    const { client } = setup(() => json(doc("/a", n++ === 0 ? "old" : "new"), { headers: { ETag: `"${n}"` } }));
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
    const { client, calls, advance } = setup((c) => json(doc(new URL(c.url).pathname, "x", c.url.endsWith("/home") ? { meta: { prefetch: hints } } : {})));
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
    const hidden = setup(respond);
    const s = hidden.client.openView("/home", host());
    s.setVisible(false);
    await s.load();
    await hidden.advance(5000);
    expect(hidden.calls).toHaveLength(1);
    s.setVisible(true);
    await hidden.advance(1000);
    expect(hidden.calls.map((c) => new URL(c.url).pathname)).toEqual(["/home", "/b"]);

    const gone = setup(respond);
    const g = gone.client.openView("/home", host());
    await g.load();
    g.dispose();
    await gone.advance(5000);
    expect(gone.calls).toHaveLength(1);

    vi.stubGlobal("navigator", { connection: { saveData: true } });
    const saving = setup(respond);
    await saving.client.openView("/home", host()).load();
    await saving.advance(5000);
    expect(saving.calls).toHaveLength(1);
  });

  it("prefetch skips cached documents and shares in-flight loads", async () => {
    const { client, calls } = setup(() => json(doc("/a")));
    await Promise.all([client.prefetch("/a"), client.prefetch("/a")]);
    await client.prefetch("/a");
    expect(calls).toHaveLength(1);
  });

  it("evicts the least recently used document", async () => {
    const { client, calls } = setup((c) => json(doc(new URL(c.url).pathname)), { cache: { size: 2 } });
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
    const { client, calls } = setup(() => json(doc("/a")), { cache: { size: 0 } });
    await client.prefetch("/a");
    expect(calls).toHaveLength(0);
    expect(client.prefetched?.get("/a")).toBeUndefined();
  });

  it("keys by locale", async () => {
    let locale = "en";
    const { client, calls } = setup(() => json(doc("/a")), { locale: () => locale });
    await client.prefetch("/a");
    locale = "fr";
    expect(client.prefetched!.get("/a")).toBeUndefined();
    await client.prefetch("/a");
    expect(calls).toHaveLength(2);
  });

  it("refreshAll clears the cache and drops prefetches that were in flight", async () => {
    const { client } = setup(() => json(doc("/a")));
    await client.prefetch("/a");
    client.refreshAll("identity");
    expect(client.prefetched!.get("/a")).toBeUndefined();
    const p = client.prefetch("/b");
    client.refreshAll("identity");
    await p;
    expect(client.prefetched!.get("/b")).toBeUndefined();
  });

  it("a failed prefetch resolves and reports a diagnostic", async () => {
    const { client, diagnostics } = setup(() => new Response("nope", { status: 500 }));
    await expect(client.prefetch("/a")).resolves.toBeUndefined();
    expect(diagnostics.map((d) => d.code)).toContain("prefetch_failed");
  });

  const gated = () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    return { gate, release };
  };

  it("opening a view during its prefetch waits for it instead of sending a second GET", async () => {
    const { gate, release } = gated();
    const { client, calls } = setup(async () => (await gate, json(doc("/a"), { headers: { ETag: '"v1"' } })));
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
    const { client, calls } = setup(async () => (await gate, json(doc("/a"))));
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
