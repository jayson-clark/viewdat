import { describe, expect, it } from "vitest";
import type { Document } from "@viewdat/protocol";
import { Dispatcher, ViewStore } from "@viewdat/client/internal";
import { dispatchHost } from "./fixtures.js";

describe("listeners", () => {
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
});

it("a slot may be named like something objects inherit", () => {
  const store = new ViewStore({ viewdat: "1.0", path: "/p", root: { type: "Stack", id: "r" } });
  const insert = (id: string) => store.apply([{ op: "insert", parent: "r", slot: "constructor", nodes: [{ type: "Text", id }] }]);
  expect(insert("a").ok).toBe(true);
  expect(insert("b").ok).toBe(true);
  expect(store.getRoot()!.slots).toEqual({
    constructor: [
      { type: "Text", id: "a" },
      { type: "Text", id: "b" },
    ],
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
