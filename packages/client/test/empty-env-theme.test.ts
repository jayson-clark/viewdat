import { describe, expect, it, vi } from "vitest";
import type { Document } from "@viewdat/protocol";
import type { ClientOptions, ViewHost } from "@viewdat/client";
import { checkFontUrls, createRuntime, resolve } from "@viewdat/client/internal";
import { memoryPersistence } from "@viewdat/client/persistence";

const catalogJson = {
  name: "shop",
  version: 1,
  minProtocol: "1.0",
  tokens: { breakpoint: { sm: 1, md: 1, lg: 1 } },
  breakpoints: ["sm", "md", "lg"],
  $defs: { "tokens.breakpoint": { enum: ["sm", "md", "lg"] } },
  components: { Stack: { since: 1, props: { type: "object" }, children: true }, Text: { since: 1, props: { type: "object" } } },
};
const doc = (extra: Partial<Document> = {}): Document => ({
  viewdat: "1.0",
  path: "/v",
  root: { type: "Stack", id: "root", children: [{ type: "Text", id: "t", props: { text: "hi" } }] },
  state: { n: 1 },
  ...extra,
});
const json = (body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/vnd.viewdat+json", ...headers } });
const empty = (etag = '"e"') => new Response(null, { status: 204, headers: { ETag: etag } });
const host = (): ViewHost => ({ navigate: () => {}, back: () => {}, openUrl: () => {}, hasAppAction: () => false, runAppAction: () => {} });
const flush = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
};

function setup(responder: (url: string, init: RequestInit | undefined, n: number) => Response | Promise<Response>, options: Partial<ClientOptions> = {}) {
  const calls: { url: string; headers: Record<string, string> }[] = [];
  const timers: { at: number; fn: () => void }[] = [];
  let t = 0;
  const diagnostics: string[] = [];
  const client = createRuntime({
    baseUrl: "https://api.test",
    catalog: catalogJson,
    fetch: (async (url: string, init?: RequestInit) => {
      calls.push({ url: String(url), headers: init?.headers as Record<string, string> });
      return responder(String(url), init, calls.length - 1);
    }) as unknown as typeof fetch,
    scheduler: {
      setTimeout: (fn, ms) => {
        const timer = { at: t + ms, fn };
        timers.push(timer);
        return timer;
      },
      clearTimeout: (h) => void timers.splice(timers.indexOf(h as never), 1),
    },
    locale: () => "en",
    online: () => true,
    onDiagnostic: (d) => diagnostics.push(d.code),
    ...options,
  });
  const advance = async (ms: number) => {
    t += ms;
    for (const timer of timers.filter((x) => x.at <= t)) {
      timers.splice(timers.indexOf(timer), 1);
      timer.fn();
    }
    await flush();
  };
  return { client, calls, diagnostics, advance };
}

describe("empty views", () => {
  it("a 204 load is status empty; a refresh moves it to ready and back, with If-None-Match", async () => {
    let n = 0;
    const { client, calls } = setup((_u, init) => {
      const h = init?.headers as Record<string, string>;
      n++;
      if (n === 1) return empty('"e1"');
      if (n === 2) return json(doc(), { ETag: '"d1"' });
      return h["If-None-Match"] === '"d1"' ? empty('"e2"') : json(doc());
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
    const { client } = setup(() => json(live, { ETag: '"l1"' }));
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
      catalog: "shop@1",
      locale: "en",
    });
    const off = setup(() => Promise.reject(new TypeError("offline")), { persistence });
    const b = off.client.openView("/v", host());
    await b.load();
    expect(b.getSnapshot()).toMatchObject({ status: "empty", stale: true });
  });
});

