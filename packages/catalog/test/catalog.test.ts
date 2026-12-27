import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import AjvModule from "ajv/dist/2020.js";
const Ajv2020 = AjvModule as unknown as new (o: object) => any;
import {
  action,
  catalogFromJson,
  checkCatalogCompat,
  clientCatalog,
  component,
  defineCatalog,
  defineTheme,
  exportCatalog,
  token,
  darkThemeOf,
  partVersion,
} from "@viewdat/catalog";
import { catalogJsonErrors, currentBreakpoint, hasDarkValues, infoOf, mergeServerTheme, serverOverridableOf } from "@viewdat/catalog/internal";

const root = join(import.meta.dirname, "../../..");
const catalogSchema = JSON.parse(readFileSync(join(root, "spec/schema/catalog.schema.json"), "utf8"));

const shop = defineCatalog({
  name: "shop",
  version: 14,
  tokens: {
    space: ["none", "xs", "sm", "md", "lg", "xl"],
    tone: { neutral: 1, primary: 1, danger: 1, info: 12 },
    a11yRole: ["button", "link", "header"],
  },
  components: {
    Stack: component({ since: 1, props: z.object({ gap: token("space").optional() }), children: true }),
    Text: component({
      since: 1,
      props: z.object({ text: z.string(), tone: token("tone").optional(), lines: z.number().int().positive().optional().meta({ since: 7 }) }),
    }),
    Button: component({
      since: 1,
      props: z.object({ label: z.string(), busy: z.boolean().optional().meta({ since: 6 }) }),
      events: { press: 1, longPress: 9 },
      a11y: true,
    }),
    TextField: component({ since: 1, bindable: ["value"], props: z.object({ value: z.string(), placeholder: z.string().optional() }), events: { change: 1 } }),
    List: component({
      since: 1,
      props: z.object({ gap: token("space").optional() }),
      children: { types: ["Text"] },
      slots: { header: 2, empty: { since: 2 } },
    }),
  },
  actions: { "toast.show": action({ since: 2, params: z.object({ text: z.string(), tone: token("tone").optional() }) }) },
});

