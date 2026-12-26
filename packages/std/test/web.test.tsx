// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { hydrateRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Document, Node as RNode, Value } from "@viewdat/protocol";
import { z } from "zod";
import { component, defineCatalog } from "@viewdat/catalog";
import { ViewdatProvider, ViewdatView, createClient, createRegistry } from "@viewdat/react-dom";
import { renderDocumentToString } from "@viewdat/react-dom/server";
import { ViewdatEditorView, useEditorStore } from "@viewdat/react/editor";
import { defineStd, std } from "@viewdat/std";
import { stdBreakpoints, stdTheme } from "@viewdat/std/client";
import { createStdRegistry, stdComponents } from "@viewdat/std/web";

const icons = { star: ({ size, color }: { size: number; color: string }) => <svg data-testid="star" width={size} height={size} fill={color} /> };
const registry = createStdRegistry({ icons });
const doc = (root: RNode, state?: Document["state"]): Document => ({ viewdat: "1.0", path: "/p", root, ...(state ? { state } : {}) });

const diagnostics: unknown[] = [];
const view = (root: RNode, state?: Document["state"], extra: object = {}) => (
  <ViewdatProvider registry={registry} theme={stdTheme} breakpoints={stdBreakpoints} onDiagnostic={(d) => diagnostics.push(d)} {...extra}>
    <ViewdatView document={doc(root, state)} />
  </ViewdatProvider>
);

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  cleanup();
  document.body.innerHTML = "";
  vi.restoreAllMocks();
  expect(diagnostics).toEqual([]);
});

/** The element a view's root node rendered (inside the region frame). */
const top = (c: HTMLElement) => c.firstElementChild!.firstElementChild as HTMLElement;
/** Test data as a protocol value. */
const json = (v: unknown) => v as Value;
const stackOf = (...children: RNode[]): RNode => ({ type: "Stack", id: "s", props: { gap: "sm" }, children });