describe("environment", () => {
  it("setViewport derives breakpoint and orientation; keys notify on their own", () => {
    const { client } = setup(() => empty(), { breakpoints: { sm: 0, md: 600 } });
    const bp = vi.fn();
    const scheme = vi.fn();
    client.env.subscribe(bp, "breakpoint");
    client.env.subscribe(scheme, "colorScheme");
    client.env.setViewport({ width: 700, height: 500 });
    expect(client.env.get()).toEqual({ breakpoint: "md", orientation: "landscape" });
    client.env.setViewport({ width: 800, height: 500 });
    client.env.set({ reducedMotion: true });
    expect(bp).toHaveBeenCalledTimes(1);
    expect(scheme).not.toHaveBeenCalled();
    client.env.setViewport({ width: 300, height: 500 });
    expect(client.env.get()).toMatchObject({ breakpoint: "sm", orientation: "portrait" });
  });

  it("min compares positions in the catalog's breakpoint order", () => {
    const { client } = setup(() => empty(), { breakpoints: { sm: 0, md: 600, lg: 1000 } });
    const at = (width: number) => {
      client.env.setViewport({ width, height: 500 });
      return [
        resolve({ $env: "breakpoint", min: "md" }, () => undefined, client.env.get(), client.info.breakpoints),
        resolve({ $env: "breakpoint", min: "lg", not: true }, () => undefined, client.env.get(), client.info.breakpoints),
        resolve({ $env: "breakpoint", min: "xl" }, () => undefined, client.env.get(), client.info.breakpoints),
      ];
    };
    expect(at(300)).toEqual([false, true, null]);
    expect(at(700)).toEqual([true, true, null]);
    expect(at(1200)).toEqual([true, false, null]);
  });

  it("rejects breakpoint widths that aren't the catalog's, or don't increase in its order", () => {
    expect(() => setup(() => empty(), { breakpoints: { sm: 0, md: 600, xl: 900 } })).toThrow(/"xl" is not a breakpoint/);
    expect(() => setup(() => empty(), { breakpoints: { sm: 0, md: 600, lg: 500 } })).toThrow(/"lg" \(500px\) must be wider than "md"/);
  });
});

describe("themes", () => {
  const theme = { tokens: { tone: { primary: "#111" } }, fonts: { f: { family: "F", files: { "400": "https://cdn.test/f.woff2" } } } };

  it("waits for the document's theme, shares one fetch, and exposes view.theme", async () => {
    const { client, calls } = setup((url) => (url.includes("/_viewdat/themes/") ? Response.json(theme) : json(doc({ theme: "brand@7" }))));
    const a = client.openView("/v", host());
    const b = client.openView("/v", host());
    await Promise.all([a.load(), b.load()]);
    expect(calls.filter((c) => c.url.includes("themes"))).toHaveLength(1);
    expect(calls.find((c) => c.url.includes("themes"))!.url).toBe("https://api.test/_viewdat/themes/brand%407");
    expect(a.theme).toEqual({ id: "brand@7", resource: theme });
    expect(a.getSnapshot().status).toBe("ready");
  });

  it("renders after 2 s without the theme, switches when it arrives, and a theme op switches", async () => {
    let release!: (r: Response) => void;
    const { client, advance } = setup((url) =>
      url.includes("brand@8") || url.includes("brand%408")
        ? Response.json(theme)
        : url.includes("themes")
          ? new Promise<Response>((r) => (release = r))
          : json(doc({ theme: "brand@7" })),
    );
    const v = client.openView("/v", host());
    const loading = v.load();
    await flush();
    expect(v.getSnapshot().status).toBe("loading");
    await advance(2000);
    await loading;
    expect(v.getSnapshot()).toMatchObject({ status: "ready", theme: null });
    release(Response.json(theme));
    await flush();
    expect(v.theme?.id).toBe("brand@7");
    await v.applyBatch([{ op: "theme", theme: "brand@8" }], "event");
    await flush();
    expect(v.theme?.id).toBe("brand@8");
    await v.applyBatch([{ op: "theme", theme: null }], "event");
    expect(v.theme).toBeNull();
  });

  it("reports theme_failed, does not cache the failure, and uses the client default theme", async () => {
    let fail = true;
    const { client, diagnostics } = setup(
      (url) => (url.includes("themes") ? (fail ? new Response("{}", { status: 404 }) : Response.json(theme)) : json(doc())),
      {
        theme: "base",
      },
    );
    const v = client.openView("/v", host());
    await v.load();
    await flush();
    expect(diagnostics).toContain("theme_failed");
    expect(v.theme).toBeNull();
    fail = false;
    expect(await client.themes.load("base")).toEqual(theme);
  });

  it("persists themes", async () => {
    const persistence = memoryPersistence();
    const a = setup((url) => (url.includes("themes") ? Response.json(theme) : json(doc({ theme: "t1" }))), { persistence });
    await a.client.openView("/v", host()).load();
    await a.client.persister;
    await flush();
    const b = setup(() => Promise.reject(new TypeError("offline")), { persistence });
    expect(await b.client.themes.load("t1")).toEqual(theme);
  });

  it("checkFontUrls keeps allowed files and reports url_blocked", () => {
    const seen: string[] = [];
    const fonts = checkFontUrls(
      {
        fonts: {
          a: { family: "A", files: { "400": "https://ok.test/a", "700": "https://bad.test/a" } },
          b: { family: "B", files: { "400": "https://bad.test/b" } },
        },
      },
      (u) => u.startsWith("https://ok."),
      (d) => seen.push(d.code),
    );
    expect(fonts).toEqual({ a: { family: "A", files: { "400": "https://ok.test/a" } } });
    expect(seen).toEqual(["url_blocked", "url_blocked"]);
  });
});
