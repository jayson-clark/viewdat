import { describe, expect, it } from "vitest";
import { z } from "zod";
import { hasDarkValues } from "@viewdat/catalog/internal";
import { clientCatalog, darkThemeOf, defineCatalog, exportCatalog } from "@viewdat/catalog";
import { defineStd, inlineText, media, richText, std, type Media } from "@viewdat/std";
import { focalCrop, pickSource, placeholderColor, placeholderImage, stdBreakpoints, stdTheme } from "@viewdat/std/client";
import { decodeBlurhash } from "../src/blurhash.js";
import { embedAllowed } from "../src/embed.js";
import { bolder } from "../src/rich.js";
import { stdJson } from "../src/catalog.generated.ts";
import {
  BASE,
  at,
  borderStyle,
  radiusOf,
  spacing,
  surfaceOf,
  toneOf,
  withFont,
  withScheme,
  gapStyle,
  gradientOf,
  keepRatio,
  levelAt,
  levelsOf,
  paddingStyle,
  sizeStyle,
  stackStyle,
} from "../src/layout.js";

const CORE = [
  "Stack",
  "Scroll",
  "Spacer",
  "Divider",
  "Text",
  "RichText",
  "Image",
  "Embed",
  "Region",
  "Video",
  "Icon",
  "Button",
  "TextField",
  "Select",
  "DateField",
  "Checkbox",
  "Switch",
];

describe("catalog", () => {
  it("is std@1 with the core components, bindable inputs, and a11y props", () => {
    expect(std.name).toBe("std");
    expect(std.version).toBe(1);
    expect(Object.keys(std.components).sort()).toEqual([...CORE].sort());
    const json = exportCatalog(std) as any;
    expect(json.components.TextField.props.properties.value).toBeDefined();
    expect(Object.keys(std.tokens)).toEqual(["space", "radius", "tone", "surface", "shadow", "gradient", "textStyle", "breakpoint"]);
    expect(Object.keys((std.components.Button.props as z.ZodObject).shape)).toContain("a11yLabel");
  });

  it("the default theme covers every token value (and its dark values only existing ones)", () => {
    for (const [group, values] of Object.entries(std.tokens)) {
      if (group === "breakpoint") continue; // widths are client configuration, not theme values
      expect(Object.keys(stdTheme[group as keyof typeof stdTheme]).sort()).toEqual(Object.keys(values).sort());
    }
    const dark = darkThemeOf(stdTheme);
    expect(hasDarkValues(stdTheme)).toBe(true);
    expect(dark.tone).not.toEqual(stdTheme.tone);
    expect(Object.keys(dark.tone!)).toEqual(Object.keys(stdTheme.tone));
    expect(dark.space).toBe(stdTheme.space);
    expect(stdBreakpoints).toEqual({ sm: 0, md: 768, lg: 1024 });
    expect(std.breakpoints).toEqual(["sm", "md", "lg"]);
    expect("breakpoint" in stdTheme).toBe(false);
  });

  it("has an up-to-date exported copy for clients (pnpm --filter @viewdat/std gen)", () => {
    expect(stdJson).toEqual(clientCatalog(exportCatalog(std)));
  });

  it("an app composes it next to its own components", () => {
    const app = defineCatalog({
      name: "shop",
      version: 4,
      tokens: { ...Object.fromEntries(Object.entries(std.tokens).map(([g, v]) => [g, Object.keys(v)])) } as any,
      include: [{ catalog: std, adopted: { 1: 3 } }],
      components: { Cart: { kind: "component", since: 1, props: z.object({}), bindable: [], events: {}, children: false, slots: {}, a11y: false } as never },
    });
    expect(Object.keys(app.components).sort()).toEqual([...CORE, "Cart"].sort());
    expect((app.components.Stack as any).since).toBe(3);
  });
});