describe("defineCatalog + export", () => {
  const json = exportCatalog(shop);

  it("exports a valid catalog.json", () => {
    const ajv = new Ajv2020({ strict: false });
    const ok = ajv.validate(catalogSchema, json);
    expect(ajv.errors ?? []).toEqual([]);
    expect(ok).toBe(true);
  });

  it("exports tokens as $defs refs and since metadata as x-viewdat-since", () => {
    expect(json.$defs!["tokens.tone"]).toEqual({ enum: ["neutral", "primary", "danger", "info"] });
    const text = json.components.Text!.props as any;
    expect(text.properties.tone).toEqual({ $ref: "#/$defs/tokens.tone" });
    expect(text.properties.lines["x-viewdat-since"]).toBe(7);
    expect(text.properties.lines.maximum).toBeUndefined();
    expect(json.components.TextField!.bindable).toEqual(["value"]);
    expect(json.components.List!.slots).toEqual({ header: { since: 2 }, empty: { since: 2 } });
    expect((json.components.Button!.props as any).properties.a11yRole).toEqual({ $ref: "#/$defs/tokens.a11yRole" });
  });

  it("catalog.json is itself a JSON Schema resource that validates props", () => {
    const ajv = new Ajv2020({ strict: false });
    ajv.addSchema({ ...json, $id: "https://example.test/shop.json" } as object);
    const v = ajv.getSchema("https://example.test/shop.json#/components/Text/props")!;
    expect(v({ text: "hi", tone: "danger" })).toBe(true);
    expect(v({ text: "hi", tone: "purple" })).toBe(false);
  });

  it("validates token values at runtime", () => {
    expect(shop.components.Text.props.safeParse({ text: "a", tone: "info" }).success).toBe(true);
    expect(shop.components.Text.props.safeParse({ text: "a", tone: "purple" }).success).toBe(false);
  });

  it("defaults since to 1 and accepts name lists for events and slots", () => {
    const c = defineCatalog({
      name: "tiny",
      version: 3,
      components: {
        Row: component({ children: true, events: ["press"], slots: ["leading", "trailing"] }),
        Chip: component({ events: { press: 1, longPress: 3 }, slots: { icon: { types: ["Chip"] } } }),
      },
      actions: { "toast.show": action({}) },
    });
    const json = exportCatalog(c);
    expect(json.components.Row).toMatchObject({ since: 1, events: { press: { since: 1 } }, slots: { leading: { since: 1 }, trailing: { since: 1 } } });
    expect(json.components.Chip).toMatchObject({ events: { longPress: { since: 3 } }, slots: { icon: { since: 1, types: ["Chip"] } } });
    expect(json.actions!["toast.show"]!.since).toBe(1);
  });

  it("exports deterministically", () => {
    expect(JSON.stringify(exportCatalog(shop))).toBe(JSON.stringify(json));
  });

  it("builds lookup tables", () => {
    const info = infoOf(json);
    expect(info.hasSlot("List", "header")).toBe(true);
    expect(info.hasSlot("List", "footer")).toBe(false);
    expect(info.hasSlot("Text", "children")).toBe(false);
    expect(info.hasSlot("Unknown", "anything")).toBe(true);
    expect(info.propSince("Text", "lines")).toBe(7);
    expect(info.propSince("Text", "text")).toBe(1);
    expect(info.eventSince("Button", "longPress")).toBe(9);
    expect(info.tokenSince("tone", "info")).toBe(12);
    expect(info.tokenSince("tone", "constructor")).toBeUndefined();
    expect(info.propTokenGroup("Text", "tone")).toBe("tone");
    expect(info.paramTokenGroup("toast.show", "tone")).toBe("tone");
    expect(info.bindable("TextField")).toEqual(["value"]);
  });

  it("rejects bad definitions", () => {
    expect(() => defineCatalog({ name: "x", version: 1, components: { button: component({ since: 1 }) } })).toThrow(/PascalCase/);
    expect(() => defineCatalog({ name: "x", version: 1, components: { A: component({ since: 1, props: z.object({ t: token("nope") }) }) } })).toThrow(
      /token group/,
    );
    expect(() => defineCatalog({ name: "x", version: 1, components: {}, actions: { toast: action({ since: 1 }) } })).toThrow(/namespaced/);
    expect(() => defineCatalog({ name: "x", version: 1, components: { A: component({ since: 1, props: z.object({ f: z.custom<string>() }) }) } })).toThrow(
      /representable/,
    );
  });
});

describe("catalog-compat conformance", () => {
  const dir = join(root, "spec/conformance/fixtures/catalog-compat");
  for (const file of readdirSync(dir)) {
    const f = JSON.parse(readFileSync(join(dir, file), "utf8"));
    it(`${file}: ${f.description ?? ""}`, () => {
      expect(checkCatalogCompat(f.old, f.new)).toEqual([...f.expect].sort());
    });
  }
});

