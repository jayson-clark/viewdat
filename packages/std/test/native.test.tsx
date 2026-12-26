// @vitest-environment jsdom
// biome-ignore-all lint/correctness/noReactNativeRawText: react-native is mocked here; these elements render to the DOM.
// The std native registry under a mocked `react-native` (it can't load under Node): host components render
// DOM elements that carry the props the tests assert on, as data attributes.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import type { Document, Node as RNode, Value } from "@viewdat/protocol";

const rn = vi.hoisted(() => {
  type Listener = (...args: unknown[]) => void;
  const dimensions = new Set<Listener>();
  return {
    os: "ios",
    reduceMotion: false,
    measured: 832,
    window: { width: 400, height: 800 },
    dimensions,
    setWindow(w: { width: number; height: number }) {
      this.window = w;
      for (const l of [...dimensions]) l({ window: w });
    },
  };
});

/** A stand-in for react-native-webview's view: the props it last rendered with are `webViewProps.current`. */
const webViewProps: { current: any } = { current: null };
const FakeWebView = (props: any) => {
  webViewProps.current = props;
  return <div data-testid="webview" />;
};

/** A stand-in for expo-video's view. */
const FakeVideoView = (p: any) => (
  <div data-testid="video" data-controls={String(p.nativeControls)} data-fit={p.contentFit} data-label={p.accessibilityLabel} />
);
const Nothing = () => null;

/** A stand-in for the date picker's calendar: pressed, it chooses 14 March 2026. */
const Calendar = (p: any) => (
  <button type="button" data-testid="calendar" data-value={p.value.toDateString()} onClick={() => p.onChange({ type: "set" }, new Date(2026, 2, 14))} />
);

const optional = vi.hoisted(() => ({ datePicker: vi.fn(() => null), video: vi.fn(() => null), webView: vi.fn(() => null) }));
vi.mock("../src/optional.js", () => ({ datePickerModule: optional.datePicker, videoModule: optional.video, webViewModule: optional.webView }));

vi.mock("react-native", async () => {
  const { createElement, forwardRef } = await import("react");
  const flat = (s: unknown): Record<string, unknown> =>
    Array.isArray(s) ? Object.assign({}, ...s.map(flat)) : s && typeof s === "object" ? (s as Record<string, unknown>) : {};
  const host = (tag: string, extra: (p: any) => Record<string, unknown> = () => ({})) =>
    forwardRef((p: any, ref) => {
      const style = flat(typeof p.style === "function" ? p.style({ pressed: false }) : p.style);
      return createElement(
        tag,
        {
          ref: (el: (HTMLElement & { measureInWindow?: unknown }) | null) => {
            if (el) (el as any).__onLayout = p.onLayout;
            if (el) el.measureInWindow = (cb: (x: number, y: number, w: number, h: number) => void) => cb(0, 0, 100, 100);
            if (el) (el as any).measure = (cb: (x: number, y: number, w: number, h: number) => void) => cb(0, 0, rn.measured, 100);
            if (typeof ref === "function") ref(el);
            else if (ref) (ref as { current: unknown }).current = el;
          },
          "data-style": JSON.stringify(style),
          "data-role": p.accessibilityRole,
          "data-label": p.accessibilityLabel,
          "data-hint": p.accessibilityHint,
          "data-state": p.accessibilityState && JSON.stringify(p.accessibilityState),
          "data-hidden": p.accessibilityElementsHidden ? "true" : undefined,
          onClick: p.onPress,
          ...extra(p),
        },
        p.children,
      );
    });
  return {
    Platform: {
      get OS() {
        return rn.os;
      },
      select: (o: Record<string, unknown>) => o[rn.os] ?? o.default,
    },
    PixelRatio: { get: () => 2 },
    AppState: { currentState: "active", addEventListener: () => ({ remove: () => {} }) },
    Appearance: { getColorScheme: () => "light", addChangeListener: () => ({ remove: () => {} }) },
    AccessibilityInfo: { isReduceMotionEnabled: async () => rn.reduceMotion, addEventListener: () => ({ remove: () => {} }) },
    Dimensions: {
      get: () => rn.window,
      addEventListener: (_t: string, fn: () => void) => {
        rn.dimensions.add(fn);
        return { remove: () => rn.dimensions.delete(fn) };
      },
    },
    Linking: { openURL: async () => true },
    Modal: (p: any) =>
      p.visible ? createElement("div", { "data-modal": "y", onKeyDown: (e: any) => e.key === "Escape" && p.onRequestClose() }, p.children) : null,
    View: host("div", (p) => ({ onLoad: undefined, "data-layout": p.onLayout ? "y" : undefined })),
    Text: host("span", (p) => ({ "data-lines": p.numberOfLines })),
    Pressable: host("button", (p) => ({ type: "button", disabled: p.disabled, onClick: p.disabled ? undefined : p.onPress })),
    ScrollView: host("div", (p) => ({ "data-horizontal": String(!!p.horizontal), "data-content": JSON.stringify(flat(p.contentContainerStyle)) })),
    ActivityIndicator: host("i", () => ({ "data-testid": "spinner" })),
    Image: forwardRef((p: any, _ref) =>
      createElement("img", {
        ref: (el: any) => {
          if (el) el.__onLoad = p.onLoad;
        },
        src: p.source?.uri,
        "data-style": JSON.stringify(flat(p.style)),
        "data-resize": p.resizeMode,
        "data-accessible": String(p.accessible),
        "data-role": p.accessibilityRole,
        "data-label": p.accessibilityLabel,
      }),
    ),
    TextInput: forwardRef((p: any, _ref) =>
      createElement("input", {
        value: p.value,
        placeholder: p.placeholder,
        readOnly: !p.editable,
        "data-keyboard": p.keyboardType,
        "data-secure": String(!!p.secureTextEntry),
        "data-multiline": String(!!p.multiline),
        "data-label": p.accessibilityLabel,
        "data-hint": p.accessibilityHint,
        onChange: (e: any) => p.onChangeText(e.target.value),
        onKeyDown: (e: any) => e.key === "Enter" && p.onSubmitEditing?.(),
      }),
    ),
    Switch: (p: any) =>
      createElement("input", {
        type: "checkbox",
        role: "switch",
        checked: p.value,
        disabled: p.disabled,
        "aria-label": p.accessibilityLabel,
        onChange: (e: any) => p.onValueChange(e.target.checked),
      }),
  };
});

const { ViewdatProvider, ViewdatView } = await import("@viewdat/react-native");
const { stdBreakpoints, stdTheme } = await import("@viewdat/std/client");
const { createStdRegistry } = await import("@viewdat/std/native");

