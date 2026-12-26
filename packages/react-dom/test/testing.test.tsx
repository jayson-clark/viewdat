// biome-ignore-all lint/correctness/noComponentHookFactories: the registry's components close over the test's fixtures.
import { describe, expect, it } from "vitest";
import { defineTheme } from "@viewdat/catalog";
import { createRegistry, useTheme } from "@viewdat/react";
import { renderMatrix, snapshotName } from "@viewdat/react-dom/testing";
import { formatHtml } from "../src/format-html.js";
import { catalog, doc } from "../../react/test/fixtures.js";

const BREAKPOINTS = { sm: 0, md: 600, lg: 900 };
const noop = () => null;
const registry = createRegistry(catalog, {
  Stack: ({ children, props }) => <div data-gap={props.gap}>{children}</div>,
  Text: ({ props }) => {
    const t = useTheme() as { tone?: Record<string, string> };
    return <p style={{ color: t.tone?.primary }}>{props.text}</p>;
  },
  Button: noop,
  TextField: noop,
  List: noop,
});
const page = doc({
  type: "Stack",
  id: "root",
  props: { gap: 8 },
  children: [
    { type: "Text", id: "size", props: { text: { $env: "breakpoint" } } },
    { type: "Text", id: "wide", props: { text: "wide only" }, visible: { $env: "breakpoint", eq: "lg" } },
    { type: "Text", id: "dark", props: { text: "dark only" }, visible: { $env: "colorScheme", eq: "dark" } },
  ],
});

describe("renderMatrix", () => {
  it("renders every width x env x theme, and the breakpoint shows in the output", () => {
    const themes = {
      brand: defineTheme(catalog, { tone: { neutral: "#666", primary: "#00f", danger: "#f00" } }),
      plain: defineTheme(catalog, { tone: { neutral: "#666", primary: "#000", danger: "#f00" } }),
    };
    const out = renderMatrix(page, {
      registry,
      breakpoints: BREAKPOINTS,
      widths: { phone: 390, tablet: 700, desktop: 1000 },
      env: [{}, { colorScheme: "dark" }],
      themes,
    });
    expect(out).toHaveLength(12);
    expect(new Set(out.map((e) => e.name)).size).toBe(12);
    const at = (px: number, theme: string, scheme?: string) => out.find((e) => e.px === px && e.theme === theme && e.env.colorScheme === scheme)!;
    expect(at(390, "brand").html).toContain("sm");
    expect(at(700, "brand").html).toContain("md");
    expect(at(1000, "brand").html).toContain("lg");
    // `visible` on a breakpoint is CSS: the node is in the markup, hidden at the other breakpoints.
    expect(at(700, "brand").html).toContain('class="viewdat-hide-0-600 viewdat-hide-600-900"');
    expect(at(1000, "brand").html).toContain("@media (min-width:900px)");
    expect(at(1000, "brand").html).not.toContain("dark only");
    expect(at(1000, "brand", "dark").html).toContain("dark only");
    expect(at(1000, "brand").html).toContain("color:#00f");
    expect(at(1000, "plain").html).toContain("color:#000");
    expect(at(1000, "plain").env).toEqual({ breakpoint: "lg", orientation: "landscape" });
  });

  it("snapshots", () => {
    const themes = { brand: defineTheme(catalog, { tone: { neutral: "#666", primary: "#00f", danger: "#f00" } }) };
    for (const e of renderMatrix(page, { registry, breakpoints: BREAKPOINTS, widths: [390, 1000], themes })) {
      expect(e.html).toMatchSnapshot(e.name);
    }
  });

  it("names a rendering from its width, env and theme", () => {
    expect(snapshotName({ width: "390", px: 390, env: { breakpoint: "sm" }, theme: "" })).toBe("390px breakpoint=sm");
    expect(snapshotName({ width: "phone", px: 390, env: { colorScheme: "dark", breakpoint: "sm" }, theme: "brand" })).toBe(
      "phone 390px breakpoint=sm colorScheme=dark theme=brand",
    );
  });

  it("is deterministic across renders", () => {
    const run = () => renderMatrix(page, { registry, breakpoints: BREAKPOINTS, widths: [700] })[0]!.html;
    expect(run()).toBe(run());
  });
});

describe("formatHtml", () => {
  it("indents, sorts attributes, drops comments, keeps raw text, and renames ids", () => {
    const html = '<div id="_R_1a_" class="b" aria-label="x"><!-- --><label for="_R_1a_">hi</label><input type="text"/><style>.a{b:c}</style></div>';
    expect(formatHtml(html)).toBe(
      [
        '<div aria-label="x" class="b" id="id-1">',
        '  <label for="id-1">',
        "    hi",
        "  </label>",
        '  <input type="text" />',
        "  <style>",
        "    .a{b:c}",
        "  </style>",
        "</div>",
      ].join("\n"),
    );
  });
});