describe("markers", () => {
  it("binds tokens by walking each catalog, so two catalogs never cross-bind", () => {
    const toneA = token("tone");
    const toneB = token("tone");
    const a = defineCatalog({ name: "a", version: 1, tokens: { tone: ["red"] }, components: { T: component({ since: 1, props: z.object({ t: toneA }) }) } });
    const b = defineCatalog({ name: "b", version: 1, tokens: { tone: ["blue"] }, components: { T: component({ since: 1, props: z.object({ t: toneB }) }) } });
    expect(a.components.T.props.safeParse({ t: "red" }).success).toBe(true);
    expect(a.components.T.props.safeParse({ t: "blue" }).success).toBe(false);
    expect(b.components.T.props.safeParse({ t: "blue" }).success).toBe(true);
    expect(b.components.T.props.safeParse({ t: "red" }).success).toBe(false);
  });

  it("binds tokens nested in arrays, objects, and unions", () => {
    const cat = defineCatalog({
      name: "n",
      version: 1,
      tokens: { tone: ["red"] },
      components: {
        T: component({
          since: 1,
          props: z.object({ list: z.array(token("tone")), obj: z.object({ t: token("tone").optional() }), u: z.union([token("tone"), z.number()]) }),
        }),
      },
    });
    expect(cat.components.T.props.safeParse({ list: ["red"], obj: { t: "red" }, u: 1 }).success).toBe(true);
    expect(cat.components.T.props.safeParse({ list: ["x"], obj: {}, u: 1 }).success).toBe(false);
    expect(cat.components.T.props.safeParse({ list: [], obj: { t: "x" }, u: 1 }).success).toBe(false);
    expect(cat.components.T.props.safeParse({ list: [], obj: {}, u: "x" }).success).toBe(false);
  });

  it("stores markers on the schema with registered symbols (readable by another copy of the package)", () => {
    const t = token("tone");
    expect((t as any)[Symbol.for("viewdat.catalog.token")]).toMatchObject({ group: "tone" });
    // Markers are not enumerable: they don't show up in the schema's own keys.
    expect(Object.keys(t)).not.toContain(Symbol.for("viewdat.catalog.token"));
  });

  it("keeps markers through .meta() and wrappers", () => {
    const cat = defineCatalog({
      name: "m",
      version: 3,
      tokens: { tone: ["red"] },
      components: {
        F: component({
          since: 1,
          bindable: ["v", "w"],
          props: z.object({ v: z.string().meta({ since: 2 }), w: z.string().optional(), t: token("tone").meta({ since: 3 }) }),
        }),
      },
    });
    const json = exportCatalog(cat);
    expect(json.components.F!.bindable).toEqual(["v", "w"]);
    expect((json.components.F!.props as any).properties.t).toEqual({ $ref: "#/$defs/tokens.tone", "x-viewdat-since": 3 });
  });

  it("rejects bindable names that aren't props", () => {
    const props = z.object({ value: z.string() });
    // @ts-expect-error not a prop
    const Field = component({ props, bindable: ["valeu"] });
    expect(() => defineCatalog({ name: "x", version: 1, components: { Field } })).toThrow(/unknown_prop:Field\.valeu/);
  });

  it("rejects since values past the catalog version", () => {
    expect(() => defineCatalog({ name: "x", version: 2, components: { A: component({ since: 3 }) } })).toThrow(
      /A: since is greater than the catalog version 2/,
    );
    expect(() =>
      defineCatalog({ name: "x", version: 2, components: { A: component({ since: 1, props: z.object({ p: z.string().meta({ since: 5 }) }) }) } }),
    ).toThrow(/A\.p: since/);
    expect(() => defineCatalog({ name: "x", version: 2, components: { A: component({ since: 1, events: { press: 4 } }) } })).toThrow(/A\.press: since/);
    expect(() => defineCatalog({ name: "x", version: 2, tokens: { tone: { red: 3 } }, components: {} })).toThrow(/tone\.red: since/);
    expect(() => defineCatalog({ name: "x", version: 2, components: {}, actions: { "a.b": action({ since: 9 }) } })).toThrow(/a\.b: since/);
  });
});

describe("@viewdat/catalog/runtime and /internal", () => {
  it("builds CatalogInfo from a TypeScript catalog or catalog.json without zod", async () => {
    const info = await import("@viewdat/catalog/internal");
    expect(info.infoOf(shop).bindable("TextField")).toEqual(["value"]);
    const json = exportCatalog(shop);
    expect(info.infoOf(json).propSince("Text", "lines")).toBe(7);
    expect(info.catalogJsonOf(shop)).toEqual(json);
    expect(info.isCatalog(shop)).toBe(true);
    expect(info.isCatalog(json)).toBe(false);
    expect(() => info.infoOf({ name: "old", components: {} } as any)).toThrow(/not a catalog/);
  });

  it("imports nothing that pulls in zod", () => {
    const seen = new Set<string>();
    const visit = (file: string) => {
      if (seen.has(file)) return;
      seen.add(file);
      const src = readFileSync(join(root, "packages/catalog/src", file), "utf8");
      for (const [, from] of src.matchAll(/^(?:import|export) (?!type)[^;]*? from "([^"]+)"/gm)) {
        if (from!.startsWith("./")) visit(from!.slice(2).replace(/\.js$/, ".ts"));
        else expect([file, from]).toEqual([file, "@viewdat/protocol"]);
      }
    };
    visit("runtime.ts");
    visit("internal.ts");
    expect(seen).toContain("info.ts");
    expect(seen).not.toContain("define.ts");
  });
});

