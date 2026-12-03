import { describe, expect, it } from "vitest";
import type { BridgeMessage, ClientEvent, UiMessage } from "../src/protocol.js";
import { CAP, type Store, emptyStore, reduce, reduceAll } from "../ui/src/store.ts";

const apps = (...names: string[]): UiMessage => ({ v: 1, type: "apps", apps: names.map((app, i) => ({ id: i + 1, app, platform: "web" })) });
const msg = (app: number, m: Exclude<BridgeMessage, { type: "hello" }>): UiMessage => ({ v: 1, type: "msg", app, msg: m });
const event = (e: ClientEvent, t = 1): UiMessage => msg(1, { v: 1, type: "event", t, event: e });
const run = (...ms: UiMessage[]): Store => ms.reduce(reduce, emptyStore);
const doc = { viewdat: "1.0", path: "/", root: { type: "Text" } };

describe("devtools store", () => {
  it("tracks apps, marking vanished ones offline and replacing them when they reconnect", () => {
    let s = run(apps("a", "b"));
    expect(Object.keys(s.apps)).toEqual(["1", "2"]);
    s = reduce(s, { v: 1, type: "apps", apps: [{ id: 2, app: "b", platform: "web" }] });
    expect(s.apps[1]!.online).toBe(false);
    s = reduce(s, {
      v: 1,
      type: "apps",
      apps: [
        { id: 2, app: "b", platform: "web" },
        { id: 3, app: "a", platform: "web" },
      ],
    });
    expect(Object.keys(s.apps)).toEqual(["2", "3"]);
  });

  it("applies snapshots and view events to the views", () => {
    let s = run(
      apps("a"),
      msg(1, { v: 1, type: "snapshot", t: 1, inspect: { views: [{ viewId: 1, path: "/", document: null, state: {}, status: "loading" }] } }),
    );
    expect(s.apps[1]!.views).toHaveLength(1);
    s = reduce(s, event({ type: "view", viewId: 1, path: "/", phase: "ready" }));
    expect(s.apps[1]!.views[0]).toMatchObject({ status: "ready", state: {}, document: null });
    s = reduce(s, event({ type: "view", viewId: 1, path: "/", phase: "close" }));
    expect(s.apps[1]!.views).toEqual([]);
  });

  it("logs ops, diagnostics, and channel messages, and counts per channel", () => {
    const s = run(
      apps("a"),
      event({
        type: "ops",
        viewId: 1,
        path: "/",
        source: "event",
        ops: [{ op: "setState", values: { k: 1 } }],
        ok: false,
        error: { code: "bad", message: "m" },
      }),
      event({ type: "diagnostic", code: "d", message: "m" }),
      event({ type: "channel", channel: "cart", seq: 3, ops: [] }),
      event({ type: "channel", channel: "cart", seq: 4, ops: [] }),
      event({ type: "channelStatus", status: { state: "open", channels: ["cart"] } }),
    );
    const a = s.apps[1]!;
    expect(a.ops[0]!.e).toMatchObject({ source: "event", ok: false });
    expect(a.diagnostics).toHaveLength(1);
    expect(a.channels.cart).toEqual({ seq: 4, count: 2 });
    expect(a.channelStatus?.state).toBe("open");
  });

  it("merges a request's end into its start", () => {
    const s = run(
      apps("a"),
      event({ type: "request", id: 7, method: "GET", url: "/x", phase: "start" }),
      event({ type: "request", id: 7, method: "GET", url: "/x", status: 200, ms: 12, bytes: 99, phase: "end" }),
    );
    expect(s.apps[1]!.requests).toHaveLength(1);
    expect(s.apps[1]!.requests[0]!.e).toMatchObject({ status: 200, ms: 12, bytes: 99 });
  });

  it("replayed history before a snapshot never overwrites the snapshot", () => {
    const snapshot = msg(1, {
      v: 1,
      type: "snapshot",
      t: 9,
      inspect: { views: [{ viewId: 1, path: "/", document: doc, state: { a: 2 }, status: "ready" }] },
    });
    const s = run(
      apps("a"),
      event({ type: "view", viewId: 1, path: "/", phase: "open" }, 1),
      event({ type: "view", viewId: 1, path: "/", phase: "ready" }, 2),
      event({ type: "state", viewId: 1, path: "/", keys: ["a"] }, 3),
      snapshot,
    );
    expect(s.apps[1]!.views[0]).toMatchObject({ status: "ready", state: { a: 2 }, document: doc });
    // events after the snapshot keep what it carried
    const after = reduce(s, event({ type: "view", viewId: 1, path: "/", phase: "refresh" }, 10));
    expect(after.apps[1]!.views[0]).toMatchObject({ state: { a: 2 }, document: doc });
  });

  it("flags truncated events and keeps the document of a truncated view event", () => {
    let s = run(apps("a"), msg(1, { v: 1, type: "snapshot", t: 1, inspect: { views: [{ viewId: 1, path: "/", document: doc, state: {}, status: "ready" }] } }));
    s = reduce(s, msg(1, { v: 1, type: "truncated", t: 2, bytes: 300000, event: { type: "view", viewId: 1, path: "/", phase: "refresh" } }));
    expect(s.apps[1]!.views[0]!.document).toBe(doc);
    s = reduce(s, msg(1, { v: 1, type: "truncated", t: 3, bytes: 300000, event: { type: "ops", viewId: 1, path: "/", source: "channel", ok: true } }));
    expect(s.apps[1]!.ops[0]).toMatchObject({ truncated: 300000, e: { source: "channel", ops: [] } });
  });

  it("caps each log", () => {
    let s = run(apps("a"));
    for (let i = 0; i < CAP + 50; i++) s = reduce(s, event({ type: "diagnostic", code: `c${i}`, message: "" }));
    const d = s.apps[1]!.diagnostics;
    expect(d).toHaveLength(CAP);
    expect(d.at(-1)!.e.code).toBe(`c${CAP + 49}`);
    expect(d[0]!.e.code).toBe("c50");
  });

  it("a batch copies each log once and leaves earlier stores untouched", () => {
    const before = run(apps("a"), event({ type: "diagnostic", code: "first", message: "" }));
    const batch: UiMessage[] = Array.from({ length: CAP + 50 }, (_, i) => event({ type: "diagnostic", code: `c${i}`, message: "" }));
    const after = reduceAll(before, batch);
    expect(before.apps[1]!.diagnostics.map((d) => d.e.code)).toEqual(["first"]);
    const d = after.apps[1]!.diagnostics;
    expect(d).toHaveLength(CAP);
    expect(d.at(-1)!.e.code).toBe(`c${CAP + 49}`);
    // the next batch must not mutate what the first one returned
    const again = reduceAll(after, [event({ type: "diagnostic", code: "next", message: "" })]);
    expect(after.apps[1]!.diagnostics.at(-1)!.e.code).toBe(`c${CAP + 49}`);
    expect(again.apps[1]!.diagnostics.at(-1)!.e.code).toBe("next");
  });

  it("ignores messages for unknown apps", () => {
    const s = run(apps("a"));
    expect(reduce(s, msg(9, { v: 1, type: "snapshot", t: 1, inspect: { views: [] } }))).toBe(s);
  });
});