describe("schemas", () => {
  const stack = std.components.Stack.props as z.ZodObject;

  it("takes tokens only, unless the app lets it take raw values (defineStd({ raw }))", () => {
    const props = { padding: 37, background: "#112233", radius: { base: 3, md: "lg" } };
    expect(std.components.Stack.props.safeParse(props).success).toBe(false);
    expect(Object.keys((std.components.Text.props as z.ZodObject).shape)).not.toContain("fontSize");
    const raw = defineStd({ raw: ["space", "radius", "color", "font"] });
    expect(raw.components.Stack.props.safeParse(props).success).toBe(true);
    expect(raw.components.Stack.props.safeParse({ background: { light: "#fff", dark: "#000" }, borderTop: "#ccc" }).success).toBe(true);
    expect(
      raw.components.Text.props.safeParse({ text: "x", tone: "#c00", fontSize: { base: 18, md: 22 }, fontWeight: "800", fontFamily: "Open Sans" }).success,
    ).toBe(true);
    // Only the groups it lists, and only valid values.
    const spaceOnly = defineStd({ raw: ["space"] });
    expect(spaceOnly.components.Stack.props.safeParse({ padding: 37 }).success).toBe(true);
    expect(spaceOnly.components.Stack.props.safeParse({ background: "#112233" }).success).toBe(false);
    expect(raw.components.Stack.props.safeParse({ background: "red" }).success).toBe(false);
    expect(raw.components.Stack.props.safeParse({ background: "#12345" }).success).toBe(false);
    expect(raw.components.Stack.props.safeParse({ padding: -1 }).success).toBe(false);
    expect(raw.components.Text.props.safeParse({ text: "x", fontFamily: "a;b" }).success).toBe(false);
    // In catalog.json, a raw value is an alternative to the token, so an editor can offer both.
    const json = exportCatalog(raw) as any;
    expect(JSON.stringify(json.components.Stack.props.properties.padding)).toContain('"type":"number"');
    expect(json.components.Text.props.properties.fontSize["x-viewdat-breakpoints"]).toBe(true);
    expect(exportCatalog(defineStd())).toEqual(exportCatalog(std));
  });

  it("an app includes the raw catalog the way it includes std", () => {
    const app = defineCatalog({ name: "sites", version: 1, include: [{ catalog: defineStd({ raw: ["space"] }), adopted: { 1: 1 } }], components: {} });
    expect(app.components.Stack.props.safeParse({ gap: 12 }).success).toBe(true);
  });

  it("resolves raw values, checking them (production doesn't validate)", () => {
    expect(spacing(stdTheme, 37)).toBe(37);
    expect(spacing(stdTheme, -4)).toBe(0);
    expect(radiusOf(stdTheme, 6)).toBe(6);
    expect(surfaceOf(stdTheme, "#abc")).toBe("#abc");
    expect(surfaceOf(stdTheme, "#abc;}body{")).toBe("transparent");
    const pair = { light: "#ffffff", dark: "#000000" };
    expect(surfaceOf(stdTheme, pair)).toBe("#ffffff");
    expect(surfaceOf(withScheme(stdTheme, "dark"), pair)).toBe("#000000");
    expect(withScheme(stdTheme, "dark")).toBe(withScheme(stdTheme, "dark"));
    expect(withScheme(stdTheme, "dark").space).toBe(stdTheme.space);
    // A raw tone: the text on its fill is whichever of black and white contrasts more.
    expect(toneOf(stdTheme, "#1e3a8a")).toEqual({ color: "#1e3a8a", onColor: "#ffffff", subtle: "#1e3a8a" });
    expect(toneOf(stdTheme, "#fde047").onColor).toBe("#000000");
    expect(toneOf(stdTheme, "#nope")).toEqual(stdTheme.tone.neutral);
  });

  it("a node's own font props go over its text style, per breakpoint, keeping the line height's proportion", () => {
    const body = stdTheme.textStyle.body;
    expect(withFont(body, {}, BASE)).toBe(body);
    expect(withFont(body, { fontSize: 20 }, BASE)).toEqual({ ...body, size: 20, lineHeight: 30 });
    expect(withFont(body, { fontSize: 20, lineHeight: 22, fontWeight: "800", letterSpacing: -0.5, fontFamily: "Inter" }, BASE)).toEqual({
      size: 20,
      lineHeight: 22,
      weight: "800",
      letterSpacing: -0.5,
      family: "Inter",
    });
    expect(withFont(body, { fontSize: { base: 14, md: 18 } }, levelAt(["sm", "md", "lg"], 2)).size).toBe(18);
    expect(withFont(body, { fontFamily: "x;y", fontWeight: "950" }, BASE)).toEqual(body);
  });

  it("layout props take plain values and breakpoint maps", () => {
    expect(stack.safeParse({ gap: "md", direction: { base: "column", md: "row" } }).success).toBe(true);
    expect(stack.safeParse({ gap: { base: "sm", lg: "xl" }, width: { base: "fill", md: { fixed: 320 } }, height: { fraction: 0.5 } }).success).toBe(true);
    expect(stack.safeParse({ gap: "huge" }).success).toBe(false);
    expect(stack.safeParse({ direction: { md: "row" } }).success).toBe(false); // base is required
    expect(stack.safeParse({ gap: { base: "sm", xl: "md" } }).success).toBe(false); // xl is not a std breakpoint
  });

  it("a border is a surface color or none", () => {
    expect(stack.safeParse({ border: "border", borderTop: "none", borderEnd: { base: "none", md: "raised" } }).success).toBe(true);
    expect(stack.safeParse({ borderStart: "primary" }).success).toBe(false);
  });

  it("an Image's width is fill, fixed, or a fraction: it has no content to hug", () => {
    const image = std.components.Image.props as z.ZodObject;
    const m = { src: "a.jpg", width: 3, height: 2, alt: "" };
    for (const width of ["fill", { fixed: 120 }, { fraction: 0.5 }, { base: "fill", md: { fixed: 320 } }])
      expect(image.safeParse({ media: m, width }).success).toBe(true);
    expect(image.safeParse({ media: m, width: "hug" }).success).toBe(false);
    expect(image.safeParse({ media: m, width: { base: "fill", md: "hug" } }).success).toBe(false);
  });

  it("Text's text is a string or inline runs, with rich text's marks and links", () => {
    const text = std.components.Text.props as z.ZodObject;
    expect(text.safeParse({ text: "plain" }).success).toBe(true);
    expect(text.safeParse({ text: [{ text: "see " }, { text: "docs", marks: ["bold"], link: { do: "navigate", to: "/docs" } }] }).success).toBe(true);
    expect(text.safeParse({ text: [{ text: "x", marks: ["shout"] }] }).success).toBe(false);
    expect(text.safeParse({ text: [{ marks: ["bold"] }] }).success).toBe(false);
    expect(text.safeParse({ text: { base: "a", md: "b" } }).success).toBe(false);
    expect(inlineText().safeParse([{ text: "a", link: { do: "openUrl", url: "https://x.test" } }]).success).toBe(true);
  });

  it("a run takes a tone, a highlight, and a text style: tokens, and raw values only where the catalog takes them", () => {
    const run = (r: object) => ({ text: [{ text: "x", ...r }] });
    const tokens = std.components.Text.props as z.ZodObject;
    const raw = defineStd({ raw: ["color", "font"] }).components.Text.props as z.ZodObject;
    for (const r of [{ tone: "danger" }, { highlight: "warning" }, { textStyle: "label" }, { tone: "muted", highlight: "primary", textStyle: "caption" }]) {
      expect(tokens.safeParse(run(r)).success).toBe(true);
      expect(raw.safeParse(run(r)).success).toBe(true);
    }
    for (const r of [
      { tone: "#ff0000" },
      { highlight: { light: "#fff", dark: "#000" } },
      { fontSize: 20 },
      { fontFamily: "Brand" },
      { fontWeight: "800" },
      { letterSpacing: 1 },
    ]) {
      expect(raw.safeParse(run(r)).success).toBe(true);
      // Without raw values, the fields are tokens only, and raw font fields aren't the run's: they are left out.
      const parsed = tokens.safeParse(run(r));
      if (parsed.success) expect((parsed.data as { text: object[] }).text[0]).toEqual({ text: "x" });
    }
    expect(tokens.safeParse(run({ tone: "#ff0000" })).success).toBe(false);
    for (const r of [{ tone: "#nope" }, { textStyle: 3 }, { fontSize: -1 }, { fontWeight: "450" }, { fontFamily: "a;b" }])
      expect(raw.safeParse(run(r)).success).toBe(false);
    // A run's line height is its paragraph's.
    expect((raw.parse(run({ lineHeight: 30 })) as { text: object[] }).text[0]).toEqual({ text: "x" });
    // The same schemas for custom components, by raw groups.
    expect(inlineText({ raw: ["color"] }).safeParse([{ text: "a", tone: "#123456" }]).success).toBe(true);
    expect(inlineText().safeParse([{ text: "a", tone: "#123456" }]).success).toBe(false);
    expect(richText({ raw: ["color"] }).safeParse({ blocks: [{ type: "paragraph", content: [{ text: "a", highlight: "#ffee00" }] }] }).success).toBe(true);
    expect(inlineText({ raw: ["color", "space"] })).toBe(inlineText({ raw: ["color"] }));
    const exported = exportCatalog(defineStd({ raw: ["color"] })) as any;
    const props = exported.components.Text.props.properties.text.anyOf[1].items.properties;
    expect(props.tone.anyOf[0]).toEqual({ $ref: "#/$defs/tokens.tone" });
    expect(props.textStyle).toEqual({ $ref: "#/$defs/tokens.textStyle" });
    expect(JSON.stringify(exported.components.RichText.props.properties.content)).toContain('"highlight"');
  });

  it("bold is CSS's bolder over the text's weight", () => {
    expect(["100", "300", "400", "500", 600, "700", "900", undefined, "normal", "bold"].map(bolder)).toEqual([
      "400",
      "400",
      "700",
      "700",
      "900",
      "900",
      "900",
      "700",
      "700",
      "900",
    ]);
  });

  it("rich text accepts the format, with nested lists and link actions", () => {
    const ok = richText().safeParse({
      blocks: [
        { type: "heading", level: 2, content: [{ text: "Hi" }] },
        {
          type: "paragraph",
          content: [
            { text: "see ", marks: ["bold", "italic"] },
            { text: "docs", link: { do: "navigate", to: "/docs" } },
          ],
        },
        {
          type: "list",
          ordered: true,
          items: [
            [
              { type: "paragraph", content: [{ text: "one" }] },
              { type: "list", items: [[{ type: "paragraph" }]] },
            ],
          ],
        },
        { type: "quote", content: [{ text: "q" }] },
        { type: "code", language: "ts", content: [{ text: "x" }] },
      ],
    });
    expect(ok.success).toBe(true);
    expect(richText().safeParse({ blocks: [{ type: "heading", level: 9 }] }).success).toBe(false);
    expect(richText().safeParse({ blocks: [{ type: "paragraph", content: [{ text: "x", marks: ["blink"] }] }] }).success).toBe(false);
    expect(richText().safeParse({ blocks: [{ type: "paragraph", content: [{ text: "x", link: { to: "/" } }] }] }).success).toBe(false);
  });

  it("rich text has dividers, ordered lists that count from a start, and blocks with their own alignment", () => {
    const ok = richText().safeParse({
      blocks: [
        { type: "heading", level: 1, align: "center", content: [{ text: "T" }] },
        { type: "divider" },
        { type: "paragraph", align: "end" },
        { type: "quote", align: "start" },
        { type: "list", ordered: true, start: 0, items: [[{ type: "divider" }]] },
      ],
    });
    expect(ok.success).toBe(true);
    expect(richText().safeParse({ blocks: [{ type: "paragraph", align: "justify" }] }).success).toBe(false);
    expect(richText().safeParse({ blocks: [{ type: "list", start: -1, items: [] }] }).success).toBe(false);
    expect(richText().safeParse({ blocks: [{ type: "list", start: 1.5, items: [] }] }).success).toBe(false);
  });

  it("media requires its size and alt, and validates focal and placeholder", () => {
    const m = { src: "a.jpg", width: 100, height: 50, alt: "" };
    expect(media().safeParse(m).success).toBe(true);
    expect(media().safeParse({ ...m, focal: [0.5, 0.2], placeholder: { blurhash: "LKO2" }, sources: [{ width: 50, src: "b.jpg" }] }).success).toBe(true);
    expect(media().safeParse({ ...m, focal: [2, 0] }).success).toBe(false);
    expect(media().safeParse({ src: "a.jpg", alt: "" }).success).toBe(false);
  });
});