describe("catalogJsonErrors", () => {
  it("accepts an exported catalog and reports malformed ones", () => {
    expect(catalogJsonErrors(exportCatalog(shop))).toEqual([]);
    expect(catalogJsonErrors([])).toEqual(["catalog.json must be a JSON object"]);
    expect(catalogJsonErrors({ name: "Shop", version: 0, minProtocol: 1, components: { A: { since: "1", props: {}, events: { e: {} } } } })).toEqual([
      "`name` must be a lowercase name (a-z, 0-9, -)",
      "`version` must be a positive integer",
      "`minProtocol` must be a protocol version string",
      "components.A.since must be a positive integer",
      "components.A.events.e.since must be a positive integer",
    ]);
  });
});

describe("clientCatalog", () => {
  const full = exportCatalog(shop);
  const client = clientCatalog(full);

  it("answers what a client asks as the full catalog does, without schemas", () => {
    const a = infoOf(full);
    const b = infoOf(catalogFromJson(client));
    for (const [type, c] of Object.entries(full.components)) {
      expect([type, b.has(type), b.bindable(type)]).toEqual([type, a.has(type), a.bindable(type)]);
      for (const slot of ["children", "nope", ...Object.keys(c.slots ?? {})])
        expect([type, slot, b.hasSlot(type, slot)]).toEqual([type, slot, a.hasSlot(type, slot)]);
    }
    for (const name of Object.keys(full.actions ?? {})) expect(b.hasAction(name)).toBe(true);
    expect([b.name, b.version, b.breakpoints, b.json.tokens, client.parts]).toEqual([a.name, a.version, a.breakpoints, full.tokens, full.parts]);
    expect(JSON.stringify(client)).not.toContain('"props"');
  });

  it("is refused by the tools, which need the schemas", () => {
    expect(catalogJsonErrors(client)).toEqual([expect.stringContaining("client catalog")]);
  });
});

describe("catalogFromJson", () => {
  it("works where client code takes a catalog, without zod schemas", () => {
    const cat = catalogFromJson<typeof shop>(JSON.parse(JSON.stringify(exportCatalog(shop))));
    expect(cat.name).toBe("shop");
    expect(infoOf(cat).bindable("TextField")).toEqual(["value"]);
    const theme = defineTheme(cat, { space: { sm: 8 } }, { serverOverridable: ["space.sm"] });
    expect(serverOverridableOf(theme)).toEqual(["space.sm"]);
    // @ts-expect-error not a token group of the catalog
    expect(() => defineTheme(cat, {}, { serverOverridable: ["nope"] })).toThrow(/not a token group of shop/);
  });
});

