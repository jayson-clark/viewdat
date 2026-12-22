// @vitest-environment jsdom
// biome-ignore-all lint/correctness/noComponentHookFactories: the registry's components close over the test's fixtures.
// biome-ignore-all lint/correctness/noReactNativeRawText: react-native is mocked here; these elements render to the DOM.
// `react-native` can't load under Node, so (as the other native tests do)
// react-native is mocked with DOM elements; `render` turns what they render into the host tree.
import { cleanup, render as mount } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createElement, type ReactElement, type ReactNode } from "react";
import { defineTheme } from "@viewdat/catalog";
import { createRegistry, useTheme } from "@viewdat/react";
import { catalog, doc } from "../../react/test/fixtures.js";

vi.mock("react-native", () => ({
  Platform: { OS: "ios", select: (o: Record<string, unknown>) => o.ios ?? o.default },
  AppState: { currentState: "active", addEventListener: () => ({ remove: () => {} }) },
  Appearance: { getColorScheme: () => "light", addChangeListener: () => ({ remove: () => {} }) },
  AccessibilityInfo: { isReduceMotionEnabled: async () => false, addEventListener: () => ({ remove: () => {} }) },
  Dimensions: { get: () => ({ width: 400, height: 800 }), addEventListener: () => ({ remove: () => {} }) },
  View: (p: { children?: ReactNode }) => createElement("div", null, p.children),
}));

const { renderMatrixNative, snapshotName } = await import("@viewdat/react-native/testing");
const { normalizeTree } = await import("../src/normalize-tree.js");

afterEach(cleanup);

/** The DOM the mocked components render, as the `{ type, props, children }` tree a test renderer returns. */
function toTree(el: Element): unknown {
  const props: Record<string, unknown> = {};
  for (const a of el.getAttributeNames()) props[a] = el.getAttribute(a);
  const children = [...el.childNodes].map((n) => (n.nodeType === 3 ? n.textContent! : toTree(n as Element)));
  return { type: el.tagName.toLowerCase(), props, children };
}
const render = (element: ReactElement) => {
  const { container } = mount(element);
  const tree = toTree(container.firstElementChild!);
  cleanup();
  return tree;
};

const BREAKPOINTS = { sm: 0, md: 600, lg: 900 };
const noop = () => null;
const registry = createRegistry(catalog, {
  Stack: ({ children }) => createElement("div", null, children),
  Text: ({ props }) => {
    const t = useTheme() as { tone?: Record<string, string> };
    return createElement("span", { "data-color": t.tone?.primary, onClick: () => {} }, props.text);
  },
  Button: noop,
  TextField: noop,
  List: noop,
});
const page = doc({
  type: "Stack",
  id: "root",
  children: [
    { type: "Text", id: "size", props: { text: { $env: "breakpoint" } } },
    { type: "Text", id: "wide", props: { text: "wide only" }, visible: { $env: "breakpoint", eq: "lg" } },
  ],
});
const brand = defineTheme(catalog, { tone: { neutral: "#666", primary: "#00f", danger: "#f00" } });
const plain = defineTheme(catalog, { tone: { neutral: "#666", primary: "#000", danger: "#f00" } });

describe("renderMatrixNative", () => {
  it("renders every width x theme with `$env` and the theme read", async () => {
    const out = await renderMatrixNative(page, { registry, render, breakpoints: BREAKPOINTS, widths: { phone: 390, desktop: 1000 }, themes: { brand, plain } });
    expect(out.map((e) => e.name)).toEqual([
      "phone 390px breakpoint=sm orientation=portrait theme=brand",
      "phone 390px breakpoint=sm orientation=portrait theme=plain",
      "desktop 1000px breakpoint=lg orientation=landscape theme=brand",
      "desktop 1000px breakpoint=lg orientation=landscape theme=plain",
    ]);
    const text = (i: number) => JSON.stringify(out[i]!.tree);
    expect(text(0)).toContain('"sm"');
    expect(text(0)).not.toContain("wide only");
    expect(text(2)).toContain('"lg"');
    expect(text(2)).toContain("wide only");
    expect(text(0)).toContain('"data-color":"#00f"');
    expect(text(1)).toContain('"data-color":"#000"');
  });

  it("snapshots", async () => {
    for (const e of await renderMatrixNative(page, { registry, render, breakpoints: BREAKPOINTS, widths: [390, 1000], themes: { brand } })) {
      expect(e.tree).toMatchSnapshot(e.name);
    }
  });

  it("varies the rest of the environment", async () => {
    const out = await renderMatrixNative(page, { registry, render, widths: [400], env: [{}, { colorScheme: "dark" }] });
    expect(out.map((e) => e.env)).toEqual([{ orientation: "portrait" }, { orientation: "portrait", colorScheme: "dark" }]);
  });
});

describe("helpers", () => {
  it("names a rendering", () => {
    expect(snapshotName({ width: "390", px: 390, env: { breakpoint: "sm" }, theme: "" })).toBe("390px breakpoint=sm");
  });
  it("normalizeTree drops function props and sorts keys", () => {
    expect(normalizeTree({ type: "View", props: { z: 1, onPress: () => {}, a: undefined, b: { y: 1, x: 2 } }, children: ["hi"] })).toEqual({
      type: "View",
      props: { b: { x: 2, y: 1 }, z: 1 },
      children: ["hi"],
    });
    expect(normalizeTree(null)).toBeNull();
  });
});