describe("breakpoint resolution", () => {
  const order = std.breakpoints;
  it("each level applies from its breakpoint up, in the catalog's order", () => {
    const v = { base: "a", md: "c" };
    expect([0, 1, 2, 3].map((i) => at(v, levelAt(order, i)))).toEqual(["a", "a", "c", "c"]);
    expect(at("x", levelAt(order, 3))).toBe("x");
    expect(at(undefined, levelAt(order, 2))).toBeUndefined();
    expect(levelAt(order, 0)).toBe(BASE);
  });

  it("finds the levels a node uses, its own and its parent's", () => {
    expect(levelsOf({ gap: "md" }, null, order)).toEqual([]);
    expect(levelsOf({ gap: { base: "sm", lg: "xl" }, width: { base: "fill", md: "hug" } }, null, order)).toEqual([2, 3]);
    expect(levelsOf({}, { direction: { base: "row", sm: "column" }, gap: { base: "sm", lg: "md" } }, order)).toEqual([1]);
    // The parent's gap matters to a fraction only.
    expect(levelsOf({ width: { fraction: 0.5 } }, { direction: "row", gap: { base: "sm", lg: "md" } }, order)).toEqual([3]);
  });

  it("stack and size styles resolve tokens and the parent's axis", () => {
    const style = stackStyle(
      {
        direction: { base: "column", md: "row" },
        gap: { base: "sm", md: "lg" },
        padding: "md",
        paddingX: "xl",
        align: "center",
        justify: "between",
        wrap: true,
      },
      stdTheme,
      levelAt(order, 2),
    );
    expect(style).toMatchObject({
      flexDirection: "row",
      gap: 24,
      paddingTop: 16,
      paddingInlineStart: 32,
      alignItems: "center",
      justifyContent: "space-between",
      flexWrap: "wrap",
    });
    const inRow = (p: object) => sizeStyle(p, { direction: "row" }, stdTheme, BASE);
    const inColumn = (p: object) => sizeStyle(p, { direction: "column" }, stdTheme, BASE);
    expect(inRow({ width: "fill" })).toMatchObject({ flexGrow: 1, flexBasis: 0 });
    expect(inColumn({ width: "fill" })).toEqual({ alignSelf: "stretch" });
    expect(inRow({ height: "fill" })).toEqual({ alignSelf: "stretch" });
    expect(inRow({ width: { fixed: 120 } })).toEqual({ width: 120, flexShrink: 0 });
    expect(inColumn({ width: { fraction: 0.5 } })).toEqual({ width: "50%" });
    expect(inColumn({ height: { fraction: 0.25 } })).toEqual({ height: "25%", flexShrink: 0 });
    expect(inColumn({ width: "hug" })).toEqual({ alignSelf: "flex-start" });
    expect(sizeStyle({ width: "hug" }, { direction: "column", align: "center" }, stdTheme, BASE)).toEqual({ alignSelf: "center" });
    expect(sizeStyle({ width: "hug" }, { direction: "column", align: "stretch" }, stdTheme, BASE)).toEqual({ alignSelf: "flex-start" });
    expect(sizeStyle({ width: "fill", minWidth: 10, maxHeight: { base: 5, md: 9 } }, null, stdTheme, levelAt(order, 2))).toEqual({
      width: "100%",
      minWidth: 10,
      maxHeight: 9,
    });
  });

  it("a node that keeps its ratio isn't stretched across a row, but still follows the row's alignment", () => {
    expect(keepRatio({ direction: "row" }, BASE)).toEqual({ alignSelf: "flex-start" });
    expect(keepRatio({ direction: "row", align: "stretch" }, BASE)).toEqual({ alignSelf: "flex-start" });
    expect(keepRatio({ direction: "row", align: { base: "start", md: "center" } }, levelAt(order, 2))).toEqual({ alignSelf: "center" });
    expect(keepRatio({ direction: { base: "column", md: "row" } }, BASE)).toEqual({});
    expect(keepRatio(null, BASE)).toEqual({});
  });

  it("gaps: an axis wins over `gap`, and a container with either never mixes the shorthand in", () => {
    expect(gapStyle({ gap: "md" }, stdTheme, BASE)).toEqual({ gap: 16 });
    expect(gapStyle({ gap: "md", gapY: "xl" }, stdTheme, BASE)).toEqual({ columnGap: 16, rowGap: 32 });
    expect(gapStyle({ gapX: "xs" }, stdTheme, BASE)).toEqual({ columnGap: 4 });
    // gapY only from md: below it, both parts still come from `gap`.
    const p = { gap: "sm", gapY: { base: "sm", md: "lg" } };
    expect(gapStyle(p, stdTheme, BASE)).toEqual({ columnGap: 8, rowGap: 8 });
    expect(gapStyle(p, stdTheme, levelAt(order, 2))).toEqual({ columnGap: 8, rowGap: 24 });
    // A fraction leaves room for the gap along its own axis.
    expect(sizeStyle({ width: { fraction: 0.5 } }, { direction: "row", gap: "xl", gapX: "md" }, stdTheme, BASE)).toEqual({
      width: "calc(50% - 8px)",
      flexShrink: 0,
    });
    expect(sizeStyle({ height: { fraction: 0.5 } }, { direction: "column", gapX: "xl", gapY: "md" }, stdTheme, BASE)).toMatchObject({
      height: "calc(50% - 8px)",
    });
    expect(levelsOf({ width: { fraction: 0.5 } }, { direction: "row", gapX: { base: "sm", lg: "md" } }, order)).toEqual([3]);
  });

  it("padding: a side wins over its axis, and an axis over all, each resolved at the level first", () => {
    const sides = (p: object, level = BASE) => paddingStyle(p, stdTheme, level);
    expect(sides({ padding: "sm" })).toEqual({ paddingTop: 8, paddingBottom: 8, paddingInlineStart: 8, paddingInlineEnd: 8 });
    expect(sides({ padding: "sm", paddingY: "md", paddingTop: "xl", paddingEnd: "none" })).toEqual({
      paddingTop: 32,
      paddingBottom: 16,
      paddingInlineStart: 8,
      paddingInlineEnd: 0,
    });
    // Only the sides given.
    expect(sides({ paddingBottom: "lg", paddingStart: "xs" })).toEqual({ paddingBottom: 24, paddingInlineStart: 4 });
    // A side set at `base` still wins over `padding` set at a wider breakpoint.
    const p = { padding: { base: "sm", md: "xl" }, paddingTop: { base: "none" }, paddingX: { base: "xs", lg: "lg" } };
    expect(sides(p, levelAt(order, 2))).toEqual({ paddingTop: 0, paddingBottom: 32, paddingInlineStart: 4, paddingInlineEnd: 4 });
    expect(sides(p, levelAt(order, 3))).toMatchObject({ paddingTop: 0, paddingInlineStart: 24 });
  });

  it("borders: a side's own color over `border`, one side at a time, per breakpoint", () => {
    const side = (key: string, color: string) => ({ [`${key}Width`]: 1, [`${key}Style`]: "solid", [`${key}Color`]: color });
    expect(borderStyle({ borderBottom: "border" }, stdTheme, BASE)).toEqual(side("borderBottom", "#d4d4d8"));
    expect(borderStyle({ border: "border", borderStart: "sunken" }, stdTheme, BASE)).toEqual({
      ...side("borderTop", "#d4d4d8"),
      ...side("borderBottom", "#d4d4d8"),
      ...side("borderInlineStart", "#e4e4e7"),
      ...side("borderInlineEnd", "#d4d4d8"),
    });
    // All round but the bottom.
    expect(Object.keys(borderStyle({ border: "border", borderBottom: "none" }, stdTheme, BASE)).filter((k) => k.startsWith("borderBottom"))).toEqual([]);
    // A sidebar's rule only once it sits beside the content.
    const p = { borderEnd: { base: "none", md: "border" } };
    expect(borderStyle(p, stdTheme, BASE)).toEqual({});
    expect(borderStyle(p, stdTheme, levelAt(order, 2))).toEqual(side("borderInlineEnd", "#d4d4d8"));
    expect(borderStyle({}, stdTheme, BASE)).toEqual({});
  });

  it("a gradient is the theme's linear-gradient, in the color scheme, and only ever a gradient", () => {
    expect(gradientOf(stdTheme, "primary")).toBe("linear-gradient(180deg, #dbeafe, #ffffff)");
    expect(gradientOf(darkThemeOf(stdTheme), "primary")).toBe("linear-gradient(180deg, #1e3a8a, #09090b)");
    // No dark value of its own: the light one.
    expect(gradientOf(darkThemeOf(stdTheme), "scrim")).toBe(stdTheme.gradient.scrim);
    expect(gradientOf(stdTheme, "none")).toBeUndefined();
    expect(gradientOf(stdTheme, undefined)).toBeUndefined();
    const theme = (value: unknown) => ({ ...stdTheme, gradient: { ...stdTheme.gradient, primary: value } });
    expect(gradientOf(theme("linear-gradient(90deg, red, url(https://t.example/x.png))"), "primary")).toBeUndefined();
    expect(gradientOf(theme("url(https://t.example/x.png)"), "primary")).toBeUndefined();
    expect(gradientOf(theme({ angle: 90 }), "primary")).toBeUndefined();
    // A theme from before the group existed gets the default values.
    const { gradient: _, ...older } = stdTheme;
    expect(gradientOf(older, "subtle")).toBe(stdTheme.gradient.subtle);
    // Per breakpoint, over the background color; over a background image it is a layer of its own instead.
    const p = { background: "raised", gradient: { base: "none", md: "subtle" } };
    expect(stackStyle(p, stdTheme, BASE)).not.toHaveProperty("backgroundImage");
    expect(stackStyle(p, stdTheme, levelAt(order, 2))).toMatchObject({ backgroundColor: "#f4f4f5", backgroundImage: stdTheme.gradient.subtle });
    expect(stackStyle({ ...p, backgroundImage: {} }, stdTheme, levelAt(order, 2))).not.toHaveProperty("backgroundImage");
  });

  it("a card's border, shadow, and clipping come from the theme's tokens", () => {
    expect(stackStyle({ border: "border", shadow: "sm", radius: "lg", clip: true }, stdTheme, BASE)).toMatchObject({
      borderTopWidth: 1,
      borderTopColor: "#d4d4d8",
      borderInlineEndStyle: "solid",
      boxShadow: "0 1px 3px rgba(0, 0, 0, 0.12)",
      borderRadius: 16,
      overflow: "hidden",
    });
    // The shadow of a dark card on a light page is a light page's.
    expect(stackStyle({ shadow: "sm" }, darkThemeOf(stdTheme), BASE, stdTheme).boxShadow).toBe("0 1px 3px rgba(0, 0, 0, 0.12)");
    // A theme without the group (an app theme from before it existed) gets the default values.
    const { shadow: _, ...older } = stdTheme;
    expect(stackStyle({ shadow: "sm" }, older, BASE).boxShadow).toBe("0 1px 3px rgba(0, 0, 0, 0.12)");
  });

  it("reverse changes the order of the children, not the edge they are packed at", () => {
    const at2 = (p: object, level = levelAt(order, 2)) => {
      const { flexDirection, justifyContent } = stackStyle(p, stdTheme, level);
      return [flexDirection, justifyContent];
    };
    const p = { direction: { base: "column", md: "row" }, reverse: { base: false, md: true } };
    expect(at2(p, BASE)).toEqual(["column", undefined]);
    expect(at2(p)).toEqual(["row-reverse", "flex-end"]);
    expect(at2({ ...p, justify: "end" })).toEqual(["row-reverse", "flex-start"]);
    expect(at2({ ...p, justify: "between" })).toEqual(["row-reverse", "space-between"]);
  });

  it("fractions leave room for the parent's gap, along its axis only", () => {
    const row = { direction: "row" as const, gap: { base: "md", lg: "lg" } };
    const half = { width: { fraction: 0.5 }, height: { fraction: 0.5 } };
    expect(sizeStyle(half, row, stdTheme, BASE)).toEqual({ width: "calc(50% - 8px)", flexShrink: 0, height: "50%" });
    expect(sizeStyle(half, row, stdTheme, levelAt(order, 3)).width).toBe("calc(50% - 12px)");
    expect(sizeStyle({ width: { fraction: 1 } }, row, stdTheme, BASE).width).toBe("100%");
    // Native: a percentage of the measured size, plain until it is measured.
    expect(sizeStyle(half, { ...row, content: null }, stdTheme, BASE).width).toBe("50%");
    expect(sizeStyle(half, { ...row, content: { width: 800, height: 100 } }, stdTheme, BASE).width).toBe("49%");
    for (const width of [320, 797, 1023.5]) {
      const third = sizeStyle({ width: { fraction: 1 / 3 } }, { ...row, content: { width, height: 0 } }, stdTheme, BASE).width as string;
      const line = (3 * Number.parseFloat(third) * width) / 100 + 32;
      expect(line).toBeLessThanOrEqual(width);
      expect(line).toBeGreaterThan(width - 0.1);
    }
  });
});