describe("include", () => {
  const std = defineCatalog({
    name: "std",
    version: 4,
    tokens: { tone: { neutral: 1, danger: 2 }, size: { sm: 1, lg: 3 } },
    components: {
      Stack: component({ since: 1, children: true, slots: { header: { since: 3, types: ["Text"] } } }),
      Text: component({
        since: 1,
        bindable: ["v"],
        props: z.object({
          tone: token("tone").optional(),
          big: z.boolean().optional().meta({ since: 3 }),
          v: z.string().optional().meta({ since: 2 }),
        }),
        events: { press: 3 },
      }),
      Chip: component({ since: 4, deprecated: { since: 4, use: "Text" } }),
    },
    actions: { "nav.go": action({ since: 2, params: z.object({ to: z.string() }) }) },
  });
  const app = (include: any[], extra: object = {}) =>
    defineCatalog({ name: "app", version: 9, tokens: { tone: ["neutral", "danger", "brand"] }, components: { Hero: component({}) }, include, ...extra } as any);

  it("keeps names, maps since through adopted, and merges tokens", () => {
    const cat = app([{ catalog: std, adopted: { 2: 5, 4: 8 } }]);
    const json = exportCatalog(cat) as any;
    expect(Object.keys(json.components)).toEqual(["Chip", "Hero", "Stack", "Text"]);
    expect(json.components.Stack!.since).toBe(5);
    expect(json.components.Stack!.slots).toEqual({ header: { since: 8, types: ["Text"] } });
    expect(json.components.Text!.events).toEqual({ press: { since: 8 } });
    expect(json.components.Text!.props.properties.big["x-viewdat-since"]).toBe(8);
    expect(json.components.Text!.props.properties.v["x-viewdat-since"]).toBe(5);
    expect(json.components.Text!.bindable).toEqual(["v"]);
    expect(json.components.Chip).toMatchObject({ since: 8, deprecated: { since: 8, use: "Text" } });
    expect(Object.keys(json.actions!)).toEqual(["nav.go"]);
    expect(json.actions!["nav.go"]!.since).toBe(5);
    // The app's tone group is authoritative; size comes from std with mapped since.
    expect(json.tokens).toEqual({ size: { lg: 8, sm: 5 }, tone: { brand: 1, danger: 1, neutral: 1 } });
    expect(json).toMatchObject({ name: "app", version: 9 });
    expect(infoOf(cat).has("Text")).toBe(true);
  });

  it("leaves out what no adopted version covers", () => {
    const json = exportCatalog(app([{ catalog: std, adopted: { 2: 5 } }])) as any;
    expect(Object.keys(json.components)).toEqual(["Hero", "Stack", "Text"]);
    expect(json.components.Text!.props.properties.big).toBeUndefined();
    expect(json.components.Text!.events).toBeUndefined();
    expect(json.tokens!.size).toEqual({ sm: 5 });
  });

  it("drops references to components no adopted version covers", () => {
    const pkg = defineCatalog({
      name: "pkg",
      version: 2,
      components: {
        List: component({ children: { types: ["Item", "Divider"] }, deprecated: { since: 1, use: "Divider" } }),
        Item: component({}),
        Divider: component({ since: 2 }),
      },
    });
    const json = exportCatalog(app([{ catalog: pkg, adopted: { 1: 5 } }]));
    expect(json.components.List).toMatchObject({ children: { types: ["Item"] }, deprecated: { since: 5 } });
    expect(json.components.List!.deprecated).not.toHaveProperty("use");
  });

  it("validates token values of included components against the app's group", () => {
    const cat = app([{ catalog: std, adopted: { 4: 5 } }]);
    expect((cat.components as any).Text.props.safeParse({ tone: "brand" }).success).toBe(true);
    expect((cat.components as any).Text.props.safeParse({ tone: "nope" }).success).toBe(false);
  });

  it("reports collisions, token values the app lacks, and malformed adopted maps", () => {
    const adopted = { 4: 5 };
    expect(() => app([{ catalog: std, adopted }], { components: { Stack: component({}) } })).toThrow(
      /component "Stack" from std collides with the one from the app/,
    );
    const other = defineCatalog({ name: "other", version: 1, components: { Stack: component({}) } });
    expect(() =>
      app([
        { catalog: std, adopted },
        { catalog: other, adopted: { 1: 2 } },
      ]),
    ).toThrow(/component "Stack" from other collides with the one from std/);
    expect(() =>
      app([
        { catalog: std, adopted },
        { catalog: std, adopted },
      ]),
    ).toThrow(/component "Stack" from std collides with the one from std/);
    expect(() => defineCatalog({ name: "app", version: 9, tokens: { tone: ["neutral"] }, components: {}, include: [{ catalog: std, adopted }] })).toThrow(
      /include "std": the app's "tone" token group lacks "danger", which std requires/,
    );
    expect(() => app([{ catalog: std, adopted: { 9: 5 } }])).toThrow(/adopted key "9" must be a version of std \(1 to 4\)/);
    expect(() => app([{ catalog: std, adopted: { 1: 12 } }])).toThrow(/adopted\[1\] must be an app version from 1 to 9/);
    expect(() => app([{ catalog: std, adopted: { 1: 5, 2: 5 } }])).toThrow(/must increase with package versions/);
    expect(() => app([{ catalog: {}, adopted }])).toThrow(/include\[0\]: catalog is not a catalog/);
  });
});

