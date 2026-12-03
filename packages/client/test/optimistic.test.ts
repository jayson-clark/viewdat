import { describe, expect, it } from "vitest";
import type { Document, Node } from "@viewdat/protocol";
import { ViewStore } from "@viewdat/client/internal";

const doc = (): Document => ({
  viewdat: "1.0",
  path: "/cart",
  state: { count: 2 },
  root: {
    type: "Stack",
    id: "root",
    children: [
      { type: "Row", id: "a" },
      { type: "Row", id: "b" },
    ],
  },
});
/** The preview a successful `store.preview` showed. */
const shown = (r: ReturnType<ViewStore["preview"]>) => {
  if (!r.ok) throw new Error(r.error.message);
  return r.preview;
};
const ids = (s: ViewStore) => (s.getRoot()!.children ?? []).map((n: Node) => n.id);

describe("optimistic previews (protocol §7.3.2)", () => {
  it("restores the exact confirmed tree, structurally shared, when a preview ends", () => {
    const s = new ViewStore(doc());
    const before = s.getRoot();
    const p = shown(s.preview([{ op: "remove", id: "a" }]));
    expect(ids(s)).toEqual(["b"]);
    expect(s.has("a")).toBe(false);
    s.discard(p);
    expect(s.getRoot()).toBe(before);
    expect(s.has("a")).toBe(true);
    expect(s.hasPreviews()).toBe(false);
  });

  it("swaps a preview for the response in one commit", () => {
    const s = new ViewStore(doc());
    const p = shown(s.preview([{ op: "insert", parent: "root", nodes: [{ type: "Row", id: "tmp" }] }]));
    let commits = 0;
    s.subscribe(() => commits++);
    s.apply([{ op: "insert", parent: "root", nodes: [{ type: "Row", id: "c" }] }], { settle: p });
    expect(commits).toBe(1);
    expect(ids(s)).toEqual(["a", "b", "c"]);
  });

  it("reapplies a preview that replaced the root over a later batch", () => {
    const s = new ViewStore(doc());
    s.preview([{ op: "replace", id: "root", node: { type: "Stack", children: [{ type: "Spinner", id: "s" }] } }]);
    s.apply([{ op: "remove", id: "a" }], { tolerant: true });
    expect(ids(s)).toEqual(["s"]);
    expect(s.size()).toBe(2);
  });

  it("keeps state and tree layers apart from a failed batch", () => {
    const s = new ViewStore(doc());
    s.preview([
      { op: "remove", id: "a" },
      { op: "setState", values: { count: 1 } },
    ]);
    const res = s.apply([{ op: "remove", id: "missing" }]);
    expect(res.ok).toBe(false);
    expect(ids(s)).toEqual(["b"]);
    expect(s.getState("count")).toBe(1);
  });

  it("is discarded by a refresh", () => {
    const s = new ViewStore(doc());
    s.preview([{ op: "setState", values: { count: 9 } }]);
    s.reload(doc());
    expect(s.hasPreviews()).toBe(false);
    expect(s.getState("count")).toBe(2);
    s.writeState("count", 3);
    expect(s.getState("count")).toBe(3);
  });

  it("keeps the components of a preview's nodes when a batch reapplies it", () => {
    const s = new ViewStore(doc());
    s.preview([
      { op: "insert", parent: "root", nodes: [{ type: "Row", id: "tmp", children: [{ type: "Row", id: "inner" }] }] },
      { op: "replace", id: "a", node: { type: "Spinner" } },
    ]);
    const instances = () => ["tmp", "inner", "a"].map((id) => s.instanceOfNode(s.getNode(id)!));
    const before = instances();
    s.apply([{ op: "update", id: "b", props: { v: 1 } }]);
    instances().forEach((x, i) => void expect(x).toBe(before[i]));
  });

  it("a batch reads the confirmed state, not a preview's", () => {
    const s = new ViewStore(doc());
    const p = shown(s.preview([{ op: "setState", values: { count: 9 } }]));
    s.apply([{ op: "setState", values: { copy: { $state: "count" } } }]);
    s.discard(p);
    expect(s.getStateObject()).toEqual({ count: 2, copy: 2 });
  });

  it("a response over the limits still ends its preview", () => {
    const s = new ViewStore(doc());
    const p = shown(s.preview([{ op: "remove", id: "a" }]));
    expect(s.apply(Array(1001).fill({ op: "setState", values: {} }), { settle: p }).ok).toBe(false);
    expect(ids(s)).toEqual(["a", "b"]);
    expect(s.hasPreviews()).toBe(false);
  });

  it("a document that can't be loaded leaves the store as it was", () => {
    const s = new ViewStore(doc());
    const root = s.getRoot();
    expect(() => s.reload({ ...doc(), root: { type: "Stack", id: "new" }, state: { x: { $state: "count" } } } as never)).toThrow();
    expect(s.getRoot()).toBe(root);
    expect(s.has("new")).toBe(false);
    expect(s.getStateObject()).toEqual({ count: 2 });
    expect(s.apply([{ op: "remove", id: "a" }]).ok).toBe(true);
  });
});
