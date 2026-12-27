// What the client's tests share: a catalog and documents, a host, a clock, and a client over a fake `fetch`.
import { expect, vi } from "vitest";
import type { Document } from "@viewdat/protocol";
import type { ClientOptions, ViewHost } from "@viewdat/client";
import { createRuntime, type DispatchHost } from "@viewdat/client/internal";

export const catalog = {
  name: "shop",
  version: 14,
  minProtocol: "1.0",
  components: {
    Stack: { since: 1, props: { type: "object" }, children: true },
    TextField: { since: 1, props: { type: "object" }, bindable: ["value"] },
    Text: { since: 1, props: { type: "object" } },
  },
};

/** A view with one text. */
export const doc = (path: string, text = "hi", extra: Partial<Document> = {}): Document => ({
  viewdat: "1.0",
  path,
  root: { type: "Stack", id: "root", children: [{ type: "Text", id: "t", props: { text } }] },
  state: { n: 1 },
  ...extra,
});

/** The text a view of `doc` shows. */
export const textOf = (s: { getSnapshot(): { store: any } }) => s.getSnapshot().store.getRoot().children[0].props.text;

/** A view with a field bound to `promo` and a text that reads `count`. */
export const cart = (state: Record<string, unknown> = { promo: "", count: 0 }, extra: Partial<Document> = {}): Document => ({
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
  state: state as Document["state"],
  ...extra,
});

/** A Viewdat response. */
export const json = (body: unknown, init: ResponseInit = {}) =>
  new Response(JSON.stringify(body), { status: 200, ...init, headers: { "Content-Type": "application/vnd.viewdat+json", ...(init.headers ?? {}) } });

/** Lets promises and what follows them run. */
export const flush = async (turns = 10) => {
  for (let i = 0; i < turns; i++) await new Promise((r) => setImmediate(r));
};

/** A host that records the URLs it opened and the paths it navigated to. */
export const host = (): ViewHost & { opened: string[]; navigated: string[] } => {
  const opened: string[] = [];
  const navigated: string[] = [];
  return {
    opened,
    navigated,
    navigate: (r) => void navigated.push(r.to),
    back: () => {},
    openUrl: (u) => void opened.push(u),
    hasAppAction: () => false,
    runAppAction: () => {},
  };
};

/** A dispatcher's host that does nothing, except for `parts`. */
export const dispatchHost = (parts: Partial<DispatchHost> = {}): DispatchHost => ({
  navigate: () => {},
  back: () => {},
  openUrl: () => {},
  refresh: () => {},
  hasAppAction: () => true,
  runAppAction: () => {},
  isOnline: () => true,
  diagnostic: () => {},
  ...parts,
});

/** A manually advanced clock. */
export function clock() {
  let t = 0;
  const timers: { at: number; ms: number; fn: () => void }[] = [];
  return {
    timers,
    scheduler: {
      setTimeout: (fn: () => void, ms: number) => {
        const timer = { at: t + ms, ms, fn };
        timers.push(timer);
        return timer;
      },
      clearTimeout: (h: unknown) => {
        const i = timers.indexOf(h as never);
        if (i >= 0) timers.splice(i, 1);
      },
    },
    async advance(ms: number) {
      const end = t + ms;
      for (;;) {
        await flush();
        const due = timers.filter((x) => x.at <= end).sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        timers.splice(timers.indexOf(due), 1);
        t = Math.max(t, due.at);
        due.fn();
      }
      t = end;
      await flush();
    },
  };
}

export interface Call {
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: any;
}

/** A `fetch` answered by `respond`, and the calls it got. */
export function fakeFetch(respond: (call: Call, n: number) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetch = async (url: string | URL | Request, init?: RequestInit) => {
    const call: Call = {
      method: init?.method ?? "GET",
      url: String(url),
      headers: init?.headers as Record<string, string>,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    };
    calls.push(call);
    return respond(call, calls.length - 1);
  };
  return { fetch: fetch as typeof globalThis.fetch, calls };
}

/** A client whose requests `respond` answers, on a clock that `advance` moves. */
export function setup(respond: Parameters<typeof fakeFetch>[0], options: Partial<ClientOptions> = {}) {
  const { fetch, calls } = fakeFetch(respond);
  const { scheduler, advance } = clock();
  const diagnostics: { code: string; message: string }[] = [];
  const client = createRuntime({
    baseUrl: "https://api.test",
    catalog,
    platform: "web",
    fetch,
    scheduler,
    locale: () => "en",
    online: () => true,
    onDiagnostic: (d) => diagnostics.push(d),
    ...options,
  });
  return { client, calls, advance, diagnostics };
}

/** Where that client persists `path`. */
export const keyOf = (path: string, user = "default") => `viewdat:@https%3A%2F%2Fapi.test:shop:${user}:en:${path}`;

/** `client.observe` loads its chunk lazily: waits until it is attached. */
export const observed = (client: { obs: unknown }) => vi.waitFor(() => expect(client.obs).not.toBeNull());
