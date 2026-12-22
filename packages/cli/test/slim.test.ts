import { describe, expect, it } from "vitest";
import type { CatalogJson } from "@viewdat/catalog";
import { slimCatalog } from "../src/gen/slim.ts";

describe("slimCatalog", () => {
  it("drops descriptions and meta everywhere, the top-level $defs too, but keeps names and literal data", () => {
    const c = {
      name: "x",
      version: 1,
      minProtocol: "1.0",
      $defs: {
        Size: { description: "A size", enum: ["description"], type: "string" },
        description: { type: "number", description: "a def named description" },
      },
      components: {
        Text: {
          since: 1,
          description: "text",
          meta: { a: 1 },
          props: { type: "object", properties: { description: { type: "string", description: "drop me" } } },
        },
      },
    } as unknown as CatalogJson;
    const out = slimCatalog(c) as { $defs: Record<string, unknown>; components: Record<string, unknown> };
    expect(out.$defs).toEqual({ Size: { enum: ["description"], type: "string" }, description: { type: "number" } });
    expect(slimCatalog({ ...c, parts: { menu: { "3": 2 } } } as CatalogJson).parts).toEqual({ menu: { "3": 2 } });
    expect(out.components).toEqual({ Text: { since: 1, props: { type: "object", properties: { description: { type: "string" } } } } });
  });
});
