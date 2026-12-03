import { describe, expect, it } from "vitest";
import type { Document } from "@viewdat/protocol";
import { ViewStore } from "@viewdat/client/internal";

const source = {
  viewdat: "1.0",
  path: "/promo",
  root: {
    type: "Stack",
    id: "root",
    children: [
      { section: "recs", params: { limit: 6 }, id: "recs", fallback: { type: "Text", id: "fb", props: { text: "" } } },
      { type: "Text", id: "t", props: { text: "hi" } },
    ],
  },
} as unknown as Document;

describe("source mode", () => {
  it("rejects section references without it", () => {
    expect(() => new ViewStore(source)).toThrow(/server-only/);
  });

  it("indexes references as leaves; their fallback is data, not tree", () => {
    const store = new ViewStore(source, { sourceMode: true });
    expect(store.getNode("recs")).toEqual({ section: "recs", params: { limit: 6 }, id: "recs", fallback: { type: "Text", id: "fb", props: { text: "" } } });
    expect(store.has("fb")).toBe(false);
    expect(store.size()).toBe(3);
    expect(store.toDocument()).toEqual(source);
  });

  it("references can be inserted, moved, replaced, and removed by id", () => {
    const store = new ViewStore(source, { sourceMode: true });
    const r = store.apply([
      { op: "insert", parent: "root", at: "start", nodes: [{ section: "greeting", id: "hi" } as never] },
      { op: "move", id: "recs", parent: "root", at: "end" },
      { op: "replace", id: "hi", node: { section: "greeting", params: { name: "Ada" } } as never },
      { op: "remove", id: "t" },
    ]);
    expect(r.ok).toBe(true);
    expect(store.toDocument().root!.children).toEqual([
      { section: "greeting", params: { name: "Ada" }, id: "hi" },
      { section: "recs", params: { limit: 6 }, id: "recs", fallback: { type: "Text", id: "fb", props: { text: "" } } },
    ]);
    expect(store.size()).toBe(3);
  });

  it("references are leaves: no inserts into them, no updates", () => {
    const store = new ViewStore(source, { sourceMode: true });
    expect(store.apply([{ op: "insert", parent: "recs", nodes: [{ type: "Text" }] }])).toMatchObject({ ok: false, error: { code: "invalid_op" } });
    expect(store.apply([{ op: "move", id: "t", parent: "recs" }])).toMatchObject({ ok: false, error: { code: "invalid_op" } });
    expect(store.apply([{ op: "update", id: "recs", props: { x: 1 } }])).toMatchObject({ ok: false, error: { code: "invalid_op" } });
    expect(store.apply([{ op: "insert", parent: "root", nodes: [{ section: "dup", id: "t" } as never] }])).toMatchObject({
      ok: false,
      error: { code: "duplicate_id" },
    });
  });
});