describe("media", () => {
  const m: Media = {
    src: "full.jpg",
    width: 2400,
    height: 1600,
    alt: "",
    sources: [
      { width: 1280, src: "1280.jpg" },
      { width: 640, src: "640.jpg" },
    ],
  };

  it("picks the smallest source that covers the rendered pixels, else the widest", () => {
    expect(pickSource(m, 300)).toBe("640.jpg");
    expect(pickSource(m, 640)).toBe("640.jpg");
    expect(pickSource(m, 641)).toBe("1280.jpg");
    expect(pickSource(m, 1800)).toBe("full.jpg");
    expect(pickSource(m, 9000)).toBe("full.jpg");
    expect(pickSource({ ...m, sources: undefined }, 10)).toBe("full.jpg");
  });

  it("crops around the focal point without leaving the image", () => {
    const wide = { src: "a", width: 400, height: 200, alt: "" };
    // A square box over a 2:1 image: 200x200 shows a 200px-wide slice of the 400px-wide scaled image.
    expect(focalCrop({ width: 200, height: 200 }, wide)).toEqual({ width: 400, height: 200, left: -100, top: 0 });
    expect(focalCrop({ width: 200, height: 200 }, { ...wide, focal: [0, 0.5] })).toMatchObject({ left: 0 });
    expect(focalCrop({ width: 200, height: 200 }, { ...wide, focal: [1, 0.5] })).toMatchObject({ left: -200 });
    expect(focalCrop({ width: 200, height: 200 }, { ...wide, focal: [0.75, 0.5] })).toMatchObject({ left: -200 });
  });

  it("decodes a blurhash as the reference implementation does, to a PNG at the image's aspect ratio", () => {
    const hash = "LKO2?U%2Tw=w]~RBVZRi};RPxuwH";
    const px = decodeBlurhash(hash, 8, 6)!;
    const at = (x: number, y: number) => [...px.slice((y * 8 + x) * 3, (y * 8 + x) * 3 + 3)];
    // Values from the woltapp/blurhash reference decoder.
    expect(at(0, 0)).toEqual([251, 193, 161]);
    expect(at(4, 3)).toEqual([196, 161, 159]);
    expect(at(7, 5)).toEqual([194, 182, 173]);
    expect(decodeBlurhash("LKO2?U%2Tw=w]~RBVZRi};RPxuw", 8, 6)).toBeNull(); // one character short
    expect(decodeBlurhash('LKO2?U%2Tw=w]~RBVZRi};RPxu"H', 8, 6)).toBeNull(); // not base 83

    const uri = placeholderImage({ ...m, width: 1600, height: 800, placeholder: { blurhash: hash } })!;
    const png = Buffer.from(uri.replace("data:image/png;base64,", ""), "base64");
    expect([...png.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([32, 16]); // IHDR: 32 x 16
    expect(placeholderImage({ ...m, width: 800, height: 1600, placeholder: { blurhash: hash } })).toMatch(/^data:image\/png;base64,/);
    expect(placeholderImage({ ...m, placeholder: { color: "#123456" } })).toBeUndefined();
    expect(placeholderImage({ ...m, placeholder: { blurhash: "nope" } })).toBeUndefined();
  });

  it("shows a color placeholder, or the average color of a blurhash", () => {
    expect(placeholderColor({ ...m, placeholder: { color: "#123456" } })).toBe("#123456");
    // The four characters after the size and quantisation characters hold the average color (sRGB).
    expect(placeholderColor({ ...m, placeholder: { blurhash: "LKO2?U%2Tw=w]~RBVZRi};RPxuwH" } })).toBe("rgb(209, 178, 163)");
    expect(placeholderColor({ ...m, placeholder: { blurhash: "L" } })).toBeUndefined();
    expect(placeholderColor(m)).toBeUndefined();
    for (const color of ["tomato", "rgb(1 2 3 / 50%)", "#FFF8"]) expect(placeholderColor({ ...m, placeholder: { color } })).toBe(color);
    for (const color of ["red;inset:0", "url(https://x.test/t)", "var(--x)", ""]) expect(placeholderColor({ ...m, placeholder: { color } })).toBeUndefined();
  });
});

describe("embedAllowed", () => {
  it("allows a page under an allowed URL, or with an allowed scheme, the way the client allows URLs", () => {
    const allow = ["https://www.google.com/maps/embed", "https://player.example.com:8443", "https:"];
    expect(embedAllowed("https://www.google.com/maps/embed?pb=1", allow.slice(0, 2))).toBe(true);
    expect(embedAllowed("https://www.google.com/maps/embed/v1/place", allow.slice(0, 2))).toBe(true);
    expect(embedAllowed("https://www.google.com/maps/embedded", allow.slice(0, 2))).toBe(false);
    expect(embedAllowed("https://www.google.com/search", allow.slice(0, 2))).toBe(false);
    expect(embedAllowed("http://www.google.com/maps/embed", allow.slice(0, 2))).toBe(false);
    expect(embedAllowed("https://player.example.com/x", allow.slice(0, 2))).toBe(false);
    expect(embedAllowed("https://player.example.com:8443/x", allow.slice(0, 2))).toBe(true);
    expect(embedAllowed("https://anything.example/", allow)).toBe(true);
    expect(embedAllowed("https://www.google.com/maps/embed/../../search", allow.slice(0, 2))).toBe(false);
    expect(embedAllowed("https://www.google.com@evil.test/maps/embed", allow.slice(0, 2))).toBe(false);
    // Only web pages, absolute, and only when the app names some.
    expect(embedAllowed("javascript:alert(1)", ["javascript:"])).toBe(false);
    expect(embedAllowed("/maps/embed", allow)).toBe(false);
    expect(embedAllowed("https://a.example/", undefined)).toBe(false);
    expect(embedAllowed(42, allow)).toBe(false);
    expect(embedAllowed("https://a.example/x", (u) => u.hostname === "a.example")).toBe(true);
    expect(
      embedAllowed("https://a.example/x", () => {
        throw new Error("no");
      }),
    ).toBe(false);
  });
});