const icons = { star: ({ size, color }: { size: number; color: string }) => <svg data-testid="star" width={size} fill={color} /> };
const registry = createStdRegistry({ icons });
const doc = (root: RNode, state?: Document["state"]): Document => ({ viewdat: "1.0", path: "/p", root, ...(state ? { state } : {}) });
const diagnostics: unknown[] = [];
const view = (root: RNode, state?: Document["state"]): ReactNode => (
  <ViewdatProvider registry={registry} theme={stdTheme} breakpoints={stdBreakpoints} onDiagnostic={(d) => diagnostics.push(d)}>
    <ViewdatView document={doc(root, state)} />
  </ViewdatProvider>
);
/** Test data as a protocol value. */
const json = (v: unknown) => v as Value;
const stackOf = (...children: RNode[]): RNode => ({ type: "Stack", id: "s", props: { gap: "sm" }, children });
const SEL = "[data-style*='aspectRatio'],[data-style*='gap']";
const styleOf = (el: Element) => JSON.parse(el.getAttribute("data-style") ?? "{}") as Record<string, unknown>;

afterEach(() => {
  cleanup();
  rn.os = "ios";
  rn.window = { width: 400, height: 800 };
  expect(diagnostics).toEqual([]);
});

describe("layout", () => {
  it("Stack resolves tokens to flex styles", () => {
    const { container } = render(
      view({ type: "Stack", id: "s", props: { direction: "row", gap: "md", padding: "lg", justify: "between", background: "raised" }, children: [] }),
    );
    const style = styleOf(container.querySelector("[data-style*='gap']")!);
    expect(style).toMatchObject({ flexDirection: "row", gap: 16, paddingTop: 24, justifyContent: "space-between", backgroundColor: "#f4f4f5" });
  });

  it("fractions leave room for the gap: the container is measured for them, and follows its layout", () => {
    const { container } = render(
      view({
        type: "Stack",
        id: "r",
        props: { direction: "row", gap: "md", padding: "md", wrap: true },
        children: [
          { type: "Text", id: "a", props: { text: "a", width: { fraction: 0.5 } } },
          { type: "Text", id: "b", props: { text: "b", width: "fill" } },
        ],
      }),
    );
    // 832 less the padding is 800: half of it less half the gap.
    expect(styleOf(screen.getByText("a")).width).toBe("49%");
    const row = container.querySelector("[data-style*='flexWrap']")!;
    act(() => (row as any).__onLayout({ nativeEvent: { layout: { width: 432, height: 100 } } }));
    expect(styleOf(screen.getByText("a")).width).toBe("48%");
  });

  it("fractions leave room for the gap between columns, not the one between lines", () => {
    render(
      view({
        type: "Stack",
        id: "r",
        props: { direction: "row", gapX: "md", gapY: "xl", padding: "md", wrap: true },
        children: [{ type: "Text", id: "a", props: { text: "a", width: { fraction: 0.5 } } }],
      }),
    );
    expect(styleOf(screen.getByText("a")).width).toBe("49%");
    expect(styleOf(document.querySelector("[data-style*='rowGap']")!)).toMatchObject({ columnGap: 16, rowGap: 32 });
  });

  it("borders use React Native's start and end sides, and fractions leave room for them", () => {
    render(
      view({
        type: "Stack",
        id: "r",
        props: { direction: "row", gap: "md", borderStart: "border", borderBottom: "raised", wrap: true },
        children: [{ type: "Text", id: "a", props: { text: "a", width: { fraction: 0.5 } } }],
      }),
    );
    const row = document.querySelector("[data-style*='flexWrap']")!;
    const style = styleOf(row);
    expect(style).toMatchObject({ borderStartWidth: 1, borderStartColor: "#d4d4d8", borderBottomWidth: 1, borderBottomColor: "#f4f4f5" });
    expect(Object.keys(style).filter((k) => k.includes("Inline") || k.endsWith("Style"))).toEqual([]);
    // 832 less one px of border is 831: half of it less half the gap.
    expect(styleOf(screen.getByText("a")).width).toBe("49.037%");
  });

  it("a gradient paints the Stack under both of React Native's names, and is a layer over a background image", () => {
    const { container } = render(view({ type: "Stack", id: "a", props: { gradient: "subtle", background: "raised" }, children: [] }));
    const g = "linear-gradient(180deg, #ffffff, #f4f4f5)";
    expect(styleOf(container.querySelector("[data-style*='backgroundImage']")!)).toMatchObject({
      backgroundColor: "#f4f4f5",
      backgroundImage: g,
      experimental_backgroundImage: g,
    });
    cleanup();
    const photo = json({ src: "https://cdn.test/a.jpg", width: 4, height: 3, alt: "" });
    const { container: c } = render(view({ type: "Stack", id: "b", props: { backgroundImage: photo, gradient: "subtle" }, children: [] }));
    const painted = Array.from(c.querySelectorAll("[data-style*='backgroundImage']"));
    expect(painted).toHaveLength(1);
    expect(styleOf(painted[0]!)).toMatchObject({ position: "absolute", experimental_backgroundImage: g });
  });

  it("a container without fractions isn't measured", () => {
    const { container } = render(
      view({ type: "Stack", id: "r", props: { gap: "md" }, children: [{ type: "Text", id: "b", props: { text: "b", width: "fill" } }] }),
    );
    expect((container.querySelector("[data-style*='gap']") as any).__onLayout).toBeUndefined();
  });

  it("a Stack with a press is pressable; with a label it is an element beside its content, which stays reachable", () => {
    const card = (props: object): RNode => ({
      type: "Stack",
      id: "card",
      props: { gap: "md", ...props },
      on: { press: { do: "setState", values: { n: "pressed" } } },
      children: [{ type: "Text", id: "t", props: { text: { $state: "n" } } }],
    });
    const { container, rerender } = render(view(card({}), { n: "no" }));
    fireEvent.click(container.querySelector("button")!);
    expect(screen.getByText("pressed")).toBeTruthy();
    expect(container.querySelector("button")!.getAttribute("data-role")).toBe("button");
    rerender(view(card({ a11yLabel: "Card" }), { n: "no" }));
    expect(container.querySelector("button")!.getAttribute("data-role")).toBeNull();
    expect(container.querySelector("[data-label=Card]")!.getAttribute("data-role")).toBe("button");
  });

  it("breakpoint maps resolve from the window width, and follow a resize", () => {
    const gapOf = () => styleOf(document.querySelector("[data-style*='flexDirection']")!);
    render(view({ type: "Stack", id: "s", props: { direction: { base: "column", md: "row" }, gap: { base: "sm", lg: "xl" } }, children: [] }));
    expect(gapOf()).toMatchObject({ flexDirection: "column", gap: 8 }); // 400 wide: sm
    act(() => rn.setWindow({ width: 800, height: 600 }));
    expect(gapOf()).toMatchObject({ flexDirection: "row", gap: 8 }); // md
    act(() => rn.setWindow({ width: 1200, height: 600 }));
    expect(gapOf()).toMatchObject({ flexDirection: "row", gap: 32 }); // lg
  });

  it("a background image covers the Stack around its focal point, under the overlay", () => {
    const backgroundImage = { src: "full.jpg", width: 1600, height: 800, alt: "" };
    const { container } = render(view({ type: "Stack", id: "s", props: json({ backgroundImage, overlay: 0.4 }) as never, children: [] }));
    const layer = [...container.querySelectorAll("[data-layout]")].at(-1)!;
    act(() => (layer as any).__onLayout({ nativeEvent: { layout: { width: 400, height: 400 } } }));
    expect(styleOf(container.querySelector("img")!)).toMatchObject({ width: 800, height: 400, left: -200, top: 0 });
    expect(styleOf(layer.lastElementChild!)).toMatchObject({ backgroundColor: "#ffffff", opacity: 0.4 });
  });

  it("a Stack sets the color scheme of everything in it", () => {
    render(view({ type: "Stack", id: "s", props: { colorScheme: "inverse" }, children: [{ type: "Text", id: "t", props: { text: "Hi" } }] }));
    expect(styleOf(screen.getByText("Hi")).color).toBe("#fafafa");
  });

  it("style props take breakpoint maps: a Stack's background and radius, a Text's tone, an Image's aspect, a Button's variant", () => {
    const media = { src: "a.jpg", width: 400, height: 200, alt: "A" };
    render(
      view({
        type: "Stack",
        id: "s",
        props: json({ background: { base: "base", md: "raised" }, radius: { base: "none", md: "lg" } }) as never,
        children: [
          { type: "Text", id: "t", props: json({ text: "Hi", tone: { base: "neutral", md: "danger" } }) as never },
          { type: "Image", id: "i", props: json({ media, aspect: { base: 1, md: 2 } }) as never },
          { type: "Button", id: "b", props: json({ label: "Go", variant: { base: "solid", md: "outline" } }) as never },
        ],
      }),
    );
    const stack = () => styleOf(document.querySelector("[data-style*='flexDirection']")!);
    const image = () => styleOf(document.querySelector("[data-style*='aspectRatio']")!);
    expect(stack()).toMatchObject({ backgroundColor: "#ffffff", borderRadius: 0 });
    expect(styleOf(screen.getByText("Hi")).color).toBe("#18181b");
    expect(image().aspectRatio).toBe(1);
    expect(styleOf(screen.getByRole("button")).backgroundColor).toBe("#2563eb");
    act(() => rn.setWindow({ width: 800, height: 600 }));
    expect(stack()).toMatchObject({ backgroundColor: "#f4f4f5", borderRadius: 16 });
    expect(styleOf(screen.getByText("Hi")).color).toBe("#dc2626");
    expect(image().aspectRatio).toBe(2);
    expect(styleOf(screen.getByRole("button")).backgroundColor).toBe("transparent");
  });

  it("corners use React Native's start and end names, and an Image takes opacity", () => {
    const media = { src: "a.jpg", width: 4, height: 2, alt: "" };
    render(
      view({
        type: "Stack",
        id: "s",
        props: { radius: "md", radiusTopEnd: "none" },
        children: [{ type: "Image", id: "i", props: json({ media, opacity: 0.5 }) as never }],
      }),
    );
    expect(styleOf(document.querySelector("[data-style*='flexDirection']")!)).toMatchObject({
      borderTopStartRadius: 8,
      borderTopEndRadius: 0,
      borderBottomStartRadius: 8,
      borderBottomEndRadius: 8,
    });
    expect(styleOf(document.querySelector("[data-style*='aspectRatio']")!).opacity).toBe(0.5);
  });

  it("layers: each child after the first is in a wrapper that covers it, and is no box where the direction isn't `layers`", () => {
    render(
      view({
        type: "Stack",
        id: "s",
        props: json({ direction: { base: "column", md: "layers" } }) as never,
        children: [
          { type: "Text", id: "a", props: { text: "A" } },
          { type: "Text", id: "b", props: { text: "B" } },
        ],
      }),
    );
    const wrapper = () => screen.getByText("B").parentElement!;
    expect(screen.getByText("A").parentElement!.querySelector("[data-style*='display']")).toBe(wrapper());
    expect(styleOf(wrapper())).toEqual({ display: "contents" });
    const b = screen.getByText("B");
    act(() => rn.setWindow({ width: 800, height: 600 }));
    expect(screen.getByText("B")).toBe(b); // not remounted
    expect(styleOf(wrapper())).toMatchObject({ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 });
    expect(styleOf(screen.getByText("A").parentElement!).flexDirection).toBe("column");
  });

  it("order puts the children in order (stably, and per breakpoint) without remounting them", () => {
    const texts = (...names: string[]) => names.map((n) => screen.getByText(n));
    render(
      view({
        type: "Stack",
        id: "s",
        props: {},
        children: [
          { type: "Text", id: "a", props: json({ text: "A", order: { base: 1, md: 0 } }) as never },
          { type: "Text", id: "b", props: { text: "B" } },
          { type: "Text", id: "c", props: { text: "C" } },
        ],
      }),
    );
    const [a, b, c] = texts("A", "B", "C");
    const shown = () => [...a!.parentElement!.children].map((el) => el.textContent);
    expect(shown()).toEqual(["B", "C", "A"]);
    act(() => rn.setWindow({ width: 800, height: 600 }));
    expect(shown()).toEqual(["A", "B", "C"]);
    expect(texts("A", "B", "C")).toEqual([a, b, c]);
  });

  it("raw values: px, hex colors, colors per scheme, and a node's own font", () => {
    render(
      view({
        type: "Stack",
        id: "s",
        props: json({ padding: 37, background: { light: "#fafafa", dark: "#050505" }, radius: 3 }) as never,
        children: [
          { type: "Text", id: "t", props: json({ text: "Hi", tone: "#aa0000", fontSize: 18, fontFamily: "monospace" }) as never },
          { type: "Stack", id: "d", props: { colorScheme: "dark", background: json({ light: "#fafafa", dark: "#050505" }) as never }, children: [] },
        ],
      }),
    );
    const [outer, inner] = [...document.querySelectorAll("[data-style*='flexDirection']")].map(styleOf);
    expect(outer).toMatchObject({ paddingTop: 37, paddingInlineStart: 37, backgroundColor: "#fafafa", borderRadius: 3 });
    expect(inner!.backgroundColor).toBe("#050505");
    expect(styleOf(screen.getByText("Hi"))).toMatchObject({ color: "#aa0000", fontSize: 18, lineHeight: 27, fontFamily: "Menlo" });
  });

  it("textStyle and align take breakpoint maps", () => {
    const props = { text: "Hi", textStyle: { base: "heading", md: "display" }, align: { base: "center", md: "end" } };
    render(view({ type: "Text", id: "t", props: json(props) as never }));
    expect(styleOf(screen.getByText("Hi"))).toMatchObject({ fontSize: 24, textAlign: "center" });
    act(() => rn.setWindow({ width: 800, height: 600 }));
    expect(styleOf(screen.getByText("Hi"))).toMatchObject({ fontSize: 40, textAlign: "right" });
  });

  it("breakpoint maps follow the client's $env.breakpoint, not the provider's widths", async () => {
    const { createClient } = await import("@viewdat/react-native");
    const client = createClient({
      baseUrl: "https://x",
      catalog: (await import("@viewdat/std")).std,
      breakpoints: { sm: 0, md: 500, lg: 2000 },
      transport: { loadDocument: async () => ({ kind: "document", document: doc(stackOf()), url: "/p" }), sendEvent: async () => ({ ok: true, ops: [] }) },
    });
    rn.window = { width: 1200, height: 600 }; // stdBreakpoints say lg (1024); the client says md (500..2000)
    const page = doc({ type: "Stack", id: "s", props: { gap: { base: "sm", md: "md", lg: "xl" } }, children: [] });
    render(
      <ViewdatProvider client={client} registry={registry} theme={stdTheme}>
        <ViewdatView path="/p" initialDocument={page} />
      </ViewdatProvider>,
    );
    const gap = () => styleOf(document.querySelector("[data-style*='gap']")!);
    await vi.waitFor(() => expect(gap()).toMatchObject({ gap: 16 }));
    act(() => rn.setWindow({ width: 2500, height: 600 }));
    expect(gap()).toMatchObject({ gap: 32 });
  });

  it("only the provider listens to the window, not each node", () => {
    const { unmount } = render(view({ type: "Text", id: "t", props: { text: "x" } }));
    const baseline = rn.dimensions.size; // the provider's own
    unmount();
    render(view({ type: "Stack", id: "s", props: { gap: { base: "sm", md: "lg" } }, children: [] }));
    expect(rn.dimensions.size).toBe(baseline);
  });

  it("children size along the parent's axis", () => {
    const { container } = render(
      view({ type: "Stack", id: "p", props: { direction: "row" }, children: [{ type: "Text", id: "t", props: { text: "x", width: "fill" } }] }),
    );
    expect(styleOf(container.querySelector("span")!)).toMatchObject({ flexGrow: 1, flexShrink: 1, flexBasis: 0 });
  });

  it("Scroll is a ScrollView with content styles, Spacer and Divider are hidden from accessibility", () => {
    const { container } = render(
      view({
        type: "Scroll",
        id: "sc",
        props: { horizontal: true, gap: "sm", padding: "md", paddingStart: "none" },
        children: [
          { type: "Spacer", id: "sp", props: { size: "lg" } },
          { type: "Divider", id: "d" },
        ],
      }),
    );
    const scroll = container.querySelector("[data-horizontal]")!;
    expect(scroll.getAttribute("data-horizontal")).toBe("true");
    expect(JSON.parse(scroll.getAttribute("data-content")!)).toMatchObject({
      flexDirection: "row",
      gap: 8,
      paddingTop: 16,
      paddingInlineStart: 0,
      paddingInlineEnd: 16,
    });
    const [spacer, divider] = Array.from(scroll.children);
    expect(styleOf(spacer!)).toMatchObject({ flexBasis: 24 });
    expect(spacer!.getAttribute("data-hidden")).toBe("true");
    expect(styleOf(divider!)).toMatchObject({ height: 1, alignSelf: "stretch" });
  });
});

