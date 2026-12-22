import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { isPlatformPath, splitSectionId } from "../src/remote/remote.js";
import { Rewriter } from "../src/remote/rewrite.js";
import { jcs } from "../src/jcs.js";

describe("rewriting (sections §8.2)", () => {
  const rw = new Rewriter("acme", "/menu/5");

  it("rewrites ops and actions (literals included), keeps environment references, and drops the ops the host owns", () => {
    expect(
      rw.ops([
        { op: "insert", parent: "list", at: { after: "i1" }, nodes: [{ type: "MenuItem", id: "i3", visible: { $env: "breakpoint", eq: "lg" } }] },
        { op: "move", id: "i3", parent: "list", at: { before: "i1" } },
        { op: "setState", values: { a: { $state: "b" }, c: { $literal: { $state: "x" } } } },
        { op: "subscribe", channel: "menu:5" },
        { op: "meta", values: { title: "x" } },
        { op: "theme", theme: null },
        { op: "root", node: null },
        {
          op: "run",
          action: {
            do: "sequence",
            actions: [
              { do: "toggleState", key: "open" },
              { do: "refresh", keep: ["q"] },
              { do: "apply", ops: [{ op: "remove", id: "i1" }] },
              { do: "navigate", to: "/x" },
            ],
          },
        },
      ]),
    ).toEqual([
      { op: "insert", parent: "acme/list", at: { after: "acme/i1" }, nodes: [{ type: "MenuItem", id: "acme/i3", visible: { $env: "breakpoint", eq: "lg" } }] },
      { op: "move", id: "acme/i3", parent: "acme/list", at: { before: "acme/i1" } },
      { op: "setState", values: { "acme/a": { $state: "acme/b" }, "acme/c": { $literal: { $state: "acme/x" } } } },
      { op: "subscribe", channel: "acme/menu:5" },
      {
        op: "run",
        action: {
          do: "sequence",
          actions: [
            { do: "toggleState", key: "acme/open" },
            { do: "refresh", keep: ["acme/q"] },
            { do: "apply", ops: [{ op: "remove", id: "acme/i1" }] },
            { do: "navigate", to: "/x" },
          ],
        },
      },
    ]);
  });

  it("keeps the platform's own sectionId behind its path, and reads it back", () => {
    const a = rw.action({
      do: "server",
      event: "e.v",
      sectionId: "recs",
      optimistic: [{ op: "remove", id: "i1" }],
      onError: { do: "setState", values: { err: true } },
    });
    expect(a).toEqual({
      do: "server",
      event: "acme/e.v",
      sectionId: "/menu/5#recs",
      optimistic: [{ op: "remove", id: "acme/i1" }],
      onError: { do: "setState", values: { "acme/err": true } },
    });
    expect(splitSectionId("/menu/5#recs")).toEqual({ path: "/menu/5", sectionId: "recs" });
    expect(splitSectionId("/menu/5")).toEqual({ path: "/menu/5" });
    for (const bad of ["menu", "//evil.test/x", "/a\\b", "/a\u0000", "/../admin", "/a/%2e%2E/x", "/a/./b", "/a/%2F..%2Fb", "/%zz"])
      expect(() => splitSectionId(bad)).toThrow(/platform path/);
  });
});

describe("remote conformance fixtures (spec/conformance/fixtures/remote)", () => {
  const dir = join(import.meta.dirname, "../../../spec/conformance/fixtures/remote");
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".json"))) {
    const fx = JSON.parse(readFileSync(join(dir, file), "utf8"));
    it(`${file}: ${fx.description}`, () => {
      if (fx.envelopes) {
        for (const e of fx.envelopes) {
          if (e.error) expect(() => splitSectionId(e.sectionId)).toThrow(expect.objectContaining({ code: e.error }));
          else expect(splitSectionId(e.sectionId)).toEqual(e.expect);
        }
        return;
      }
      const rw = new Rewriter(fx.namespace, fx.path);
      if (fx.limits) {
        const { nodes, treeDepth, bytes, ops: opCount, channels, channelBytes, pathBytes } = fx.limits;
        const doc = (d: object) => () => new Rewriter(fx.namespace, fx.path).document({ root: null, ...d });
        const batch = (list: unknown[]) => () => new Rewriter(fx.namespace, fx.path).batch(list);
        const list = (n: number) => Array.from({ length: n }, () => ({ type: "A" }));
        const chain = (n: number): object => (n === 1 ? { type: "A" } : { type: "A", fallback: chain(n - 1) });
        const empty = JSON.stringify({ root: null, state: { [`${fx.namespace}/x`]: "" }, channels: [] }).length;
        const names = (last: number) => Array.from({ length: channelBytes / 256 }, (_, i) => `${i}`.padEnd(i === 0 ? last : 249, "c"));
        const cases: [string, (over: number) => () => unknown][] = [
          ["nodes", (n) => doc({ root: { type: "A", children: list(nodes - 1 + n) } })],
          [
            "nodes of a batch",
            (n) =>
              batch([
                { op: "insert", parent: "l", nodes: list(nodes - 1 + n) },
                { op: "replace", id: "x", node: { type: "A" } },
              ]),
          ],
          ["treeDepth", (n) => doc({ root: chain(treeDepth + n) })],
          ["bytes", (n) => doc({ state: { x: "é".repeat(100) + "x".repeat(bytes - empty - 200 + n) } })],
          ["ops", (n) => batch(Array.from({ length: opCount + n }, () => ({ op: "remove", id: "x" })))],
          ["channels", (n) => doc({ channels: Array.from({ length: channels + n }, (_, i) => `c${i}`) })],
          ["channels of a batch", (n) => batch(Array.from({ length: channels + n }, (_, i) => ({ op: "subscribe", channel: `c${i}` })))],
          ["channelBytes", (n) => doc({ channels: names(249 + n) })],
        ];
        for (const [what, make] of cases) {
          expect(make(0), what).not.toThrow();
          expect(make(1), what).toThrow(expect.objectContaining({ code: "remote_failed" }));
        }
        // One channel named twice counts once.
        expect(doc({ channels: Array(channels + 1).fill("c") })().channels).toEqual([`${fx.namespace}/c`]);
        expect(isPlatformPath(`/${"é".repeat(10)}${"a".repeat(pathBytes - 21)}`)).toBe(true);
        expect(isPlatformPath(`/${"é".repeat(10)}${"a".repeat(pathBytes - 20)}`)).toBe(false);
        // The path goes into every action, so a small document can't become a huge one.
        const press = { type: "A", on: { press: { do: "server", event: "a" } } };
        const long = new Rewriter(fx.namespace, `/${"a".repeat(pathBytes - 1)}`);
        expect(() => long.document({ root: { type: "A", children: Array(1 + bytes / pathBytes).fill(press) } })).toThrow(/bytes/);
        return;
      }
      if (fx.refused) {
        for (const r of fx.refused)
          expect(
            () => ("node" in r ? rw.node(r.node) : "op" in r ? rw.op(r.op) : "document" in r ? rw.document(r.document) : rw.action(r.action)),
            JSON.stringify(r),
          ).toThrow(expect.objectContaining({ code: "remote_failed" }));
        return;
      }
      if (fx.document) {
        const { size: _, ...got } = rw.document(fx.document);
        expect(jcs(got)).toBe(jcs(fx.expect));
        return;
      }
      const got = fx.ops ? rw.ops(fx.ops) : fx.actions.map((a: unknown) => rw.action(a));
      expect(jcs(got)).toBe(jcs(fx.expect));
    });
  }
});