describe("parts", () => {
  const std = (version: number) =>
    defineCatalog({ name: "std", version, components: { Text: component({ since: 1 }), ...(version >= 3 ? { Badge: component({ since: 3 }) } : {}) } });
  const menu = defineCatalog({
    name: "acme-menu",
    version: 7,
    components: { MenuItem: component({ since: 5 }) },
    include: [{ catalog: std(3), adopted: { 1: 2, 3: 6 } }],
  });

  it("records each part's adoption history, parts of parts composed into the app's versions", () => {
    const shop = defineCatalog({ name: "shop", version: 14, components: {}, include: [{ catalog: menu, adopted: { 5: 12, 7: 14 } }] });
    expect(shop.parts).toEqual({ "acme-menu": { 5: 12, 7: 14 }, std: { 1: 12, 3: 14 } });
    expect(exportCatalog(shop).parts).toEqual({ "acme-menu": { 5: 12, 7: 14 }, std: { 1: 12, 3: 14 } });
    expect(partVersion(shop, "acme-menu", 13)).toBe(5);
    expect(partVersion(shop, "acme-menu")).toBe(7);
    expect(partVersion(shop, "acme-menu", 11)).toBeUndefined();
    expect(partVersion(shop, "nope")).toBeUndefined();
    expect(Object.keys(shop.components).sort()).toEqual(["Badge", "MenuItem", "Text"]);
    // Round trip: a client built from catalog.json reads the same table.
    expect(partVersion(catalogFromJson(JSON.parse(JSON.stringify(exportCatalog(shop)))), "std", 13)).toBe(1);
  });

  it("takes a part included directly over the same part carried by another, if it is no older", () => {
    const shop = defineCatalog({
      name: "shop",
      version: 14,
      components: {},
      include: [
        { catalog: menu, adopted: { 7: 14 } },
        { catalog: std(4), adopted: { 4: 10 } },
      ],
    });
    expect(shop.parts.std).toEqual({ 4: 10 });
    expect(shop.components.Badge!.since).toBe(10); // from the direct include
    expect(() =>
      defineCatalog({
        name: "shop",
        version: 14,
        components: {},
        include: [
          { catalog: menu, adopted: { 7: 14 } },
          { catalog: std(3), adopted: { 1: 14 } },
        ],
      }),
    ).toThrow(/acme-menu@7 \(adopted at 14\) includes std@3, newer than the std@1 this catalog has at 14/);
  });

  it("refuses a part reached through two others, and a catalog including itself", () => {
    const loyalty = defineCatalog({ name: "loyalty", version: 1, components: {}, include: [{ catalog: std(3), adopted: { 3: 1 } }] });
    expect(() =>
      defineCatalog({
        name: "shop",
        version: 14,
        components: {},
        include: [
          { catalog: menu, adopted: { 7: 14 } },
          { catalog: loyalty, adopted: { 1: 14 } },
        ],
      }),
    ).toThrow(/std reaches this catalog through acme-menu and loyalty: include std directly/);
    expect(() => defineCatalog({ name: "std", version: 5, components: {}, include: [{ catalog: std(3), adopted: { 3: 5 } }] })).toThrow(/its own name/);
  });
});