describe("text", () => {
  it("Text uses text style and tone tokens, and a heading is a header", () => {
    render(view(stackOf({ type: "Text", id: "a", props: { text: "Big", textStyle: "title", tone: "danger", heading: 1, align: "center" } })));
    const t = screen.getByText("Big");
    expect(styleOf(t)).toMatchObject({ fontSize: 32, lineHeight: 40, fontWeight: "700", color: "#dc2626", textAlign: "center" });
    expect(t.getAttribute("data-role")).toBe("header");
  });

  it("Text takes inline runs: nested text with marks, a link that dispatches, under the Text's style, heading, and lines", async () => {
    const navigate = vi.fn();
    const { createClient } = await import("@viewdat/react-native");
    const text = [{ text: "Read the " }, { text: "docs", link: { do: "navigate", to: "/docs" } }, { text: " now", marks: ["bold", "italic"] }];
    const page = doc({ type: "Text", id: "t", props: { text: json(text), textStyle: "heading", heading: 2, lines: 1, align: "center" } });
    const client = createClient({
      baseUrl: "https://x",
      catalog: (await import("@viewdat/std")).std,
      transport: { loadDocument: async () => ({ kind: "document", document: page, url: "/p" }), sendEvent: async () => ({ ok: true, ops: [] }) },
    });
    render(
      <ViewdatProvider client={client} registry={registry} theme={stdTheme} navigation={{ navigate, back: vi.fn(), openUrl: vi.fn() }}>
        <ViewdatView path="/p" initialDocument={page} />
      </ViewdatProvider>,
    );
    const link = await screen.findByText("docs");
    const outer = link.parentElement!;
    expect(outer.textContent).toBe("Read the docs now");
    expect([outer.getAttribute("data-role"), outer.getAttribute("data-lines")]).toEqual(["header", "1"]);
    expect(styleOf(outer)).toMatchObject({ fontSize: 24, fontWeight: "600", textAlign: "center" });
    expect(link.getAttribute("data-role")).toBe("link");
    expect(styleOf(link)).toMatchObject({ color: "#2563eb", textDecorationLine: "underline" });
    // Bold over a 600 heading is heavier (CSS's `bolder`), not a fixed 700.
    expect(styleOf(screen.getByText("now"))).toMatchObject({ fontWeight: "900", fontStyle: "italic" });
    fireEvent.click(link);
    await vi.waitFor(() => expect(navigate).toHaveBeenCalledWith(expect.objectContaining({ to: "/docs" })));
  });

  it("a run has its own tone, highlight, and type over the Text's, and keeps the Text's line height", () => {
    const text = [
      { text: "Sale", tone: "danger", textStyle: "subheading" },
      { text: "today", highlight: "warning", marks: ["bold"] },
      { text: "only", tone: "#123456", fontFamily: "Brand", fontSize: 13, fontWeight: "300", letterSpacing: 2 },
      { text: "details", tone: "success", link: { do: "navigate", to: "/sale" } },
      { text: "SALE", marks: ["code"], highlight: "primary", textStyle: "label" },
      { text: "mono", marks: ["code"] },
      { text: "plain" },
    ];
    render(view({ type: "Text", id: "t", props: { text: json(text), tone: "muted" } }));
    expect(styleOf(screen.getByText("plain").parentElement!)).toMatchObject({ lineHeight: 24, color: "#71717a" });
    const sale = styleOf(screen.getByText("Sale"));
    expect(sale).toMatchObject({ color: "#dc2626", fontSize: 20, fontWeight: "600" });
    expect(sale.lineHeight).toBeUndefined();
    // The warning tone's tint behind the words, which keep the Text's color; bold over the Text's 400.
    expect(styleOf(screen.getByText("today"))).toEqual({ backgroundColor: "#fef3c7", fontWeight: "700" });
    expect(styleOf(screen.getByText("only"))).toEqual({ color: "#123456", fontFamily: "Brand", fontSize: 13, fontWeight: "300", letterSpacing: 2 });
    expect(styleOf(screen.getByText("details"))).toMatchObject({ color: "#15803d", textDecorationLine: "underline" });
    // The code mark is the code family over the run's own type, under its highlight; and only the family otherwise.
    expect(styleOf(screen.getByText("SALE"))).toEqual({ fontSize: 14, fontWeight: "500", fontFamily: "Menlo", backgroundColor: "#dbeafe" });
    expect(styleOf(screen.getByText("mono"))).toEqual({ fontFamily: "Menlo", backgroundColor: "#e4e4e7" });
    expect(styleOf(screen.getByText("plain"))).toEqual({});
  });

  it("code uses Menlo on iOS and the generic monospace family elsewhere", () => {
    const { unmount } = render(view({ type: "Text", id: "a", props: { text: "x", textStyle: "code" } }));
    expect(styleOf(screen.getByText("x")).fontFamily).toBe("Menlo");
    unmount();
    rn.os = "android";
    render(view({ type: "Text", id: "a", props: { text: "y", textStyle: "code" } }));
    expect(styleOf(screen.getByText("y")).fontFamily).toBe("monospace");
  });

  it("Icon draws the glyph, decorative unless labelled", () => {
    render(
      view(
        stackOf(
          { type: "Icon", id: "i", props: { name: "star", tone: "primary" } },
          { type: "Icon", id: "j", props: { name: "star", a11yLabel: "Fav" } },
          { type: "Icon", id: "k", props: { name: "nope" } },
          { type: "Icon", id: "c", props: { name: "constructor" } },
          { type: "Button", id: "b", props: { label: "Go", icon: "constructor" } },
        ),
      ),
    );
    const [plain, labelled, ...others] = screen.getAllByTestId("star");
    expect(others).toEqual([]);
    expect(screen.getByText("Go")).toBeTruthy();
    expect(plain!.getAttribute("fill")).toBe("#2563eb");
    expect(plain!.parentElement!.getAttribute("data-hidden")).toBe("true");
    expect(labelled!.parentElement!.getAttribute("data-label")).toBe("Fav");
    expect(labelled!.parentElement!.getAttribute("data-role")).toBe("image");
  });
});

