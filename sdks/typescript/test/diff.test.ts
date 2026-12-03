import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { diff, type Source } from "@viewdat/server";
import { jcs } from "../src/jcs.js";

const dir = join(import.meta.dirname, "../../../spec/conformance/fixtures/diff");

describe("diff conformance fixtures", () => {
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".json"))) {
    for (const fx of JSON.parse(readFileSync(join(dir, file), "utf8")) as {
      description: string;
      before: Source;
      after: Source;
      expect?: unknown;
      error?: boolean;
    }[]) {
      it(`${file}: ${fx.description}`, () => {
        if (fx.error) expect(() => diff(fx.before, fx.after)).toThrow();
        else expect(jcs(diff(fx.before, fx.after))).toBe(jcs(fx.expect));
      });
    }
  }
});

describe("diff", () => {
  it("does not change its inputs", () => {
    const freeze = <T>(v: T): T => {
      if (v && typeof v === "object") Object.values(v).forEach(freeze);
      return Object.freeze(v);
    };
    const row = (id: string, qty: number): Source => ({ type: "Row", id, props: { qty } });
    const before = freeze({ type: "List", id: "l", children: [row("a", 1), row("b", 1), row("c", 1)] });
    const after = freeze({ type: "List", id: "l", children: [row("c", 1), row("a", 2), row("d", 1)] });
    expect(diff(before, after).map((o) => o.op)).toEqual(["remove", "move", "insert", "update"]);
  });
});
