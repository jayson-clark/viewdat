import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { CatalogJson } from "@viewdat/catalog";
import { main } from "@viewdat/cli";
import { generatePython, snakeCase } from "../src/gen/python.js";

const root = join(import.meta.dirname, "../../..");
const read = (p: string) => readFileSync(join(root, p), "utf8");
const example = JSON.parse(read("examples/catalog/catalog.json")) as CatalogJson;
// The detail assertions below run on a frozen catalog (the example app's before it composed @viewdat/std), so they don't move with the example.
const shop3 = JSON.parse(read("packages/cli/test/fixtures/shop-v3.catalog.json")) as CatalogJson;

describe("viewdat gen --lang python", () => {
  const code = generatePython(shop3, {});

  it("is deterministic and matches the committed modules (regenerate them if this fails)", () => {
    expect(generatePython(shop3, {})).toBe(code);
    expect(generatePython(example, {})).toBe(read("examples/server-python/app/components.py"));
    const shop = JSON.parse(read("sdks/python/tests/fixtures/shop.catalog.json")) as CatalogJson;
    expect(generatePython(shop, {})).toBe(read("sdks/python/tests/shop_components.py"));
  });

  it("generates Literal aliases for token groups", () => {
    expect(code).toContain('Tone = Literal["neutral", "primary", "success", "warning", "danger"]');
    expect(code).toContain('Space = Literal["none", "xs", "sm", "md", "lg", "xl"]');
    expect(code).toContain("A11yRole = Literal[");
  });

  it("generates a keyword-only builder per component: props (any can be a Ref), node fields, and events", () => {
    expect(code).toContain(
      [
        "def Button(",
        "    *,",
        "    label: str | Ref,",
        "    tone: Tone | Ref | None = None,",
        "    busy: bool | Ref | None = None,",
        "    disabled: bool | Ref | None = None,",
        "    selected: bool | Ref | None = None,",
        "    a11y_label: str | Ref | None = None,",
        "    a11y_hint: str | Ref | None = None,",
        "    a11y_role: A11yRole | Ref | None = None,",
        "    a11y_hidden: bool | Ref | None = None,",
        "    id: str | None = None,",
        "    visible: bool | Ref | None = None,",
        "    fallback: Source | None = None,",
        "    on_press: Action | None = None,",
        ") -> Node:",
        '    """Added later: `selected` (shop@3)."""',
        "    return build_node(",
        '        type="Button",',
      ].join("\n"),
    );
    // Wire names in the body: camelCase props and events.
    expect(code).toContain('"a11yLabel": a11y_label,');
    expect(code).toContain('on={"press": on_press, "appear": on_appear},');
    expect(code).toContain("    on=None,");
    expect(code).not.toContain("Since shop@1");
    expect(code).toContain('"""Since shop@3.');
    expect(code).toMatch(/def Stack\(\n {4}\*,\n {4}direction: Literal\["vertical", "horizontal"\] \| Ref \| None = None,/);
    expect(code).toContain("    estimated_height: float | Ref,");
  });

  it("types children and named slots", () => {
    expect(code).toContain("class ListSlots(TypedDict, total=False):\n    header: Child\n    empty: Child");
    expect(code).toMatch(/def List\([\s\S]*?children: Child = None,\n {4}slots: ListSlots \| None = None,[\s\S]*?on_end_reached: Action \| None = None,/);
    expect(code).not.toMatch(/def Text\([^)]*children/);
  });

  it("generates typed app-action builders and embeds the catalog", () => {
    expect(code).toContain("def toast_show(\n    *,\n    text: str | Ref,\n    tone: Tone | Ref | None = None,\n    once: bool | None = None,\n) -> Action:");
    expect(code).toContain(`CATALOG: Final[dict[str, Any]] = loads(r'{"name":"shop","version":3,`);
    expect(code).toContain('"selected":{"type":"boolean","x-viewdat-since":3}');
    expect(code).toContain("from viewdat import Action, Child, Node, Ref, Source, action\nfrom viewdat.codegen import build_node");
  });

  it("imports from --sdk, and aliases imports the catalog's own names would shadow", () => {
    const custom = generatePython(shop3, { sdk: "vendor.viewdat" });
    expect(custom).toContain("from vendor.viewdat import Action,");
    const clash: CatalogJson = {
      name: "x",
      version: 1,
      minProtocol: "1.0",
      components: { Node: { since: 1, props: { type: "object", properties: { from: { type: "string" } } } } },
    };
    const out = generatePython(clash, {});
    expect(out).toContain("from viewdat import Node as _Node, Ref, Source\nfrom viewdat.codegen import build_node");
    expect(out).toContain("def Node(\n    *,\n    from_: str | Ref | None = None,");
    expect(out).toContain(") -> _Node:");
  });

  it("aliases an import that a parameter would hide, and refuses actions with one Python name", () => {
    const params = { type: "object", properties: { action: { type: "string" } } };
    const base = { name: "x", version: 1, minProtocol: "1.0", components: {} };
    const out = generatePython({ ...base, actions: { "log.add": { since: 1, params } } } as CatalogJson, {});
    expect(out).toContain("action as _action");
    expect(out).toContain('    return _action(\n        "log.add",\n        {"action": action},');
    const clash = { ...base, actions: { "cart.add": { since: 1 }, cart_add: { since: 1 } } } as unknown as CatalogJson;
    expect(() => generatePython(clash, {})).toThrow(/"cart.add" and "cart_add" both map to "cart_add"/);
  });

  it("maps names to snake_case", () => {
    expect(["a11yLabel", "endReached", "URLPath", "class", "aspectRatio", "x-y"].map(snakeCase)).toEqual([
      "a11y_label",
      "end_reached",
      "url_path",
      "class_",
      "aspect_ratio",
      "x_y",
    ]);
  });

  it("dedupes and merges union members", () => {
    const size = { anyOf: [{ enum: ["hug", "fill"] }, { type: "object" }, { anyOf: [{ type: "object" }, { enum: ["fill", "auto"] }] }] };
    const catalog = {
      name: "t",
      version: 1,
      minProtocol: "1.0",
      components: { Box: { since: 1, props: { type: "object", properties: { width: size } }, events: {} } },
    } as unknown as CatalogJson;
    const out = generatePython(catalog, {});
    expect(out).toContain('    width: Literal["hug", "fill", "auto"] | Mapping[str, Any] | Ref | None = None,');
    expect(out).not.toMatch(/Mapping\[str, Any\] \| Mapping/);
  });

  it("types breakpoint maps", () => {
    const out = generatePython(example, {});
    expect(out).toContain('_Level = Literal["base"] | Breakpoint');
    expect(out).toContain("    gap: Space | Mapping[_Level, Space] | Ref | None = None,");
  });

  it("runs through the CLI", async () => {
    let out = "";
    const code = await main(["gen", join(root, "examples/catalog/catalog.json"), "--lang", "python"], {
      out: (s) => void (out += s),
      err: () => {},
    });
    expect(code).toBe(0);
    expect(out).toBe(generatePython(example, {}));
  });
});

describe("gen --lang python keeps props named like documentation keywords", () => {
  it("strips description/meta only at keyword level", () => {
    const cat: CatalogJson = {
      name: "docs",
      version: 1,
      minProtocol: "1.0",
      components: {
        Card: {
          since: 1,
          description: "A card.",
          meta: { figma: "x" },
          props: {
            type: "object",
            description: "props doc",
            properties: {
              description: { type: "string", description: "the card's description" },
              meta: { type: "object", properties: { description: { type: "string" } }, required: ["description"] },
              tone: { type: "string", enum: ["description", "meta"], default: "meta" },
            },
            required: ["description", "meta"],
          },
          events: { description: { since: 1, description: "an event named description" } },
          slots: { meta: { since: 1, description: "a slot named meta" } },
        },
      },
      actions: {
        "doc.show": { since: 1, description: "Shows.", params: { type: "object", properties: { description: { type: "string" } }, required: ["description"] } },
      },
    };
    const code = generatePython(cat, {});
    const start = code.indexOf("\nCATALOG: ");
    expect(start).toBeGreaterThan(0);
    const table = JSON.stringify(JSON.parse(/loads\(r'(.*)'\)/.exec(code.slice(start))![1]!), null, 1);
    expect(code).toContain("    description: str | Ref,");
    expect(code).toContain("    meta: Mapping[str, Any] | Ref,");
    // The CATALOG table keeps every prop, nested prop, event, slot, and param named description/meta...
    expect(table).toMatch(/"properties": \{\s*"description": \{\s*"type": "string"/);
    expect(table).toMatch(/"meta": \{\s*"type": "object",\s*"properties": \{\s*"description"/);
    expect(table).toMatch(/"events": \{\s*"description": \{\s*"since": 1/);
    expect(table).toMatch(/"slots": \{\s*"meta": \{\s*"since": 1/);
    expect(table).toMatch(/"enum": \[\s*"description",\s*"meta"/);
    // ...and drops the documentation itself.
    expect(table).not.toContain("the card's description");
    expect(table).not.toContain("A card.");
    expect(table).not.toContain("figma");
    expect(table).not.toContain("an event named description");
  });
});