describe("RichText", () => {
  const value = {
    blocks: [
      { type: "heading", level: 1, content: [{ text: "Title" }] },
      {
        type: "paragraph",
        content: [
          { text: "Hello " },
          { text: "bold", marks: ["bold"] },
          { text: "x", marks: ["italic", "underline", "strike", "code"] },
          { text: "link", link: { do: "navigate", to: "/docs" } },
        ],
      },
      { type: "list", ordered: true, items: [[{ type: "paragraph", content: [{ text: "one" }] }], [{ type: "paragraph", content: [{ text: "two" }] }]] },
      { type: "list", items: [[{ type: "paragraph", content: [{ text: "dot" }] }]] },
      { type: "quote", content: [{ text: "quoted" }] },
      { type: "code", content: [{ text: "let x" }] },
    ],
  };

  it("renders nested text with marks, accessibility roles, and indented lists", () => {
    const { container } = render(view({ type: "RichText", id: "r", props: { content: json(value) } }));
    const title = screen.getByText("Title").closest("[data-role=header]") as HTMLElement;
    expect(title).not.toBeNull();
    expect(styleOf(title)).toMatchObject({ fontSize: 40, fontWeight: "700" }); // h1 -> display
    expect(styleOf(screen.getByText("bold"))).toMatchObject({ fontWeight: "700" });
    expect(styleOf(screen.getByText("x"))).toMatchObject({ fontStyle: "italic", textDecorationLine: "underline line-through", backgroundColor: "#e4e4e7" });
    const link = screen.getByText("link");
    expect(link.getAttribute("data-role")).toBe("link");
    expect(styleOf(link)).toMatchObject({ color: "#2563eb", textDecorationLine: "underline" });
    const lists = container.querySelectorAll("[data-role=list]");
    expect(lists).toHaveLength(2);
    expect(Array.from(lists[0]!.children).map((r) => r.firstElementChild!.textContent)).toEqual(["1.", "2."]);
    expect(lists[1]!.firstElementChild!.firstElementChild!.textContent).toBe("•");
    expect(styleOf(lists[0]!.firstElementChild!)).toMatchObject({ flexDirection: "row" });
    expect(styleOf(screen.getByText("let x"))).toMatchObject({ fontFamily: "Menlo" });
  });

  it("a divider, an ordered list from its start, and blocks with their own alignment", () => {
    const content = {
      blocks: [
        { type: "heading", level: 2, align: "center", content: [{ text: "Head" }] },
        { type: "divider" },
        { type: "paragraph", align: "end", content: [{ text: "Right" }] },
        { type: "quote", align: "center", content: [{ text: "Q" }] },
        { type: "paragraph", content: [{ text: "Plain" }] },
        {
          type: "list",
          ordered: true,
          start: 4,
          items: [[{ type: "paragraph", content: [{ text: "four" }] }], [{ type: "paragraph", content: [{ text: "five" }] }]],
        },
      ],
    };
    const { container } = render(view({ type: "RichText", id: "r", props: { content: json(content) } }));
    expect(styleOf(screen.getByText("Head").parentElement!).textAlign).toBe("center");
    expect(styleOf(screen.getByText("Right").parentElement!).textAlign).toBe("right");
    expect(styleOf(screen.getByText("Q").parentElement!).textAlign).toBe("center");
    expect(styleOf(screen.getByText("Plain").parentElement!).textAlign).toBeUndefined();
    const rule = container.querySelector("[data-style*='\"height\":1']")!;
    expect(styleOf(rule)).toMatchObject({ height: 1, backgroundColor: "#d4d4d8", alignSelf: "stretch" });
    const list = container.querySelector("[data-role=list]")!;
    expect(Array.from(list.children).map((r) => r.firstElementChild!.textContent)).toEqual(["4.", "5."]);
  });

  it("align and font props, like a Text's: headings keep their sizes, take its tone and family; code and markers keep their own", () => {
    const content = {
      blocks: [
        { type: "heading", level: 2, content: [{ text: "Head" }] },
        { type: "paragraph", content: [{ text: "Body" }] },
        { type: "list", items: [[{ type: "paragraph", content: [{ text: "item" }] }]] },
        { type: "code", content: [{ text: "x = 1" }] },
      ],
    };
    const props = json({ content, tone: "muted", align: "center", fontFamily: "Brand", fontSize: 18, letterSpacing: 1 });
    const { container } = render(view({ type: "RichText", id: "r", props: props as never }));
    expect(styleOf(screen.getByText("Body").parentElement!)).toMatchObject({
      fontSize: 18,
      lineHeight: 27,
      fontFamily: "Brand",
      letterSpacing: 1,
      color: "#71717a",
      textAlign: "center",
    });
    expect(styleOf(screen.getByText("Head").parentElement!)).toMatchObject({ fontSize: 32, color: "#71717a", fontFamily: "Brand", textAlign: "center" });
    expect(styleOf(screen.getByText("x = 1"))).toMatchObject({ fontFamily: "Menlo", color: "#71717a", textAlign: "auto" });
    const marker = container.querySelector("[data-role=list]")!.firstElementChild!.firstElementChild!;
    expect(styleOf(marker).textAlign).toBeUndefined();
  });

  it("a link dispatches the Viewdat action it carries", async () => {
    const navigate = vi.fn();
    const { createClient } = await import("@viewdat/react-native");
    const page = doc({ type: "RichText", id: "r", props: { content: json(value) } });
    const client = createClient({
      baseUrl: "https://x",
      catalog: (await import("@viewdat/std")).std,
      transport: { loadDocument: async () => ({ kind: "document", document: page, url: "/p" }), sendEvent: async () => ({ ok: true, ops: [] }) },
    });
    render(
      <ViewdatProvider client={client} registry={registry} theme={stdTheme} navigation={{ navigate, back: vi.fn(), openUrl: vi.fn() }}>
        <ViewdatView path="/p" initialDocument={page} />
      </ViewdatProvider>,
    );
    fireEvent.click(await screen.findByText("link"));
    await vi.waitFor(() => expect(navigate).toHaveBeenCalledWith(expect.objectContaining({ to: "/docs" })));
  });
});