describe("themes", () => {
  const cat = defineCatalog({ name: "t", version: 1, tokens: { space: ["sm", "md"], tone: ["a", "b"] }, components: {} });
  const builtIn = defineTheme(cat, { space: { sm: 4, md: 8 }, tone: { a: "red", b: "blue" } }, { serverOverridable: ["tone", "fonts"] });

  it("keeps defineTheme's values and records serverOverridable", () => {
    expect(builtIn).toEqual({ space: { sm: 4, md: 8 }, tone: { a: "red", b: "blue" } });
    expect(serverOverridableOf(builtIn)).toEqual(["tone", "fonts"]);
    expect(serverOverridableOf(defineTheme(cat, {}))).toEqual([]);
    expect(() => defineTheme(cat, {}, { serverOverridable: ["nope"] as never })).toThrow(/"nope" is not a token group/);
  });

  const options = serverOverridableOf(builtIn);
  const server = {
    tokens: { tone: { a: "green", zzz: 1 }, space: { sm: 99 }, nope: { x: 1 } },
    dark: { tone: { b: "navy" } },
    fonts: { brand: { family: "Fraunces", files: { "400": "https://x.test/a.woff2" } }, bad: { family: "X", files: { "400": "http://x.test/a" } } },
  };

  it("merges tokens, dark overrides, and fonts, reporting what it ignored", () => {
    const light = mergeServerTheme(builtIn, server, options, "light");
    expect(light.theme).toEqual({ space: { sm: 4, md: 8 }, tone: { a: "green", b: "blue" } });
    expect(light.theme.space).toBe(builtIn.space);
    expect(light.fonts).toEqual({ brand: server.fonts.brand });
    expect(light.ignored).toEqual(["tokens.tone.zzz", "tokens.space", "tokens.nope", "fonts.bad"]);
    const dark = mergeServerTheme(builtIn, server, options, "dark");
    expect(dark.theme.tone).toEqual({ a: "green", b: "navy" });
    expect(builtIn.tone).toEqual({ a: "red", b: "blue" });
  });

  it("defineTheme records built-in dark values, type-checked and read back merged", () => {
    const withDark = defineTheme(
      cat,
      { space: { sm: 4, md: 8 }, tone: { a: "red", b: "blue" } },
      { dark: { tone: { b: "navy" } }, serverOverridable: ["tone"] },
    );
    expect(withDark).toEqual({ space: { sm: 4, md: 8 }, tone: { a: "red", b: "blue" } });
    const dark = darkThemeOf(withDark);
    expect(dark).toEqual({ space: { sm: 4, md: 8 }, tone: { a: "red", b: "navy" } });
    expect(dark.space).toBe(withDark.space);
    expect(darkThemeOf(withDark)).toBe(dark);
    expect(hasDarkValues(withDark)).toBe(true);
    expect(darkThemeOf(builtIn)).toBe(builtIn);
    expect(hasDarkValues(builtIn)).toBe(false);
    // A server theme merges over the built-in dark values.
    expect(mergeServerTheme(dark, { dark: { tone: { a: "lime" } } }, ["tone"], "dark").theme.tone).toEqual({ a: "lime", b: "navy" });
  });

  it("allows single tokens by path, in tokens and dark alike, and reports the rest by path", () => {
    const partial = defineTheme(cat, { space: { sm: 4, md: 8 }, tone: { a: "red", b: "blue" } }, { serverOverridable: ["tone.a", "space"] });
    const opts = serverOverridableOf(partial);
    const r = mergeServerTheme(
      partial,
      { tokens: { tone: { a: "green", b: "pink" }, space: { md: 9 } }, dark: { tone: { a: "olive", b: "navy" } } },
      opts,
      "dark",
    );
    expect(r.theme.tone).toEqual({ a: "olive", b: "blue" });
    expect(r.theme.space).toEqual({ sm: 4, md: 9 });
    expect(r.ignored).toEqual(["tokens.tone.b", "dark.tone.b"]);
    expect(() => defineTheme(cat, {}, { serverOverridable: ["tone.zzz"] as never })).toThrow(/"zzz" is not a value of the tone group/);
    expect(() => defineTheme(cat, {}, { serverOverridable: ["fonts.brand"] as never })).toThrow(/"fonts" is all or nothing/);
  });

  it("ignores fonts unless allowed, and returns the built-in theme when nothing applies", () => {
    const r = mergeServerTheme(builtIn, { fonts: server.fonts }, ["tone"], "light");
    expect(r).toEqual({ theme: builtIn, fonts: undefined, ignored: ["fonts"] });
    expect(r.theme).toBe(builtIn);
    expect(mergeServerTheme(builtIn, null, options, "dark")).toEqual({ theme: builtIn, fonts: undefined, ignored: [] });
    expect(mergeServerTheme(builtIn, { tokens: { __proto__: { a: 1 } as never, constructor: { x: 1 } } }, ["constructor"], "light").ignored).toEqual([
      "tokens.constructor",
    ]);
  });

  it("picks the current breakpoint", () => {
    const bp = { sm: 0, md: 600, lg: 1024 };
    expect(currentBreakpoint(bp, 320)).toBe("sm");
    expect(currentBreakpoint(bp, 600)).toBe("md");
    expect(currentBreakpoint(bp, 2000)).toBe("lg");
    expect(currentBreakpoint({ md: 600, lg: 1024 }, 100)).toBe("md");
    expect(currentBreakpoint({}, 100)).toBeUndefined();
  });
});
