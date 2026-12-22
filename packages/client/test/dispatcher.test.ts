import { describe, expect, it } from "vitest";
import { Dispatcher, ViewStore } from "@viewdat/client/internal";
import { cart, dispatchHost, doc, flush, host, json, setup } from "./fixtures.js";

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

describe("sealed args", () => {
  it("sends sealed in place of args, unchanged, with the other fields", async () => {
    const { client, calls } = setup((c) => (c.method === "GET" ? json(doc("/a")) : json({ ops: [] })));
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

describe("concurrency scopes", () => {
  it("are pruned when they go idle", async () => {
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