describe("RichText in a document view", () => {
  it("a link dispatches its action when the view is a `document`", async () => {
    const navigate = vi.fn();
    const page = doc({
      type: "RichText",
      id: "r",
      props: { content: json({ blocks: [{ type: "paragraph", content: [{ text: "link", link: { do: "navigate", to: "/docs" } }] }] }) },
    });
    render(
      <ViewdatProvider registry={registry} theme={stdTheme} navigation={{ navigate, back: vi.fn(), openUrl: vi.fn() }}>
        <ViewdatView document={page} />
      </ViewdatProvider>,
    );
    fireEvent.click(await screen.findByText("link"));
    await vi.waitFor(() => expect(navigate).toHaveBeenCalledWith(expect.objectContaining({ to: "/docs" })));
  });
});

describe("Image", () => {
  const m = {
    src: "https://cdn.test/full.jpg",
    width: 400,
    height: 200,
    alt: "A lake",
    focal: [1, 0.5] as [number, number],
    placeholder: { color: "#abcdef" },
    sources: [
      { width: 640, src: "https://cdn.test/640.jpg" },
      { width: 1280, src: "https://cdn.test/1280.jpg" },
    ],
  };
  const layout = (el: Element, width: number) => (el as any).__onLayout({ nativeEvent: { layout: { width, height: width / 2 } } });

  it("shows the decoded blurhash under the image until it loads", () => {
    const media = json({ ...m, placeholder: { blurhash: "LKO2?U%2Tw=w]~RBVZRi};RPxuwH" } });
    const { container } = render(view({ type: "Image", id: "i", props: { media } }));
    const blur = () => [...container.querySelectorAll("img")].find((i) => i.getAttribute("src")?.startsWith("data:image/png"));
    expect(blur()).toBeDefined();
    const box = container.querySelector(SEL)!;
    act(() => (box as any).__onLayout({ nativeEvent: { layout: { width: 300, height: 150 } } }));
    const photo = [...container.querySelectorAll("img")].find((i) => !i.getAttribute("src")?.startsWith("data:"))!;
    expect(photo).toBeDefined();
    act(() => (photo as any).__onLoad?.());
    expect(blur()).toBeUndefined();
  });

  it("keeps the ratio, shows the placeholder, and picks the source for the laid out width x pixel ratio", () => {
    const { container } = render(view({ type: "Image", id: "i", props: { media: json(m) } }));
    const box = container.querySelector(SEL)!;
    expect(styleOf(box)).toMatchObject({ aspectRatio: 2, backgroundColor: "#abcdef", overflow: "hidden" });
    expect(container.querySelector("img")).toBeNull(); // not before it is laid out
  });

  it("in a row, keeps its ratio instead of stretching to the line's height", () => {
    render(
      view({
        type: "Stack",
        id: "r",
        props: { direction: "row", wrap: true, align: { base: "stretch" } },
        children: [
          { type: "Image", id: "i", props: { media: json(m), width: { fixed: 120 } } },
          { type: "Text", id: "t", props: { text: "caption" } },
        ],
      }),
    );
    const box = document.querySelector("[data-style*='aspectRatio']")!;
    expect(styleOf(box)).toMatchObject({ aspectRatio: 2, width: 120, flexShrink: 0, alignSelf: "flex-start" });
  });

  it("sizes, crops around the focal point, and labels the image", () => {
    const { container } = render(view({ type: "Image", id: "i", props: { media: json(m), aspect: 1 } }));
    const box = container.querySelector(SEL)!;
    act(() => layout(box, 300)); // 600 px: the 640 source
    const img = container.querySelector("img")!;
    expect(img.getAttribute("src")).toBe("https://cdn.test/640.jpg");
    // A 300x300 box over a 2:1 image: scaled to 600x300, the focal point at the right edge.
    expect(styleOf(img)).toMatchObject({ position: "absolute", width: 600, height: 300, left: -300, top: 0 });
    expect(img.getAttribute("data-label")).toBe("A lake");
    expect(img.getAttribute("data-role")).toBe("image");
    act(() => layout(box, 500)); // 1000 px: the 1280 source
    expect(container.querySelector("img")!.getAttribute("src")).toBe("https://cdn.test/1280.jpg");
    act(() => layout(box, 100)); // never a lower resolution
    expect(container.querySelector("img")!.getAttribute("src")).toBe("https://cdn.test/1280.jpg");
  });

  it("contain doesn't crop; an empty alt is decorative", () => {
    const { container } = render(view({ type: "Image", id: "i", props: { media: json({ ...m, alt: "" }), fit: "contain" } }));
    act(() => layout(container.querySelector(SEL)!, 200));
    const img = container.querySelector("img")!;
    expect(img.getAttribute("data-resize")).toBe("contain");
    expect(img.getAttribute("data-accessible")).toBe("false");
  });
});