describe("layout", () => {
  it("a static Stack is an inline flex container using theme values", () => {
    const { container } = render(
      view({
        type: "Stack",
        id: "s",
        props: { direction: "row", gap: "md", padding: "lg", align: "center", wrap: true, background: "raised", radius: "md" },
        children: [],
      }),
    );
    const el = top(container);
    expect(el.className).toBe("");
    expect(el.style.display).toBe("flex");
    expect(el.style.flexDirection).toBe("row");
    expect(el.style.gap).toBe("16px");
    expect(el.style.paddingTop).toBe("24px");
    expect(el.style.paddingInlineStart).toBe("24px");
    expect(el.style.paddingInlineEnd).toBe("24px");
    expect(el.style.alignItems).toBe("center");
    expect(el.style.flexWrap).toBe("wrap");
    expect(el.style.borderRadius).toBe("8px");
    expect(container.querySelector("style")).toBeNull();
  });

  it("a server theme's values reach the layout", () => {
    const { container } = render(
      view({ type: "Stack", id: "s", props: { gap: "md" }, children: [] }, undefined, { theme: { ...stdTheme, space: { ...stdTheme.space, md: 20 } } }),
    );
    expect(top(container).style.gap).toBe("20px");
  });

  it("a breakpoint map's values can't add rules to the stylesheet", () => {
    const direction = json({ base: "column", md: "row}body{display:none" });
    render(view({ type: "Stack", id: "s", props: { direction, gap: { base: "sm", lg: "xl" } }, children: [] }));
    const css = Array.from(document.querySelectorAll("style"), (s) => s.textContent).join("");
    expect(css).toContain("gap:32px");
    expect(css).not.toContain("display:none");
    diagnostics.length = 0;
  });

  it("a breakpoint map becomes a class and one media-query stylesheet shared by equal stacks", () => {
    const responsive: RNode = { type: "Stack", props: { direction: { base: "column", md: "row" }, gap: { base: "sm", lg: "xl" } }, children: [] };
    const { container } = render(view(stackOf({ ...responsive, id: "a" }, { ...responsive, id: "b" })));
    const [a, b] = Array.from(container.querySelectorAll<HTMLElement>("[class^=viewdat-std-]"));
    expect(a!.className).toBe(b!.className);
    expect(a!.getAttribute("style")).toBeNull();
    const sheets = Array.from(document.querySelectorAll("style")).map((s) => s.textContent ?? "");
    const css = sheets.find((s) => s.includes(a!.className))!;
    expect(sheets.filter((s) => s === css)).toHaveLength(1);
    expect(css).toContain(`.${a!.className}{box-sizing:border-box;display:flex;flex-direction:column;gap:8px}`);
    expect(css).toContain("@media(min-width:768px){." + a!.className + "{flex-direction:row}}");
    expect(css).toContain("@media(min-width:1024px){." + a!.className + "{gap:32px}}");
  });

  it("a gradient paints the Stack, and over a background image it is a layer above the image and its overlay", () => {
    const { container } = render(view({ type: "Stack", id: "a", props: { gradient: "primary" }, children: [] }));
    // jsdom writes the colors as rgb().
    expect(top(container).style.backgroundImage).toBe("linear-gradient(180deg, rgb(219, 234, 254), rgb(255, 255, 255))");
    cleanup();
    const photo = { src: "https://cdn.test/a.jpg", width: 4, height: 3, alt: "" };
    const { container: c } = render(view({ type: "Stack", id: "b", props: { backgroundImage: json(photo), overlay: 0.3, gradient: "scrim" }, children: [] }));
    const stack = top(c);
    expect(stack.style.backgroundImage).toBe("");
    const layers = Array.from(stack.children) as HTMLElement[];
    expect(layers.map((l) => l.tagName)).toEqual(["IMG", "DIV", "DIV"]);
    expect(layers[2]!.style.backgroundImage).toMatch(/^linear-gradient\(180deg, rgba\(0, 0, 0, 0\) 40%/);
    expect(layers[2]!.getAttribute("aria-hidden")).toBe("true");
  });

  it("a border on one side follows the text direction, and dropping `border` at a breakpoint keeps it", () => {
    const { container } = render(view({ type: "Stack", id: "a", props: { border: { base: "border", md: "raised" }, borderEnd: "sunken" }, children: [] }));
    const name = top(container).className;
    const css = Array.from(document.querySelectorAll("style"))
      .map((s) => s.textContent ?? "")
      .find((s) => s.includes(name))!;
    expect(css).toContain("border-inline-end-width:1px;border-inline-end-style:solid;border-inline-end-color:#e4e4e7");
    expect(css).not.toMatch(/border-(width|color|style):/);
    expect(css).toContain(`@media(min-width:768px){.${name}{border-top-color:#f4f4f5;border-bottom-color:#f4f4f5;border-inline-start-color:#f4f4f5}}`);
  });

  it("a wrapping grid can space its lines apart from its columns", () => {
    const { container } = render(
      view({
        type: "Stack",
        id: "g",
        props: { direction: "row", wrap: true, gap: "sm", gapY: "lg" },
        children: [{ type: "Text", id: "a", props: { text: "a", width: { fraction: 0.5 } } }],
      }),
    );
    const grid = top(container);
    expect(grid.style.columnGap).toBe("8px");
    expect(grid.style.rowGap).toBe("24px");
    expect(screen.getByText("a").style.width).toBe("calc(50% - 4px)");
  });

  it("padding on one side overrides its axis and follows the text direction, per breakpoint", () => {
    const node: RNode = { type: "Stack", id: "a", props: { padding: "md", paddingTop: { base: "none", md: "xl" }, paddingEnd: "xs" }, children: [] };
    const { container } = render(view(node));
    const name = top(container).className;
    const css = Array.from(document.querySelectorAll("style"))
      .map((s) => s.textContent ?? "")
      .find((s) => s.includes(name))!;
    expect(css).toContain(
      `.${name}{box-sizing:border-box;display:flex;flex-direction:column;padding-top:0;padding-bottom:16px;padding-inline-start:16px;padding-inline-end:4px}`,
    );
    expect(css).toContain(`@media(min-width:768px){.${name}{padding-top:32px}}`);
  });

  it("a child sizes along the parent's axis, which may itself change with the breakpoint", () => {
    const { container } = render(
      view({
        type: "Stack",
        id: "p",
        props: { direction: { base: "column", md: "row" } },
        children: [{ type: "Text", id: "t", props: { text: "x", width: "fill" } }],
      }),
    );
    const text = container.querySelector("p")!;
    expect(text.className).toMatch(/^viewdat-std-/);
    const css = Array.from(document.querySelectorAll("style"))
      .map((s) => s.textContent)
      .find((s) => s?.includes(text.className))!;
    expect(css).toContain("align-self:stretch");
    expect(css).toContain("flex-grow:1");
  });

  it("fractions leave room for the parent's gap, at every level of it", () => {
    const { container } = render(
      view({
        type: "Stack",
        id: "p",
        props: { direction: "row", gap: { base: "sm", md: "lg" } },
        children: [{ type: "Text", id: "t", props: { text: "x", width: { fraction: 0.5 } } }],
      }),
    );
    const name = container.querySelector("p")!.className;
    const css = Array.from(document.querySelectorAll("style"), (s) => s.textContent).join("");
    expect(css).toContain("width:calc(50% - 4px);flex-shrink:0}");
    expect(css).toContain(`@media(min-width:768px){.${name}{width:calc(50% - 12px)}}`);
  });

  it("Scroll is a focusable scroll container", () => {
    const { container } = render(
      view({ type: "Scroll", id: "sc", props: { horizontal: true, gap: "sm", a11yLabel: "Gallery", a11yRole: "region" }, children: [] }),
    );
    const el = top(container);
    expect(el.tabIndex).toBe(0);
    expect(el.style.overflowX).toBe("auto");
    expect(el.getAttribute("aria-label")).toBe("Gallery");
  });

  it("content that clips isn't squashed in a full column", () => {
    const image = { type: "Image", id: "i", props: { media: json({ src: "a.png", width: 4, height: 3, alt: "a" }) } };
    const carousel = { type: "Scroll", id: "c", props: { horizontal: true } };
    const { container } = render(view({ type: "Scroll", id: "sc", children: [image, carousel, { type: "Text", id: "t", props: { text: "x", lines: 2 } }] }));
    expect(Array.from(top(container).children).map((el) => (el as HTMLElement).style.flexShrink)).toEqual(["0", "0", "0"]);
  });

  it("Spacer and Divider", () => {
    const { container } = render(view(stackOf({ type: "Spacer", id: "a", props: { size: "lg" } }, { type: "Spacer", id: "b" }, { type: "Divider", id: "d" })));
    const [a, b, d] = Array.from(top(container).children) as HTMLElement[];
    expect(a!.style.flexBasis).toBe("24px");
    expect(a!.getAttribute("aria-hidden")).toBe("true");
    expect(b!.style.flexGrow).toBe("1");
    expect(d!.tagName).toBe("HR");
  });
});

describe("text", () => {
  it("Text uses text style and tone tokens, headings, and truncation", () => {
    render(
      view(
        stackOf(
          { type: "Text", id: "a", props: { text: "Big", textStyle: "title", tone: "danger", heading: 1, lines: 2 } },
          { type: "Text", id: "b", props: { text: "Small" } },
        ),
      ),
    );
    const h = screen.getByRole("heading", { level: 1 });
    expect(h.textContent).toBe("Big");
    expect(h.style.fontSize).toBe("32px");
    expect(h.style.color).toBe("rgb(220, 38, 38)");
    expect(h.style.getPropertyValue("-webkit-line-clamp")).toBe("2");
    expect(screen.getByText("Small").style.fontSize).toBe("16px");
  });

  it("Text takes inline runs: marks as inline elements and real links, inside its heading, alignment, and truncation", () => {
    const text = [
      { text: "Read the " },
      { text: "docs", link: { do: "navigate", to: "/docs" } },
      { text: " now", marks: ["bold"] },
      { text: " (was $40)", marks: ["strike"] },
    ];
    render(view({ type: "Text", id: "t", props: { text: json(text), textStyle: "title", heading: 2, lines: 1, align: "center" } }));
    const h = screen.getByRole("heading", { level: 2 });
    expect(h.textContent).toBe("Read the docs now (was $40)");
    expect([h.style.fontSize, h.style.textAlign, h.style.getPropertyValue("-webkit-line-clamp")]).toEqual(["32px", "center", "1"]);
    const link = screen.getByRole("link", { name: "docs" });
    expect(link.getAttribute("href")).toBe("/docs");
    expect(link.style.textDecoration).toBe("underline");
    expect(h.querySelector("strong")!.textContent).toBe(" now");
    expect(h.querySelector("s")!.textContent).toBe(" (was $40)");
  });

  it("a run has its own tone, highlight, and type over the Text's, and keeps the Text's line height", () => {
    const text = [
      { text: "Sale ", tone: "danger", textStyle: "subheading" },
      { text: "today", highlight: "warning", marks: ["bold"] },
      { text: " only", tone: "#123456", fontFamily: "Brand", fontSize: 13, fontWeight: "300", letterSpacing: 2 },
      { text: " details", tone: "success", link: { do: "navigate", to: "/sale" } },
      { text: " SALE", marks: ["code"], highlight: "primary" },
      { text: " plain" },
    ];
    const { container } = render(view({ type: "Text", id: "t", props: { text: json(text), tone: "muted" } }));
    const p = container.querySelector("p")!;
    expect(p.style.lineHeight).toBe("24px");
    const sale = screen.getByText("Sale");
    expect([sale.style.color, sale.style.fontSize, sale.style.fontWeight, sale.style.lineHeight]).toEqual(["rgb(220, 38, 38)", "20px", "600", ""]);
    const mark = container.querySelector("mark")!;
    expect(mark.textContent).toBe("today");
    // The warning tone's tint behind the words, which keep the Text's color.
    expect([mark.style.background, mark.style.color]).toEqual(["rgb(254, 243, 199)", "inherit"]);
    expect(mark.querySelector("strong")).not.toBeNull();
    const only = screen.getByText("only");
    expect([only.style.color, only.style.fontFamily, only.style.fontSize, only.style.fontWeight, only.style.letterSpacing]).toEqual([
      "rgb(18, 52, 86)",
      "Brand",
      "13px",
      "300",
      "2px",
    ]);
    // A run's tone colors its link too.
    expect(screen.getByRole("link", { name: "details" }).style.color).toBe("rgb(21, 128, 61)");
    // A highlight replaces the code mark's own background.
    const code = container.querySelectorAll("mark")[1]!.querySelector("code")!;
    expect([code.style.background, code.style.fontFamily]).toEqual(["", "monospace"]);
    expect(screen.getByText("plain").getAttribute("style")).toBeNull();
  });

  it("a link in a Text inside a pressable Stack isn't nested in the Stack's link", () => {
    const card: RNode = {
      type: "Stack",
      id: "card",
      props: { padding: "md" },
      on: { press: { do: "navigate", to: "/card" } },
      children: [{ type: "Text", id: "t", props: { text: json([{ text: "See " }, { text: "terms", link: { do: "navigate", to: "/terms" } }]) } }],
    };
    const { container } = render(view(card));
    const links = [...container.querySelectorAll("a")];
    expect(links.map((a) => a.getAttribute("href")).sort()).toEqual(["/card", "/terms"]);
    for (const a of links) expect(a.parentElement!.closest("a")).toBeNull();
  });

  it("Icon draws the app's glyph, decorative unless labelled, and nothing for an unknown name", () => {
    const { container } = render(
      view(
        stackOf(
          { type: "Icon", id: "i", props: { name: "star", size: 24, tone: "primary" } },
          { type: "Icon", id: "j", props: { name: "nope" } },
          { type: "Icon", id: "c", props: { name: "constructor" } },
          { type: "Button", id: "b", props: { label: "Go", icon: "constructor" } },
          { type: "Icon", id: "k", props: { name: "star", a11yLabel: "Favorite" } },
        ),
      ),
    );
    const [plain, labelled] = screen.getAllByTestId("star");
    expect(plain!.getAttribute("width")).toBe("24");
    expect(plain!.getAttribute("fill")).toBe("#2563eb");
    expect(plain!.parentElement!.getAttribute("aria-hidden")).toBe("true");
    expect(labelled!.parentElement!.getAttribute("role")).toBe("img");
    expect(screen.getByRole("img", { name: "Favorite" })).toBeTruthy();
    expect(top(container).children).toHaveLength(3);
    expect(screen.getByRole("button", { name: "Go" }).children).toHaveLength(0);
  });
});

describe("RichText", () => {
  const value = {
    blocks: [
      { type: "heading", level: 2, content: [{ text: "Title" }] },
      {
        type: "paragraph",
        content: [
          { text: "Plain " },
          { text: "strong", marks: ["bold"] },
          { text: " em", marks: ["italic", "underline", "strike", "code"] },
          { text: " docs", link: { do: "navigate", to: "/docs" } },
        ],
      },
      {
        type: "list",
        ordered: true,
        items: [
          [{ type: "paragraph", content: [{ text: "one" }] }],
          [
            { type: "paragraph", content: [{ text: "two" }] },
            { type: "list", items: [[{ type: "paragraph", content: [{ text: "nested" }] }]] },
          ],
        ],
      },
      { type: "quote", content: [{ text: "quoted" }] },
      { type: "code", language: "ts", content: [{ text: "const x = 1" }] },
    ],
  };

  it("renders blocks as semantic elements, marks as inline elements, and headings in their text style", () => {
    const { container } = render(view({ type: "RichText", id: "r", props: { content: json(value) } }));
    expect(screen.getByRole("heading", { level: 2 }).style.fontSize).toBe("32px"); // h2 -> title
    expect(container.querySelector("strong")!.textContent).toBe("strong");
    const em = container.querySelector("s u em code");
    expect(em?.textContent).toBe(" em");
    expect(container.querySelector("ol > li:nth-child(2) ul li")?.textContent).toBe("nested");
    expect(container.querySelector("blockquote")!.textContent).toBe("quoted");
    expect(container.querySelector("pre code")!.getAttribute("data-language")).toBe("ts");
    expect(container.querySelector("pre")!.tabIndex).toBe(0);
    const link = screen.getByRole("link", { name: "docs" });
    expect(link.getAttribute("href")).toBe("/docs");
  });

  it("a divider, an ordered list from its start, and blocks with their own alignment", () => {
    const content = {
      blocks: [
        { type: "heading", level: 2, align: "center", content: [{ text: "Head" }] },
        { type: "divider" },
        { type: "paragraph", align: "end", content: [{ text: "Right" }] },
        { type: "quote", align: "center", content: [{ text: "Q" }] },
        { type: "paragraph", content: [{ text: "Plain" }] },
        { type: "list", ordered: true, start: 4, items: [[{ type: "paragraph", content: [{ text: "four" }] }]] },
        { type: "list", ordered: true, items: [[{ type: "paragraph", content: [{ text: "one" }] }]] },
      ],
    };
    const { container } = render(view({ type: "RichText", id: "r", props: { content: json(content), align: "start" } }));
    expect(screen.getByRole("heading").style.textAlign).toBe("center");
    expect(screen.getByText("Right").closest("p")!.style.textAlign).toBe("end");
    expect(container.querySelector("blockquote")!.style.textAlign).toBe("center");
    expect(screen.getByText("Plain").closest("p")!.style.textAlign).toBe("");
    const hr = container.querySelector("hr")!;
    expect([hr.style.height, hr.style.background]).toEqual(["1px", "rgb(212, 212, 216)"]);
    const [from4, plain] = container.querySelectorAll("ol");
    expect([from4!.getAttribute("start"), plain!.getAttribute("start")]).toEqual(["4", null]);
  });

  it("a link dispatches the Viewdat action it carries (plain clicks only)", async () => {
    const navigate = vi.fn();
    const openUrl = vi.fn();
    const links = {
      blocks: [
        {
          type: "paragraph",
          content: [
            { text: "docs", link: { do: "navigate", to: "/docs" } },
            { text: " site", link: { do: "openUrl", url: "https://x.test" } },
            { text: " act", link: { do: "setState", values: { n: "five" } } },
          ],
        },
      ],
    };
    const page = doc(stackOf({ type: "RichText", id: "r", props: { content: json(links) } }, { type: "Text", id: "echo", props: { text: { $state: "n" } } }), {
      n: "zero",
    });
    const client = createClient({
      baseUrl: "https://x",
      catalog: std,
      platform: "web",
      transport: { loadDocument: async () => ({ kind: "document", document: page, url: "/p" }), sendEvent: async () => ({ ok: true, ops: [] }) },
    });
    render(
      <ViewdatProvider client={client} registry={registry} theme={stdTheme} navigation={{ navigate, back: vi.fn(), openUrl }}>
        <ViewdatView path="/p" initialDocument={page} />
      </ViewdatProvider>,
    );
    const docs = await screen.findByRole("link", { name: "docs" });
    expect(docs.getAttribute("href")).toBe("/docs");
    // A modified click is the browser's (new tab); a plain click is Viewdat's.
    const stop = (e: Event) => e.preventDefault(); // jsdom can't navigate
    document.addEventListener("click", stop);
    expect(fireEvent.click(docs, { ctrlKey: true })).toBe(false); // prevented only by the listener above
    document.removeEventListener("click", stop);
    expect(navigate).not.toHaveBeenCalled();
    expect(fireEvent.click(docs)).toBe(false);
    await vi.waitFor(() => expect(navigate).toHaveBeenCalledWith(expect.objectContaining({ to: "/docs" })));
    fireEvent.click(screen.getByRole("link", { name: "site" }));
    await vi.waitFor(() => expect(openUrl).toHaveBeenCalledWith("https://x.test"));
    // A link without a plain URL is focusable and works from the keyboard.
    const act = screen.getByRole("link", { name: "act" });
    expect(act.hasAttribute("href")).toBe(false);
    expect(act.tabIndex).toBe(0);
    fireEvent.keyDown(act, { key: "Enter" });
    expect(await screen.findByText("five")).toBeTruthy();
  });
});

describe("RichText in a document view", () => {
  it("a link dispatches its action when the view is a `document`", async () => {
    const navigate = vi.fn();
    const value = { blocks: [{ type: "paragraph", content: [{ text: "docs", link: { do: "navigate", to: "/docs" } }] }] };
    render(
      <ViewdatProvider registry={registry} theme={stdTheme} navigation={{ navigate, back: vi.fn(), openUrl: vi.fn() }}>
        <ViewdatView document={doc({ type: "RichText", id: "r", props: { content: json(value) } })} />
      </ViewdatProvider>,
    );
    expect(fireEvent.click(await screen.findByRole("link", { name: "docs" }))).toBe(false);
    await vi.waitFor(() => expect(navigate).toHaveBeenCalledWith(expect.objectContaining({ to: "/docs" })));
  });
});

describe("breakpoint widths", () => {
  const responsive: RNode = { type: "Stack", id: "a", props: { direction: { base: "column", md: "row" }, gap: { base: "sm", lg: "xl" } }, children: [] };
  it("media queries use the provider's breakpoints; a breakpoint without a width is never reached", () => {
    const { container } = render(view(responsive, undefined, { breakpoints: { sm: 0, md: 600 } }));
    const name = top(container).className;
    const css = Array.from(document.querySelectorAll("style"))
      .map((s) => s.textContent ?? "")
      .find((s) => s.includes(name))!;
    expect(css).toContain("@media(min-width:600px)");
    expect(css).not.toContain("1024px");
  });

  it("without any widths, the base values apply inline (widths are client configuration, not theme values)", () => {
    const { container } = render(view(responsive, undefined, { breakpoints: undefined }));
    expect(top(container).className).toBe("");
    expect(top(container).style.flexDirection).toBe("column");
    expect(top(container).style.gap).toBe("8px");
  });
});

describe("Image", () => {
  const m = {
    src: "https://cdn.test/full.jpg",
    width: 2400,
    height: 1600,
    alt: "A lake",
    focal: [0.25, 0.75],
    placeholder: { blurhash: "LKO2?U%2Tw=w]~RBVZRi};RPxuwH" },
    sources: [
      { width: 640, src: "https://cdn.test/640.jpg" },
      { width: 1280, src: "https://cdn.test/1280.jpg" },
    ],
  };

  it("keeps the aspect ratio, crops around the focal point, and shows the placeholder", () => {
    const { container } = render(view({ type: "Image", id: "i", props: { media: json(m), radius: "md" } }));
    const box = top(container);
    expect(box.getAttribute("style")).toContain("aspect-ratio: 2400 / 1600");
    expect(box.style.background).toBe("rgb(209, 178, 163)");
    expect(box.style.borderRadius).toBe("8px");
    const img = screen.getByAltText("A lake") as HTMLImageElement;
    expect(img.style.objectPosition).toBe("25% 75%");
    expect(img.style.objectFit).toBe("cover");
    expect(img.getAttribute("loading")).toBe("lazy");
  });

  it("shows the decoded blurhash until the image loads, but not in server output", () => {
    const html = renderDocumentToString(doc({ type: "Image", id: "i", props: { media: json(m) } }), { registry, theme: stdTheme });
    expect(html).not.toContain("data:image/png");
    render(view({ type: "Image", id: "i", props: { media: json(m) } }));
    const img = screen.getByAltText("A lake") as HTMLImageElement;
    expect(img.style.backgroundImage).toMatch(/^url\("data:image\/png;base64,/);
    expect(img.style.backgroundPosition).toBe("25% 75%");
    fireEvent.load(img);
    expect(img.style.backgroundImage).toBe("");
  });

  it("in a row, keeps its ratio instead of stretching to the line's height", () => {
    const { container } = render(
      view({
        type: "Stack",
        id: "r",
        props: { direction: "row", align: "end" },
        children: [{ type: "Image", id: "i", props: { media: json(m) } }],
      }),
    );
    const box = container.querySelector<HTMLElement>("[style*='aspect-ratio']")!;
    expect(box.style.alignSelf).toBe("flex-end");
    expect(box.style.flexGrow).toBe("1");
  });

  it("an `aspect` overrides the ratio of the box", () => {
    const { container } = render(view({ type: "Image", id: "i", props: { media: json(m), aspect: 1 } }));
    expect(top(container).getAttribute("style")).toContain("aspect-ratio: 1");
  });

  it("lets the browser choose from srcset until measured, then uses the source for rendered width x pixel ratio", () => {
    const { container, unmount } = render(view({ type: "Image", id: "i", props: { media: json(m) } }));
    // jsdom has no layout: width 0.
    const img = screen.getByAltText("A lake") as HTMLImageElement;
    expect(img.getAttribute("srcset")).toContain("https://cdn.test/640.jpg 640w");
    expect(img.getAttribute("srcset")).toContain("https://cdn.test/full.jpg 2400w");
    expect(container.querySelector("img")!.getAttribute("sizes")).toBe("100vw");
    unmount();

    let width = 300;
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(() => width);
    vi.stubGlobal("devicePixelRatio", 3);
    const again = render(view({ type: "Image", id: "i", props: { media: json(m), priority: true } }));
    const measured = screen.getByAltText("A lake") as HTMLImageElement;
    expect(measured.getAttribute("src")).toBe("https://cdn.test/1280.jpg"); // 300 x 3 = 900px
    expect(measured.hasAttribute("srcset")).toBe(false);
    expect(measured.getAttribute("loading")).toBe("eager");
    again.unmount();
    width = 100; // 300px
    render(view({ type: "Image", id: "i", props: { media: json(m) } }));
    expect(screen.getByAltText("A lake").getAttribute("src")).toBe("https://cdn.test/640.jpg");
    vi.unstubAllGlobals();
  });

  it("an empty alt is a decorative image", () => {
    render(view({ type: "Image", id: "i", props: { media: json({ ...m, alt: "", sources: undefined }) } }));
    expect(screen.getByRole("presentation").getAttribute("src")).toBe(m.src);
  });
});

describe("inputs", () => {
  it("Video plays its sources with a poster and captions, autoplays muted unless motion is reduced, and reports play and end", () => {
    vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
    const video = {
      sources: [
        { src: "https://cdn.example.com/a.m3u8", type: "application/x-mpegURL" },
        { src: "https://cdn.example.com/a.mp4", type: "video/mp4" },
      ],
      width: 1920,
      height: 1080,
      alt: "A tour",
      poster: { src: "https://cdn.example.com/p.jpg", width: 1920, height: 1080, alt: "" },
      captions: [{ src: "/en.vtt", lang: "en", label: "English", default: true }],
    };
    const tree = (reducedMotion: boolean, props: object = {}) => (
      <ViewdatProvider key={String(reducedMotion)} registry={registry} theme={stdTheme} actions={{}} initialEnv={{ reducedMotion }}>
        <ViewdatView
          document={doc(
            stackOf(
              {
                type: "Video",
                id: "v",
                props: json({ video, autoplay: true, loop: true, ...props }) as never,
                on: { play: { do: "setState", values: { played: "played" } }, end: { do: "setState", values: { ended: "ended" } } },
              },
              { type: "Text", id: "p", props: { text: { $state: "played" } } },
              { type: "Text", id: "e", props: { text: { $state: "ended" } } },
            ),
            { played: "", ended: "" },
          )}
        />
      </ViewdatProvider>
    );
    const { container, rerender } = render(tree(false, { controls: false }));
    const el = container.querySelector("video")!;
    expect([...el.querySelectorAll("source")].map((s) => s.getAttribute("type"))).toEqual(["application/x-mpegURL", "video/mp4"]);
    const track = el.querySelector("track")!;
    expect([track.getAttribute("kind"), track.getAttribute("srclang"), track.getAttribute("label"), track.hasAttribute("default")]).toEqual([
      "captions",
      "en",
      "English",
      true,
    ]);
    expect(el.getAttribute("crossorigin")).toBe("anonymous");
    expect(el.getAttribute("poster")).toBe("https://cdn.example.com/p.jpg");
    expect([el.muted, el.autoplay, el.loop, el.controls, el.getAttribute("playsinline")]).toEqual([true, true, true, false, ""]);
    expect(el.getAttribute("aria-label")).toBe("A tour");
    expect(HTMLMediaElement.prototype.play).toHaveBeenCalled();
    fireEvent.play(el);
    fireEvent.ended(el);
    expect(screen.getByText("played")).toBeTruthy();
    expect(screen.getByText("ended")).toBeTruthy();
    rerender(tree(true, { controls: false }));
    const calm = container.querySelector("video")!;
    expect([calm.autoplay, calm.controls, calm.muted]).toEqual([false, true, false]);
  });

  it("Embed frames an allowed page, sandboxed, at 16:9 unless it has a height, and nothing else", () => {
    const embeds = createStdRegistry({ icons, embeds: ["https://www.google.com/maps/embed"] });
    const diagnostics: string[] = [];
    const page = (props: object) =>
      render(
        <ViewdatProvider registry={embeds} theme={stdTheme} actions={{}} onDiagnostic={(d) => diagnostics.push(d.code)}>
          <ViewdatView document={doc({ type: "Embed", id: "e", props: json({ title: "Our shop on a map", ...props }) as never })} />
        </ViewdatProvider>,
      );
    const { container } = page({ url: "https://www.google.com/maps/embed?pb=1" });
    const frame = screen.getByTitle("Our shop on a map") as HTMLIFrameElement;
    expect(frame.getAttribute("src")).toBe("https://www.google.com/maps/embed?pb=1");
    expect(frame.getAttribute("sandbox")).toContain("allow-scripts");
    expect(frame.getAttribute("sandbox")).not.toContain("allow-top-navigation");
    expect(frame.getAttribute("loading")).toBe("lazy");
    expect(frame.style.aspectRatio).toBe("16 / 9");
    cleanup();
    page({ url: "https://www.google.com/maps/embed?pb=1", height: { fixed: 300 } });
    const tall = screen.getByTitle("Our shop on a map") as HTMLIFrameElement;
    expect([tall.style.aspectRatio, tall.style.height]).toEqual(["", "300px"]);
    cleanup();
    const blocked = page({ url: "https://evil.example/" });
    expect(blocked.container.querySelector("iframe")).toBeNull();
    expect(diagnostics).toEqual(["url_blocked"]);
    cleanup();
    // The registry without embeds allows none.
    render(
      <ViewdatProvider registry={registry} theme={stdTheme} actions={{}}>
        <ViewdatView document={doc({ type: "Embed", id: "e", props: { url: "https://www.google.com/maps/embed", title: "Map" } })} />
      </ViewdatProvider>,
    );
    expect(document.querySelector("iframe")).toBeNull();
    expect(container).toBeTruthy();
  });

  it("Button presses, and is inert and announced while busy or disabled", () => {
    const presses: string[] = [];
    const tree = (props: object) => (
      <ViewdatProvider registry={registry} theme={stdTheme} actions={{}}>
        <ViewdatView
          document={doc(
            { type: "Button", id: "b", props: { label: "Save", icon: "star", ...props }, on: { press: { do: "setState", key: "x", value: 1 } } },
            { x: 0 },
          )}
        />
      </ViewdatProvider>
    );
    const { rerender } = render(tree({}));
    const button = screen.getByRole("button", { name: "Save" }) as HTMLButtonElement;
    expect(screen.getByTestId("star").getAttribute("fill")).toBe("#ffffff");
    expect(button.style.background).toBe("rgb(37, 99, 235)");
    presses.push(String(fireEvent.click(button)));
    rerender(tree({ busy: true }));
    const busy = screen.getByRole("button", { name: "Save" });
    expect(busy.getAttribute("aria-busy")).toBe("true");
    expect(busy.getAttribute("aria-disabled")).toBe("true");
    expect(busy.hasAttribute("disabled")).toBe(false); // stays focusable
    expect(busy.querySelector("svg.viewdat-std-spinner")).not.toBeNull();
    rerender(tree({ disabled: true, variant: "outline", tone: "danger" }));
    const off = screen.getByRole("button", { name: "Save" }) as HTMLButtonElement;
    expect(off.disabled).toBe(true);
    expect(off.style.border).toBe("1px solid rgb(220, 38, 38)");
  });

  it("TextField is bound to state, labelled, and shows its validation message", () => {
    const { rerender } = render(
      view(
        stackOf(
          { type: "TextField", id: "f", props: { value: { $state: "name" }, label: "Name", placeholder: "Ada", error: "Required" } },
          { type: "Text", id: "echo", props: { text: { $state: "name" } } },
        ),
        { name: "" },
      ),
    );
    const input = screen.getByLabelText("Name") as HTMLInputElement;
    expect(input.placeholder).toBe("Ada");
    expect(input.getAttribute("aria-invalid")).toBe("true");
    const alert = screen.getByRole("alert");
    expect(alert.textContent).toBe("Required");
    expect(input.getAttribute("aria-describedby")).toBe(alert.id);
    fireEvent.change(input, { target: { value: "Grace" } });
    expect(input.value).toBe("Grace");
    expect(screen.getByText("Grace", { selector: "p" })).toBeTruthy();
    rerender(view({ type: "TextField", id: "f", props: { value: "fixed", keyboard: "email", secure: false } }));
    const fixed = screen.getByDisplayValue("fixed") as HTMLInputElement;
    expect(fixed.type).toBe("email");
    expect(fixed.readOnly).toBe(true); // bound to a literal
  });

  it("inputs bound to a cleared key are empty, without a diagnostic", () => {
    const fields = stackOf(
      { type: "TextField", id: "f", props: { value: { $state: "name" }, label: "Name" } },
      { type: "Checkbox", id: "c", props: { checked: { $state: "on" }, label: "On" } },
      { type: "Button", id: "b", props: { label: "Clear" }, on: { press: { do: "setState", values: { name: null, on: null } } } },
    );
    render(view(fields, { name: "Ada", on: true }, { registry: createRegistry(std, stdComponents()) }));
    fireEvent.click(screen.getByText("Clear"));
    expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("");
    expect((screen.getByLabelText("On") as HTMLInputElement).checked).toBe(false);
  });

  it("inputs bound to keys that were never set are empty and editable, with no error shown (protocol §5.1)", () => {
    const fields = stackOf(
      { type: "TextField", id: "f", props: { value: { $state: "form.name" }, label: "Name", error: { $state: "form.error.name" } } },
      { type: "Checkbox", id: "c", props: { checked: { $state: "form.on" }, label: "On" } },
      { type: "Select", id: "sz", props: { value: { $state: "form.size" }, label: "Size", options: [{ value: "s", label: "Small" }] } },
      { type: "DateField", id: "d", props: { value: { $state: "form.day" }, label: "Day" } },
    );
    render(view(fields, undefined, { registry: createRegistry(std, stdComponents()) }));
    const name = screen.getByLabelText("Name") as HTMLInputElement;
    expect(name.value).toBe("");
    expect(name.readOnly).toBe(false);
    expect(name.getAttribute("aria-invalid")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect((screen.getByLabelText("On") as HTMLInputElement).checked).toBe(false);
    expect((screen.getByLabelText("Size") as HTMLSelectElement).value).toBe("");
    expect((screen.getByLabelText("Day") as HTMLInputElement).value).toBe("");
    fireEvent.change(name, { target: { value: "Ada" } });
    expect(name.value).toBe("Ada");
  });

  it("TextField variants: password, multiline, number", () => {
    const { container } = render(
      view(
        stackOf(
          { type: "TextField", id: "a", props: { value: { $state: "a" }, secure: true, a11yLabel: "Password" } },
          { type: "TextField", id: "b", props: { value: { $state: "a" }, multiline: true, a11yLabel: "Notes" } },
          { type: "TextField", id: "c", props: { value: { $state: "a" }, keyboard: "number", a11yLabel: "Qty" } },
        ),
        { a: "" },
      ),
    );
    expect((screen.getByLabelText("Password") as HTMLInputElement).type).toBe("password");
    expect(screen.getByLabelText("Notes").tagName).toBe("TEXTAREA");
    expect(screen.getByLabelText("Qty").getAttribute("inputmode")).toBe("decimal");
    expect(container).toBeTruthy();
  });

  it("Select is bound to state, labelled, shows its placeholder until something is chosen, and its validation message", () => {
    const options = [
      { value: "s", label: "Small" },
      { value: "m", label: "Medium" },
      { value: "l", label: "Large", disabled: true },
    ];
    const { rerender } = render(
      view(
        stackOf(
          { type: "Select", id: "f", props: json({ value: { $state: "size" }, options, label: "Size", placeholder: "Pick one", error: "Required" }) as never },
          { type: "Text", id: "echo", props: { text: { $state: "size" } } },
        ),
        { size: "" },
      ),
    );
    const select = screen.getByLabelText("Size") as HTMLSelectElement;
    expect(select.value).toBe("");
    expect(select.options[0]!.textContent).toBe("Pick one");
    expect(select.options[0]!.disabled).toBe(true);
    expect(select.options[3]!.disabled).toBe(true);
    expect(select.getAttribute("aria-describedby")).toBe(screen.getByRole("alert").id);
    fireEvent.change(select, { target: { value: "m" } });
    expect(select.value).toBe("m");
    expect(screen.getByText("m", { selector: "p" })).toBeTruthy();
    expect(select.options).toHaveLength(3); // nothing to go back to
    rerender(view({ type: "Select", id: "f", props: json({ value: "s", options }) as never }));
    expect((screen.getByDisplayValue("Small") as HTMLSelectElement).disabled).toBe(true); // bound to a literal
  });

  it("DateField is a date input bound to a YYYY-MM-DD value, between min and max", () => {
    const { rerender } = render(
      view(
        stackOf(
          { type: "DateField", id: "d", props: json({ value: { $state: "day" }, label: "Day", min: "2026-01-01", max: "2026-12-31" }) as never },
          { type: "Text", id: "echo", props: { text: { $state: "day" } } },
        ),
        { day: "" },
      ),
    );
    const input = screen.getByLabelText("Day") as HTMLInputElement;
    expect(input.type).toBe("date");
    expect([input.min, input.max]).toEqual(["2026-01-01", "2026-12-31"]);
    fireEvent.change(input, { target: { value: "2026-03-14" } });
    expect(screen.getByText("2026-03-14", { selector: "p" })).toBeTruthy();
    rerender(view({ type: "DateField", id: "d", props: json({ value: "2026-02-30", label: "Day", min: "nope" }) as never }));
    const fixed = screen.getByLabelText("Day") as HTMLInputElement;
    expect(fixed.value).toBe(""); // not a date
    expect(fixed.min).toBe("");
    expect(fixed.readOnly).toBe(true);
    diagnostics.length = 0; // the invalid value is reported in development
  });

  it("DateField keeps a date whose year is being typed", () => {
    render(
      view({ type: "DateField", id: "d", props: json({ value: { $state: "day" }, label: "Day", min: "2020-01-01", max: "2030-12-31" }) as never }, { day: "" }),
    );
    const input = screen.getByLabelText("Day") as HTMLInputElement;
    // What a browser reports after each digit of the year.
    for (const value of ["0002-03-14", "0020-03-14", "0202-03-14", "2026-03-14"]) {
      fireEvent.change(input, { target: { value } });
      expect(input.value).toBe(value);
    }
  });

  it("Checkbox and Switch bind `checked` and expose their state", () => {
    render(
      view(
        stackOf(
          { type: "Checkbox", id: "c", props: { checked: { $state: "agree" }, label: "I agree", error: "Must agree" } },
          { type: "Switch", id: "w", props: { checked: { $state: "on" }, label: "Notifications" } },
          { type: "Checkbox", id: "l", props: { checked: true, label: "Literal" } },
        ),
        { agree: false, on: false },
      ),
    );
    const box = screen.getByRole("checkbox", { name: "I agree" }) as HTMLInputElement;
    expect(box.checked).toBe(false);
    expect(box.getAttribute("aria-invalid")).toBe("true");
    expect(screen.getByRole("alert").textContent).toBe("Must agree");
    fireEvent.click(box);
    expect(box.checked).toBe(true);

    const toggle = screen.getByRole("switch", { name: "Notifications" });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(screen.getByText("Notifications")); // the label toggles it too
    expect(toggle.getAttribute("aria-checked")).toBe("false");

    expect((screen.getByRole("checkbox", { name: "Literal" }) as HTMLInputElement).disabled).toBe(true);
  });

  it("a11y props reach the element", () => {
    render(view({ type: "Button", id: "b", props: { label: "X", a11yLabel: "Close dialog", a11yHint: "Closes it" } }));
    const b = screen.getByRole("button", { name: "Close dialog" });
    expect(b.getAttribute("aria-description")).toBe("Closes it");
  });
});

describe("background images", () => {
  const photo = { src: "full.jpg", width: 1600, height: 800, alt: "", focal: [0.25, 0.5], sources: [{ width: 640, src: "640.jpg" }] };

  it("an image covers the Stack behind its content, under an overlay of its own background color", () => {
    const { container } = render(
      view({
        type: "Stack",
        id: "hero",
        props: json({ backgroundImage: photo, overlay: 0.5, background: "base", colorScheme: "dark" }) as never,
        children: [{ type: "Text", id: "t", props: { text: "Hi" } }],
      }),
    );
    const hero = top(container);
    const [img, overlay, text] = Array.from(hero.children) as HTMLElement[];
    expect(hero.style.isolation).toBe("isolate");
    expect(img!.style.objectPosition).toBe("25% 50%");
    expect([img!.style.zIndex, overlay!.style.zIndex]).toEqual(["-1", "-1"]);
    expect([overlay!.style.background, overlay!.style.opacity]).toEqual(["rgb(9, 9, 11)", "0.5"]);
    expect(text!.style.color).toBe("rgb(250, 250, 250)");
  });

  it("a tall Stack gets a source wide enough to cover it", () => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(300);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(600);
    const { container } = render(view({ type: "Stack", id: "hero", props: json({ backgroundImage: photo }) as never, children: [] }));
    expect(container.querySelector("img")!.getAttribute("src")).toBe("full.jpg"); // 600px tall is 1200px wide
  });
});

const Canvas = ({ page }: { page: Document }) => <ViewdatEditorView store={useEditorStore(page)} />;

describe("color schemes", () => {
  const text = (id: string): RNode => ({ type: "Text", id, props: { text: id } });
  const section = (colorScheme: string, ...children: RNode[]): RNode => ({
    type: "Stack",
    id: colorScheme,
    props: { colorScheme, background: "base" },
    children,
  });
  const color = (id: string) => screen.getByText(id).style.color;
  const LIGHT_TEXT = "rgb(250, 250, 250)";
  const DARK_TEXT = "rgb(24, 24, 27)";

  it("a Stack sets the scheme of everything in it, its own background included", () => {
    const content = json({ blocks: [{ type: "paragraph", content: [{ text: "link", link: { do: "navigate", to: "/" } }] }] });
    const { container } = render(
      view(
        stackOf(
          text("outside"),
          section("dark", text("inside"), { type: "RichText", id: "r", props: { content } }, { type: "Divider", id: "d" }, section("inverse", text("back"))),
        ),
      ),
    );
    expect([color("outside"), color("inside"), color("back")]).toEqual([DARK_TEXT, LIGHT_TEXT, DARK_TEXT]);
    expect(screen.getByRole("link", { name: "link" }).style.color).toBe("rgb(96, 165, 250)");
    expect(container.querySelector("hr")!.style.background).toBe("rgb(63, 63, 70)");
    const dark = screen.getByText("inside").parentElement!;
    expect(dark.style.backgroundColor).toBe("rgb(9, 9, 11)");
    expect(dark.style.colorScheme).toBe("dark");
  });

  it("inverse follows the page, and a server theme's values apply in either scheme", () => {
    const theme = { tokens: { tone: { neutral: { color: "#111111" } } }, dark: { tone: { neutral: { color: "#eeeeee" } } } };
    const tree = (colorScheme: "light" | "dark") => (
      <ViewdatProvider key={colorScheme} registry={registry} theme={stdTheme} initialEnv={{ colorScheme }}>
        <ViewdatView document={doc(stackOf(text("outside"), section("inverse", text("inside"))))} theme={theme} />
      </ViewdatProvider>
    );
    const { rerender } = render(tree("light"));
    expect([color("outside"), color("inside")]).toEqual(["rgb(17, 17, 17)", "rgb(238, 238, 238)"]);
    rerender(tree("dark"));
    expect([color("outside"), color("inside")]).toEqual(["rgb(238, 238, 238)", "rgb(17, 17, 17)"]);
  });

  it("apply on an editor's canvas", () => {
    const page = doc(stackOf(text("outside"), section("inverse", text("inside"))));
    const tree = (colorScheme: "light" | "dark") => (
      <ViewdatProvider key={colorScheme} registry={registry} theme={stdTheme} initialEnv={{ colorScheme }}>
        <Canvas page={page} />
      </ViewdatProvider>
    );
    const { rerender } = render(tree("light"));
    expect([color("outside"), color("inside")]).toEqual([DARK_TEXT, LIGHT_TEXT]);
    rerender(tree("dark"));
    expect([color("outside"), color("inside")]).toEqual([LIGHT_TEXT, DARK_TEXT]);
  });
});

describe("responsive text", () => {
  it("textStyle and align take breakpoint maps, in CSS", () => {
    const props = json({ text: "Hi", textStyle: { base: "heading", md: "display" }, align: { base: "center", md: "start" } });
    const { container } = render(view({ type: "Text", id: "t", props: props as never }));
    const name = container.querySelector("p")!.className;
    const css = Array.from(document.querySelectorAll("style"), (s) => s.textContent).join("");
    expect(css).toContain(`.${name}{margin:0;font-size:24px;line-height:32px;font-weight:600;color:#18181b;text-align:center}`);
    expect(css).toContain(`@media(min-width:768px){.${name}{font-size:40px;line-height:48px;font-weight:700;text-align:start}}`);
  });

  it("truncation still applies next to a map", () => {
    const { container } = render(view({ type: "Text", id: "t", props: { text: "Hi", lines: 2, width: { base: "fill", md: "hug" } } }));
    expect(container.querySelector("p")!.style.overflow).toBe("hidden");
  });
});

describe("style props take breakpoint maps", () => {
  const cssOf = () => Array.from(document.querySelectorAll("style"), (s) => s.textContent).join("");

  it("a Stack's background, shadow, radius, and clip", () => {
    const props = json({
      background: { base: "base", md: "raised" },
      shadow: { base: "none", md: "md" },
      radius: { base: "none", lg: "lg" },
      clip: { base: false, md: true },
    });
    const { container } = render(view({ type: "Stack", id: "s", props: props as never, children: [] }));
    const name = top(container).className;
    const css = cssOf();
    expect(css).toContain(`@media(min-width:768px){.${name}{background-color:#f4f4f5;box-shadow:0 4px 12px rgba(0, 0, 0, 0.12);overflow:hidden}}`);
    expect(css).toContain(`@media(min-width:1024px){.${name}{border-radius:16px}}`);
  });

  it("an overlay, in its background color at each level", () => {
    const backgroundImage = { src: "a.jpg", width: 10, height: 10, alt: "" };
    const props = json({ backgroundImage, overlay: { base: 0, md: 0.5 }, background: { base: "base", md: "sunken" } });
    render(view({ type: "Stack", id: "s", props: props as never, children: [] }));
    expect(cssOf()).toMatch(/@media\(min-width:768px\)\{\.viewdat-std-\w+\{background:#e4e4e7;opacity:0\.5\}\}/);
  });

  it("a Text's tone, and a RichText's text style and tone, which its blocks inherit", () => {
    const { container } = render(
      view(
        stackOf(
          { type: "Text", id: "t", props: json({ text: "Hi", tone: { base: "neutral", md: "primary" } }) as never },
          {
            type: "RichText",
            id: "r",
            props: json({
              content: { blocks: [{ type: "paragraph", content: [{ text: "Body" }] }] },
              textStyle: { base: "body", md: "heading" },
              tone: { base: "muted" },
            }) as never,
          },
        ),
      ),
    );
    const css = cssOf();
    expect(css).toContain(`@media(min-width:768px){.${container.querySelector("p")!.className}{color:#2563eb}}`);
    const rich = screen.getByText("Body").closest("div")!;
    expect(css).toContain(`.${rich.className}{margin:0;font-size:16px;line-height:24px;font-weight:400;color:#71717a;`);
    expect(css).toContain(`@media(min-width:768px){.${rich.className}{font-size:24px;line-height:32px;font-weight:600}}`);
    expect(screen.getByText("Body").closest("p")!.getAttribute("style")).toBe("margin: 0px;");
  });

  it("Text and RichText keep line breaks and spaces, as React Native does", () => {
    const content = { blocks: [{ type: "paragraph", content: [{ text: "one\ntwo" }] }] };
    render(view(stackOf({ type: "Text", id: "t", props: { text: "a\nb" } }, { type: "RichText", id: "r", props: { content: json(content) } })));
    expect(screen.getByText(/^a/).style.whiteSpace).toBe("pre-wrap");
    expect(screen.getByText(/one/).closest("div")!.style.whiteSpace).toBe("pre-wrap");
  });

  it("a RichText's align and font props, like a Text's: headings keep their sizes, take its tone and family; code keeps its own", () => {
    const content = {
      blocks: [
        { type: "heading", level: 2, content: [{ text: "Head" }] },
        { type: "paragraph", content: [{ text: "Body" }] },
        { type: "code", content: [{ text: "x = 1" }] },
      ],
    };
    const props = json({ content, tone: "muted", align: { base: "start", md: "center" }, fontFamily: "Brand", fontSize: 18, letterSpacing: 1 });
    const { container } = render(view({ type: "RichText", id: "r", props: props as never }));
    const css = cssOf();
    const rich = container.querySelector("div[class]")!;
    expect(css).toContain(
      `.${rich.className}{margin:0;font-size:18px;line-height:27px;font-weight:400;font-family:Brand;letter-spacing:1px;color:#71717a;text-align:start;`,
    );
    expect(css).toContain(`@media(min-width:768px){.${rich.className}{text-align:center}}`);
    const head = screen.getByRole("heading", { level: 2 });
    expect([head.style.fontSize, head.style.color, head.style.fontFamily]).toEqual(["32px", "", ""]);
    const pre = container.querySelector("pre")!;
    expect([pre.style.fontFamily, pre.style.color, pre.style.textAlign]).toEqual(["monospace", "", "start"]);
  });

  it("an Image's fit, aspect, and radius", () => {
    const media = { src: "a.jpg", width: 400, height: 200, alt: "A" };
    const props = json({ media, fit: { base: "cover", md: "contain" }, aspect: { base: 1, md: 2 }, radius: { base: "none", md: "md" } });
    const { container } = render(view({ type: "Image", id: "i", props: props as never }));
    const css = cssOf();
    const box = container.querySelector("img")!.parentElement!;
    expect(css).toContain(`@media(min-width:768px){.${box.className}{aspect-ratio:2;border-radius:8px}}`);
    expect(css).toContain(`@media(min-width:768px){.${container.querySelector("img")!.className}{object-fit:contain}}`);
  });

  it("a Button's tone and variant, which its glyph follows as the CSS color", () => {
    const props = json({ label: "Go", icon: "star", tone: { base: "primary", md: "danger" }, variant: { base: "solid", lg: "outline" } });
    render(view({ type: "Button", id: "b", props: props as never }));
    const button = screen.getByRole("button");
    expect(button.style.color).toBe("");
    expect(screen.getByTestId("star").getAttribute("fill")).toBe("currentColor");
    const css = cssOf();
    expect(css).toContain(`.${button.className}{border:1px solid transparent;background:#2563eb;color:#ffffff}`);
    expect(css).toContain(`@media(min-width:768px){.${button.className}{background:#dc2626}}`);
    expect(css).toContain(`@media(min-width:1024px){.${button.className}{border:1px solid #dc2626;background:transparent;color:#dc2626}}`);
  });

  it("an Icon's tone", () => {
    render(view({ type: "Icon", id: "i", props: json({ name: "star", tone: { base: "muted", md: "primary" } }) as never }));
    expect(screen.getByTestId("star").getAttribute("fill")).toBe("currentColor");
    expect(cssOf()).toMatch(/@media\(min-width:768px\)\{\.viewdat-std-\w+\{color:#2563eb\}\}/);
  });
});

describe("opacity, corners, and layers", () => {
  const cssOf = () => Array.from(document.querySelectorAll("style"), (s) => s.textContent).join("");

  it("a corner's own radius wins over `radius`, and follows the text direction", () => {
    const { container } = render(view({ type: "Stack", id: "s", props: { radius: "lg", radiusBottomStart: "none", opacity: 0.5 }, children: [] }));
    const el = top(container);
    expect(el.style.borderStartStartRadius).toBe("16px");
    expect(el.style.borderEndStartRadius).toBe("0px");
    expect(el.style.borderEndEndRadius).toBe("16px");
    expect(el.style.borderRadius).toBe("");
    expect(el.style.opacity).toBe("0.5");
  });

  it("an Image's opacity, per breakpoint", () => {
    const media = { src: "a.jpg", width: 4, height: 2, alt: "" };
    const { container } = render(view({ type: "Image", id: "i", props: json({ media, opacity: { base: 1, md: 0.25 } }) as never }));
    expect(cssOf()).toContain(`@media(min-width:768px){.${container.querySelector("img")!.parentElement!.className}{opacity:0.25}}`);
  });

  it("order moves one child among its siblings, per breakpoint, and not among layers", () => {
    const children: RNode[] = [
      { type: "Image", id: "i", props: json({ media: { src: "a.jpg", width: 4, height: 2, alt: "" }, order: { base: -1, md: 0 } }) as never },
      { type: "Text", id: "t", props: json({ text: "T", order: 1 }) as never },
    ];
    const { container } = render(view({ type: "Stack", id: "s", props: json({ direction: { base: "column", md: "row", lg: "layers" } }) as never, children }));
    const css = cssOf();
    const image = container.querySelector("img")!.parentElement!.className;
    expect(css).toMatch(new RegExp(`\\.${image}\\{[^}]*order:-1`));
    expect(css).toMatch(new RegExp(`@media\\(min-width:768px\\)\\{\\.${image}\\{[^}]*order:0`));
    expect(css).toMatch(new RegExp(`@media\\(min-width:1024px\\)\\{\\.${image}\\{[^}]*order:unset`));
  });

  it("layers: the children after the first cover it, where the direction is `layers`", () => {
    const props = json({ direction: { base: "column", md: "layers" } });
    const { container } = render(
      view({
        type: "Stack",
        id: "s",
        props: props as never,
        children: [
          { type: "Text", id: "a", props: { text: "A" } },
          { type: "Text", id: "b", props: { text: "B" } },
        ],
      }),
    );
    const names = top(container).className.split(" ");
    expect(names).toHaveLength(2);
    const css = cssOf();
    const later = `.${names[1]}>:not(.viewdat-std-behind,style,link,script,template)~:not(.viewdat-std-behind,style,link,script,template)`;
    expect(css).toContain(`${later}{}@media(min-width:768px){${later}{position:absolute !important;inset:0 !important}}`);
    // The container: a positioned column at every level.
    expect(css).toContain(`.${names[0]}{box-sizing:border-box;position:relative;isolation:isolate;display:flex;flex-direction:column}`);
  });
});

describe("raw values (defineStd({ raw }))", () => {
  it("px, hex colors, colors per scheme, and a node's own font, inline and per breakpoint", () => {
    const { container } = render(
      view({
        type: "Stack",
        id: "s",
        props: json({ padding: 37, gap: { base: 6, md: "lg" }, radius: 3, background: "#123456", border: { light: "#cccccc", dark: "#333333" } }) as never,
        children: [
          { type: "Text", id: "t", props: json({ text: "Hi", tone: "#aa0000", fontSize: 18, fontWeight: "800", fontFamily: "Inter" }) as never },
          { type: "Button", id: "b", props: json({ label: "Go", tone: "#fde047" }) as never },
          {
            type: "Stack",
            id: "dark",
            props: { colorScheme: "dark" },
            children: [{ type: "Text", id: "d", props: json({ text: "Dark", tone: { light: "#111111", dark: "#eeeeee" } }) as never }],
          },
        ],
      }),
    );
    const el = top(container);
    const css = Array.from(document.querySelectorAll("style"), (s) => s.textContent).join("");
    expect(css).toMatch(/padding-top:37px;padding-bottom:37px;padding-inline-start:37px;padding-inline-end:37px;gap:6px/);
    expect(css).toContain(`@media(min-width:768px){.${el.className}{gap:24px}}`);
    expect(css).toContain("background-color:#123456");
    expect(css).toContain("border-top-color:#cccccc");
    expect(css).toContain("border-radius:3px");
    const hi = screen.getByText("Hi");
    expect(hi.style.fontSize).toBe("18px");
    expect(hi.style.lineHeight).toBe("27px");
    expect(hi.style.fontWeight).toBe("800");
    expect(hi.style.fontFamily).toBe("Inter");
    expect(hi.style.color).toBe("rgb(170, 0, 0)");
    expect(screen.getByRole("button").style.color).toBe("rgb(0, 0, 0)");
    expect(screen.getByText("Dark").style.color).toBe("rgb(238, 238, 238)");
  });
});

describe("links", () => {
  const button = (press: object, props: object = {}): RNode => ({ type: "Button", id: "b", props: { label: "Go", ...props }, on: { press: press as never } });
  const href = (press: object, extra: object = {}) => {
    const { container, unmount } = render(view(button(press), undefined, extra));
    const found = container.querySelector("a")?.getAttribute("href") ?? null;
    unmount();
    return found;
  };

  it("a press that only goes to a URL the app allows is a real link, as the router spells it", () => {
    expect(href({ do: "openUrl", url: "https://x.test/a" })).toBe("https://x.test/a");
    expect(href({ do: "navigate", to: "/docs?a=1" })).toBe("/docs?a=1");
    const navigation = { navigate: () => {}, back: () => {}, openUrl: () => {}, href: (to: string) => `/app${to}` };
    expect(href({ do: "navigate", to: "/docs" }, { navigation })).toBe("/app/docs");

    expect(href({ do: "openUrl", url: "javascript:alert(1)" })).toBeNull();
    // What it opens depends on `baseUrl`, so it is a button that opens the resolved URL.
    expect(href({ do: "openUrl", url: "/help" })).toBeNull();
    expect(href({ do: "openUrl", url: "https://x.test/a" }, { allowUrls: ["https://y.test"] })).toBeNull();
    expect(href({ do: "navigate", to: "//evil.test" })).toBeNull();
    expect(href({ do: "navigate", to: "/\\evil.test" })).toBeNull();
    expect(href({ do: "server", event: "x" })).toBeNull();
    expect(href({ do: "sequence", actions: [{ do: "navigate", to: "/docs" }] })).toBeNull();
  });

  it("a rich text link follows the same rules", () => {
    const content = json({ blocks: [{ type: "paragraph", content: [{ text: "site", link: { do: "openUrl", url: "https://x.test" } }] }] });
    const { container } = render(view({ type: "RichText", id: "r", props: { content } }, undefined, { allowUrls: ["https://y.test"] }));
    expect(container.querySelector("a")!.hasAttribute("href")).toBe(false);
  });

  it("plain clicks run the action; new-tab clicks are the browser's; a disabled link is a disabled button", () => {
    const navigate = vi.fn();
    const navigation = { navigate, back: () => {}, openUrl: () => {} };
    const go = { do: "navigate", to: "/docs" };
    const { rerender } = render(view(button(go), undefined, { navigation }));
    const link = screen.getByRole("link", { name: "Go" });
    expect(fireEvent.click(link, { metaKey: true })).toBe(true);
    expect(navigate).not.toHaveBeenCalled();
    expect(fireEvent.click(link)).toBe(false);
    expect(navigate).toHaveBeenCalledTimes(1);
    rerender(view(button(go, { disabled: true }), undefined, { navigation }));
    expect((screen.getByRole("button", { name: "Go" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("a Stack with a press is one link beside its content, named by it, so nothing interactive is nested", () => {
    const navigate = vi.fn();
    const navigation = { navigate, back: () => {}, openUrl: () => {} };
    const card = (props: object): RNode => ({
      type: "Stack",
      id: "card",
      props: props as never,
      on: { press: { do: "navigate", to: "/p/1" } },
      children: [{ type: "Text", id: "t", props: { text: "Mug" } }, button({ do: "setState", values: { n: 1 } })],
    });
    const { rerender } = render(view(card({}), undefined, { navigation }));
    const link = screen.getByRole("link", { name: /Mug/ });
    expect(link.getAttribute("href")).toBe("/p/1");
    expect(link.contains(screen.getByRole("button", { name: "Go" }))).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Go" }));
    expect(navigate).not.toHaveBeenCalled();
    fireEvent.click(link);
    expect(navigate).toHaveBeenCalledTimes(1);
    rerender(view(card({ a11yLabel: "A mug" }), undefined, { navigation }));
    expect(screen.getByRole("link", { name: "A mug" })).toBeTruthy();
  });
});

describe("server rendering", () => {
  it("writes no CSS a prop's value carries, and only heading elements that exist", () => {
    const evil = "red;position:fixed;inset:0;background:url(https://evil.test/t)";
    const photo = { src: "a.jpg", width: 4, height: 3, alt: "" };
    const text = (props: object) => ({ type: "Text", props: { text: "x", ...props } });
    const rich = (blocks: unknown[], props = {}) => ({ type: "RichText", props: { ...props, content: { blocks } } });
    const nodes = [
      text({ align: `center;${evil}`, width: { fixed: `1px;${evil}` }, minWidth: evil, lines: `1;${evil}` }),
      rich([], { align: evil }),
      { type: "Image", props: { media: { ...photo, placeholder: { color: evil } }, aspect: `1;${evil}`, fit: evil } },
      { type: "Image", props: { media: { ...photo, placeholder: { color: "url(https://evil.test/t)" } } } },
      { type: "Stack", props: { backgroundImage: { ...photo, placeholder: { color: evil } }, overlay: evil }, children: [] },
      rich([
        { type: "heading", level: "1 onclick=x", content: [{ text: "a" }] },
        { type: "heading", level: 7, content: [{ text: "b" }] },
      ]),
      text({ heading: 9 }),
    ];
    const root = { type: "Stack", id: "root", props: {}, children: nodes } as never;
    const html = renderDocumentToString(doc(root), { registry, theme: stdTheme, breakpoints: stdBreakpoints, as: "region" });
    expect(html).not.toMatch(/evil|fixed|onclick/);
    expect(html.match(/<h\d/g)).toEqual(["<h1", "<h6", "<h6"]);
    // A run whose tone or highlight is null has none.
    const plain = renderDocumentToString(doc(text({ text: [{ text: "x", tone: null, highlight: null }] }) as never), { registry, theme: stdTheme });
    expect(plain).not.toContain("<mark");
  });

  const page = (): Document =>
    doc({
      type: "Stack",
      id: "root",
      props: { direction: { base: "column", md: "row" }, gap: { base: "sm", lg: "xl" } },
      children: [
        { type: "Text", id: "t", props: { text: "hello", width: { base: "fill", md: { fixed: 200 } } } },
        {
          type: "Image",
          id: "img",
          props: {
            media: { src: "a.jpg", width: 4, height: 3, alt: "pic", sources: [{ width: 2, src: "b.jpg" }] },
            width: { base: "fill", lg: { fixed: 400 } },
          },
        },
      ],
    });

  it("paints gradients in the markup, per breakpoint and over a background image", () => {
    const photo = { src: "a.jpg", width: 4, height: 3, alt: "" };
    const html = renderDocumentToString(
      doc({
        type: "Stack",
        id: "root",
        props: { gradient: { base: "none", md: "primary" } },
        children: [{ type: "Stack", id: "hero", props: { backgroundImage: photo, gradient: "scrim" }, children: [] }],
      }),
      { registry, theme: stdTheme, breakpoints: stdBreakpoints, as: "region" },
    );
    expect(html).toContain(`@media(min-width:768px){.viewdat-std-`);
    expect(html).toContain(`{background-image:${stdTheme.gradient.primary}}}`);
    expect(html).toContain(`background-image:${stdTheme.gradient.scrim}`);
  });

  it("emits the media-query stylesheet once, in the markup, and hydrates without a mismatch", async () => {
    const html = renderDocumentToString(page(), { registry, theme: stdTheme, breakpoints: stdBreakpoints, as: "region" });
    expect(html).toContain("hello");
    expect(html.match(/@media\(min-width:768px\)/g)!.length).toBeGreaterThanOrEqual(1);
    const root1 = html.match(/class="(viewdat-std-[a-z0-9]+)"/)![1]!;
    expect(html.match(new RegExp(`\\.${root1}\\{box-sizing:border-box;display:flex`, "g"))).toHaveLength(1);
    expect(html).toContain("srcSet=");

    const el = document.createElement("div");
    el.innerHTML = html;
    document.body.append(el);
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const recoverable = vi.fn();
    await act(async () => {
      root = hydrateRoot(
        el,
        <ViewdatProvider registry={registry} theme={stdTheme} breakpoints={stdBreakpoints}>
          <ViewdatView document={page()} />
        </ViewdatProvider>,
        { onRecoverableError: recoverable },
      );
    });
    expect(recoverable).not.toHaveBeenCalled();
    expect(errors.mock.calls.filter((c) => !String(c[0]).includes("multiple renderers"))).toEqual([]);
    expect(el.querySelector(`.${root1}`)).not.toBeNull();
    expect(screen.getByText("hello")).toBeTruthy();
  });
});

const Badge = ({ props }: { props: { text: string } }) => <b>{props.text}</b>;

describe("composition", () => {
  it("an app catalog that includes std un-namespaced renders std next to its own components", () => {
    const app = defineCatalog({
      name: "shop",
      version: 2,
      tokens: {
        space: ["none", "xs", "sm", "md", "lg", "xl"],
        radius: ["none", "sm", "md", "lg", "full"],
        tone: ["neutral", "muted", "primary", "success", "warning", "danger"],
        surface: ["base", "raised", "sunken", "border"],
        textStyle: ["display", "title", "heading", "subheading", "body", "label", "caption", "code"],
        breakpoint: ["sm", "md", "lg"],
      },
      include: [{ catalog: std, adopted: { 1: 2 } }],
      components: { Badge: component({ props: z.object({ text: z.string() }) }) },
    });
    const shop = createRegistry(app, { ...stdComponents(), Badge });
    render(
      <ViewdatProvider registry={shop} theme={stdTheme}>
        <ViewdatView document={doc(stackOf({ type: "Text", id: "t", props: { text: "from std" } }, { type: "Badge", id: "b", props: { text: "from app" } }))} />
      </ViewdatProvider>,
    );
    expect(screen.getByText("from std")).toBeTruthy();
    expect(screen.getByText("from app").tagName).toBe("B");
  });

  it("an app's own component is built from std's, which take only the props it passes", () => {
    const { Stack, Text, TextField } = stdComponents();
    render(
      <ViewdatProvider registry={createStdRegistry()} theme={stdTheme}>
        <Stack props={{ direction: "row", gap: "sm" }}>
          <Text props={{ text: "Ada" }} />
          <TextField props={{ label: "Name", value: "Ada" }} />
        </Stack>
      </ViewdatProvider>,
    );
    expect(screen.getByText("Ada").parentElement!.style.flexDirection).toBe("row");
    expect((screen.getByLabelText("Name") as HTMLInputElement).readOnly).toBe(true);
    // @ts-expect-error a prop std doesn't have
    const wrong = <Text props={{ words: "Ada" }} />;
    expect(wrong).toBeTruthy();
  });

  it("the same implementations make the registry of a catalog that includes std with raw values", () => {
    const app = defineCatalog({
      name: "sites",
      version: 1,
      include: [{ catalog: defineStd({ raw: ["space", "color"] }), adopted: { 1: 1 } }],
      components: { Badge: component({ props: z.object({ text: z.string() }) }) },
    });
    const registry = createRegistry(app, { ...stdComponents(), Badge });
    expect(registry.get("Stack")).toBeTruthy();
  });
});