describe("inputs", () => {
  describe("Video", () => {
    const video = {
      sources: [
        { src: "https://cdn.example.com/a.mp4", type: "video/mp4" },
        { src: "https://cdn.example.com/a.m3u8", type: "application/x-mpegURL" },
      ],
      width: 1600,
      height: 900,
      alt: "A tour",
      poster: { src: "https://cdn.example.com/p.jpg", width: 1600, height: 900, alt: "" },
    };
    type Listener = (payload?: { isPlaying: boolean }) => void;
    const fakePlayer = () => {
      const listeners: Record<string, Listener> = {};
      return {
        loop: false,
        muted: false,
        played: 0,
        paused: 0,
        currentTime: 0,
        source: null as unknown,
        play() {
          this.played++;
        },
        pause() {
          this.paused++;
        },
        addListener(event: string, l: Listener) {
          listeners[event] = l;
          return { remove: () => delete listeners[event] };
        },
        emit: (event: string, payload?: { isPlaying: boolean }) => listeners[event]?.(payload),
      };
    };
    afterEach(() => optional.video.mockReset());
    const play = (props: object, extra: object = {}) =>
      render(
        <ViewdatProvider registry={registry} theme={stdTheme} actions={{}} {...extra}>
          <ViewdatView
            document={doc(
              stackOf(
                { type: "Video", id: "v", props: json({ video, ...props }) as never, on: { play: { do: "setState", values: { p: "played" } } } },
                { type: "Text", id: "t", props: { text: { $state: "p" } } },
              ),
              { p: "" },
            )}
          />
        </ViewdatProvider>,
      );
    const layout = (c: HTMLElement) =>
      act(() => (c.querySelector("[data-style*='aspectRatio']") as any).__onLayout({ nativeEvent: { layout: { width: 320, height: 180 } } }));

    it("plays the HLS stream with expo-video, with the poster and a play button until it starts", () => {
      const player = fakePlayer();
      optional.video.mockReturnValue({
        useVideoPlayer: (source: unknown, setup: (p: unknown) => void) => {
          if (!player.source) setup(player);
          player.source = source;
          return player;
        },
        VideoView: FakeVideoView,
      } as never);
      const { container } = play({ loop: true });
      layout(container);
      expect(player.source).toEqual({ uri: "https://cdn.example.com/a.m3u8", contentType: "hls" });
      expect([player.loop, player.muted, player.played]).toEqual([true, false, 0]);
      expect(screen.getByTestId("video").getAttribute("data-controls")).toBe("false");
      expect(screen.getByTestId("video").getAttribute("data-label")).toBe("A tour");
      expect(container.querySelector("img")!.getAttribute("src")).toBe("https://cdn.example.com/p.jpg");
      fireEvent.click(document.querySelector("[data-label='A tour'][data-role='button']")!);
      expect(player.played).toBe(1);
      act(() => player.emit("playingChange", { isPlaying: true }));
      expect(container.querySelector("img")).toBeNull();
      expect(screen.getByTestId("video").getAttribute("data-controls")).toBe("true");
      expect(screen.getByText("played")).toBeTruthy();
    });

    it("autoplays muted, unless motion is reduced", () => {
      const player = fakePlayer();
      optional.video.mockReturnValue({ useVideoPlayer: (_s: unknown, setup: (p: unknown) => void) => (setup(player), player), VideoView: Nothing } as never);
      play({ autoplay: true });
      expect([player.muted, player.played]).toEqual([true, 1]);
      cleanup();
      const calm = fakePlayer();
      optional.video.mockReturnValue({ useVideoPlayer: (_s: unknown, setup: (p: unknown) => void) => (setup(calm), calm), VideoView: Nothing } as never);
      play({ autoplay: true }, { initialEnv: { reducedMotion: true } });
      expect([calm.muted, calm.played]).toEqual([false, 0]);
    });

    it("stops an autoplayed video, before unmuting it, when the device says motion is reduced after it started", async () => {
      const player = fakePlayer();
      const order: string[] = [];
      let muted = false;
      Object.defineProperty(player, "muted", { get: () => muted, set: (v: boolean) => void ((muted = v), order.push(`muted=${v}`)) });
      player.pause = function () {
        this.paused++;
        order.push("pause");
      };
      optional.video.mockReturnValue({
        useVideoPlayer: (_s: unknown, setup: (p: unknown) => void) => (player.played || setup(player), player),
        VideoView: FakeVideoView,
      } as never);
      rn.reduceMotion = true;
      try {
        const { container } = play({ autoplay: true, controls: false });
        layout(container);
        expect(player.played).toBe(1);
        order.length = 0;
        player.currentTime = 4;
        await act(async () => {});
        expect([player.paused, player.currentTime, player.muted]).toEqual([1, 0, false]);
        expect(order.indexOf("pause")).toBeLessThan(order.indexOf("muted=false"));
        // Back to the poster, with the play button its controls are for users who reduce motion.
        expect(container.querySelector("img")!.getAttribute("src")).toBe("https://cdn.example.com/p.jpg");
        expect(document.querySelector("[data-label='A tour'][data-role='button']")).toBeTruthy();
      } finally {
        rn.reduceMotion = false;
      }
    });

    it("without expo-video, the poster opens the video through openUrl", async () => {
      const opened: string[] = [];
      const navigation = { navigate: () => {}, back: () => {}, openUrl: (url: string) => void opened.push(url) };
      const { container } = play({}, { navigation });
      layout(container);
      fireEvent.click(document.querySelector("[data-label='A tour'][data-role='button']")!);
      await act(async () => {});
      expect(opened).toEqual(["https://cdn.example.com/a.m3u8"]);
    });
  });

  describe("Embed", () => {
    const embeds = createStdRegistry({ icons, embeds: ["https://www.google.com/maps/embed"] });
    afterEach(() => optional.webView.mockReset());
    const page = (url: string) => {
      const opened: string[] = [];
      const navigation = { navigate: () => {}, back: () => {}, openUrl: (u: string) => void opened.push(u) };
      const r = render(
        <ViewdatProvider registry={embeds} theme={stdTheme} actions={{}} navigation={navigation}>
          <ViewdatView document={doc({ type: "Embed", id: "e", props: { url, title: "Our shop on a map" } })} />
        </ViewdatProvider>,
      );
      return { ...r, opened };
    };

    it("loads an allowed page in a web view that keeps to the allowlist, and opens other pages outside", async () => {
      optional.webView.mockReturnValue({ WebView: FakeWebView } as never);
      const { opened } = page("https://www.google.com/maps/embed?pb=1");
      const web = webViewProps.current;
      expect(web.source).toEqual({ uri: "https://www.google.com/maps/embed?pb=1" });
      expect(web.onShouldStartLoadWithRequest({ url: "https://www.google.com/maps/embed/v2", isTopFrame: true })).toBe(true);
      expect(web.onShouldStartLoadWithRequest({ url: "https://ads.example/frame", isTopFrame: false })).toBe(true);
      expect(web.onShouldStartLoadWithRequest({ url: "https://www.google.com/maps/place/x", isTopFrame: true })).toBe(false);
      web.onOpenWindow({ nativeEvent: { targetUrl: "https://maps.example/dir" } });
      await act(async () => {});
      expect(opened).toEqual(["https://www.google.com/maps/place/x", "https://maps.example/dir"]);
      expect(document.querySelector("[data-label='Our shop on a map']")).not.toBeNull();
    });

    it("renders nothing for a page the app doesn't allow, and a link without a web view", async () => {
      optional.webView.mockReturnValue({ WebView: FakeWebView } as never);
      page("https://evil.example/");
      expect(screen.queryByTestId("webview")).toBeNull();
      expect(screen.queryByText("Our shop on a map")).toBeNull();
      cleanup();
      optional.webView.mockReturnValue(null as never);
      const { opened } = page("https://www.google.com/maps/embed?pb=1");
      fireEvent.click(screen.getByText("Our shop on a map"));
      await act(async () => {});
      expect(opened).toEqual(["https://www.google.com/maps/embed?pb=1"]);
    });
  });

  it("Button reports busy and disabled state, and only presses when idle", () => {
    const navigate = vi.fn();
    const tree = (props: object) => (
      <ViewdatProvider registry={registry} theme={stdTheme} navigation={{ navigate, back: vi.fn(), openUrl: vi.fn() }}>
        <ViewdatView
          document={doc({ type: "Button", id: "b", props: { label: "Save", icon: "star", ...props }, on: { press: { do: "navigate", to: "/x" } } })}
        />
      </ViewdatProvider>
    );
    const { rerender } = render(tree({}));
    const button = screen.getByText("Save").parentElement!;
    expect(button.getAttribute("data-role")).toBe("button");
    expect(styleOf(button)).toMatchObject({ backgroundColor: "#2563eb", minHeight: 44 });
    expect(screen.getByTestId("star").getAttribute("fill")).toBe("#ffffff");
    fireEvent.click(button);
    expect(navigate).toHaveBeenCalledTimes(1);
    rerender(tree({ busy: true }));
    const busy = screen.getByText("Save").parentElement!;
    expect(JSON.parse(busy.getAttribute("data-state")!)).toEqual({ disabled: true, busy: true });
    expect(screen.getByTestId("spinner")).toBeTruthy();
    fireEvent.click(busy);
    expect(navigate).toHaveBeenCalledTimes(1);
    rerender(tree({ disabled: true, variant: "outline" }));
    expect(styleOf(screen.getByText("Save").parentElement!)).toMatchObject({ backgroundColor: "transparent", opacity: 0.5 });
  });

  it("TextField is bound, with keyboard, secure, and validation", () => {
    render(
      view(
        stackOf(
          { type: "TextField", id: "f", props: { value: { $state: "name" }, label: "Name", error: "Required", keyboard: "email", secure: true } },
          { type: "Text", id: "echo", props: { text: { $state: "name" } } },
        ),
        { name: "" },
      ),
    );
    const input = screen.getByDisplayValue("") as HTMLInputElement;
    expect(input.getAttribute("data-keyboard")).toBe("email-address");
    expect(input.getAttribute("data-secure")).toBe("true");
    expect(input.getAttribute("data-label")).toBe("Name");
    expect(input.getAttribute("data-hint")).toBe("Required");
    expect(screen.getByText("Required")).toBeTruthy();
    fireEvent.change(input, { target: { value: "Grace" } });
    expect(screen.getAllByText("Grace")).toHaveLength(1);
    expect(input.value).toBe("Grace");
  });

  it("Select opens a dialog of its options, and binds the one chosen", () => {
    const options = [
      { value: "s", label: "Small" },
      { value: "l", label: "Large", disabled: true },
    ];
    render(
      view(
        stackOf(
          { type: "Select", id: "f", props: json({ value: { $state: "size" }, options, label: "Size", placeholder: "Pick one" }) as never },
          { type: "Text", id: "echo", props: { text: { $state: "size" } } },
        ),
        { size: "" },
      ),
    );
    const box = document.querySelector("[data-role='combobox']") as HTMLElement;
    expect(box.getAttribute("data-label")).toBe("Size");
    expect(screen.getByText("Pick one")).toBeTruthy();
    expect(document.querySelector("[data-modal]")).toBeNull();
    fireEvent.click(box);
    const radios = document.querySelectorAll("[data-role='radio']");
    expect(radios).toHaveLength(2);
    expect((radios[1] as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(radios[0]!);
    expect(document.querySelector("[data-modal]")).toBeNull();
    expect(screen.getAllByText("Small")).toHaveLength(1);
    expect(screen.getByText("s")).toBeTruthy();
  });

  describe("DateField", () => {
    const picked: Record<string, unknown>[] = [];
    const install = (module: unknown) => optional.datePicker.mockReturnValue(module as never);
    afterEach(() => {
      optional.datePicker.mockReset();
      rn.os = "ios";
    });
    const field = (props: object = {}) =>
      view(
        stackOf(
          { type: "DateField", id: "d", props: json({ value: { $state: "day" }, label: "Day", min: "2026-01-01", ...props }) as never },
          { type: "Text", id: "echo", props: { text: { $state: "day" } } },
        ),
        { day: "" },
      );

    it("on iOS, choosing a day in the calendar dialog binds it", () => {
      install({ default: Calendar });
      render(field());
      fireEvent.click(document.querySelector("[data-role='combobox']")!);
      // Nothing chosen yet: it opens at today, kept within min and max.
      expect(screen.getByTestId("calendar")).toBeTruthy();
      fireEvent.click(screen.getByTestId("calendar"));
      expect(document.querySelector("[data-modal]")).toBeNull();
      expect(screen.getByText("2026-03-14")).toBeTruthy();
    });

    it("on Android, it opens the system dialog", () => {
      rn.os = "android";
      install({ default: Calendar, DateTimePickerAndroid: { open: (o: Record<string, unknown>) => picked.push(o) } });
      render(field({ max: "2026-01-31" }));
      fireEvent.click(document.querySelector("[data-role='combobox']")!);
      expect(picked[0]).toMatchObject({ mode: "date", value: new Date(2026, 0, 31), minimumDate: new Date(2026, 0, 1), maximumDate: new Date(2026, 0, 31) });
      act(() => (picked[0]!.onChange as (e: object, d: Date) => void)({ type: "set" }, new Date(2026, 0, 5)));
      expect(screen.getByText("2026-01-05")).toBeTruthy();
    });

    it("without the date picker, the date is typed, and written once it is one", () => {
      install(null);
      render(field());
      const input = screen.getByPlaceholderText("YYYY-MM-DD");
      fireEvent.change(input, { target: { value: "2026-03" } });
      expect(screen.queryByText("2026-03")).toBeNull();
      fireEvent.change(input, { target: { value: "2026-03-14" } });
      expect(screen.getByText("2026-03-14")).toBeTruthy();
    });
  });

  it("Checkbox and Switch bind `checked`", () => {
    render(
      view(
        stackOf(
          { type: "Checkbox", id: "c", props: { checked: { $state: "agree" }, label: "I agree" } },
          { type: "Switch", id: "w", props: { checked: { $state: "on" }, label: "Alerts", error: "Needs on" } },
        ),
        { agree: false, on: false },
      ),
    );
    const box = screen.getByText("I agree").parentElement!;
    expect(box.getAttribute("data-role")).toBe("checkbox");
    expect(JSON.parse(box.getAttribute("data-state")!)).toMatchObject({ checked: false });
    fireEvent.click(box);
    expect(JSON.parse(screen.getByText("I agree").parentElement!.getAttribute("data-state")!)).toMatchObject({ checked: true });

    const toggle = screen.getByRole("switch", { name: "Alerts" }) as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    fireEvent.click(toggle);
    expect((screen.getByRole("switch", { name: "Alerts" }) as HTMLInputElement).checked).toBe(true);
    expect(screen.getByText("Needs on")).toBeTruthy();
  });
});
