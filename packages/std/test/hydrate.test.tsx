// @vitest-environment jsdom
// Server-rendered pages hydrated the way an app does it: `<ViewdatView path initialDocument>` with a client.
import { act } from "@testing-library/react";
import { hydrateRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Document, Node as RNode, Value } from "@viewdat/protocol";
import { defineTheme } from "@viewdat/catalog";
import { ViewdatProvider, ViewdatView, createClient, readDocumentScript } from "@viewdat/react-dom";
import { documentScript, renderDocumentToString, type RenderDocumentOptions } from "@viewdat/react-dom/server";
import { std } from "@viewdat/std";
import { stdBreakpoints, stdTheme } from "@viewdat/std/client";
import { createStdRegistry } from "@viewdat/std/web";

const registry = createStdRegistry();
const builtIn = defineTheme(std, stdTheme as never, { serverOverridable: ["tone", "textStyle", "fonts"] });
const brand = {
  tokens: { tone: { neutral: { color: "#123456", onColor: "#ffffff", subtle: "#eeeeee" } } },
  fonts: { brand: { family: 'Bra"nd', files: { "400": "https://cdn.test/a.woff2", "700italic": "https://cdn.test/b.woff2" } } },
};

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/**
 * Parses server output into the page the way a browser does. jsdom doesn't apply a parsed `muted` attribute to the
 * element's `muted` (a browser does, and React's hydration compares the two).
 */
function parse(html: string): HTMLDivElement {
  const el = document.createElement("div");
  el.innerHTML = html;
  for (const v of el.querySelectorAll("video")) v.muted = v.hasAttribute("muted");
  document.body.append(el);
  return el;
}

/** Renders as a server does: without a `window`. */
function serverRender(doc: Document, options: Partial<RenderDocumentOptions> = {}): string {
  vi.stubGlobal("window", undefined);
  try {
    return renderDocumentToString(doc, { registry, theme: builtIn, breakpoints: stdBreakpoints, as: "region", ...options });
  } finally {
    vi.unstubAllGlobals();
  }
}

const page = (...children: RNode[]): Document => ({
  viewdat: "1.0",
  path: "/a",
  theme: "brand@1",
  root: { type: "Stack", id: "root", children },
  state: { name: "" },
});

async function hydrate(html: string, doc: Document, extra: object = {}) {
  const el = parse(html);
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  const recoverable = vi.fn();
  const loadTheme = vi.fn(async () => ({ kind: "theme" as const, theme: brand }));
  const transport = { loadDocument: vi.fn(), sendEvent: vi.fn(), loadTheme } as never;
  const client = createClient({ baseUrl: "https://x.test", catalog: std, breakpoints: stdBreakpoints, transport });
  await act(async () => {
    root = hydrateRoot(
      el,
      <ViewdatProvider client={client} registry={registry} theme={builtIn}>
        <ViewdatView path="/a" initialDocument={doc} {...extra} />
      </ViewdatProvider>,
      { onRecoverableError: recoverable },
    );
  });
  expect(recoverable).not.toHaveBeenCalled();
  expect(errors.mock.calls.filter((c) => !String(c[0]).includes("multiple renderers"))).toEqual([]);
  return { el, loadTheme };
}

const field: RNode = { type: "TextField", id: "f", props: { label: "Name", value: { $state: "name" } } };

it("a server theme is in the first paint, and hydration keeps it without fetching it", async () => {
  const doc = page({ type: "Text", id: "t", props: { text: "hi" } }, field);
  const html = serverRender(doc, { initialTheme: brand });
  expect(html).toContain("color:#123456");
  expect(html).toContain('@font-face{font-family:"Bra\\22 nd";src:url("https://cdn.test/a.woff2");font-weight:400;font-style:normal;font-display:swap}');
  expect(html).toContain("font-weight:700;font-style:italic");

  document.body.innerHTML = documentScript(doc, { theme: brand });
  const saved = readDocumentScript()!;
  expect(saved).toEqual({ path: doc.path, document: doc, theme: brand });
  const { el, loadTheme } = await hydrate(html, saved.document, { initialTheme: saved.theme });
  expect(el.querySelector("p")!.style.color).toBe("rgb(18, 52, 86)");
  expect(loadTheme).not.toHaveBeenCalled();
});

it("theme fonts the allowlist refuses aren't in the markup", () => {
  const html = serverRender(page(), { initialTheme: brand, allowUrls: ["https://cdn.test/a"] });
  expect(html).not.toContain("b.woff2");
});

it("the second-pass components hydrate without a mismatch: layers, order, maps, Video, Embed, Select, DateField, a blurhash, and a busy Button's and a Switch's motion", async () => {
  const photo = { src: "https://cdn.test/p.jpg", width: 1200, height: 800, alt: "A river", placeholder: { blurhash: "LuDwzS%JV@R.Y8NLkCs.xvR.S6ad" } };
  const video = {
    sources: [{ src: "https://cdn.test/v.mp4", type: "video/mp4" }],
    width: 1920,
    height: 1080,
    alt: "",
    poster: photo,
    captions: [{ src: "https://cdn.test/en.vtt", lang: "en", label: "English" }],
  };
  const doc: Document = {
    ...page(
      {
        type: "Stack",
        id: "hero",
        props: { direction: { base: "column", md: "layers" }, radius: "lg", radiusTopStart: { base: "none", md: "sm" }, opacity: { base: 1, md: 0.9 } },
        children: [
          { type: "Image", id: "i", props: { media: photo, aspect: { base: 1.5, md: 2.3 } } },
          { type: "Text", id: "c", props: { text: "Caption", order: { base: -1, md: 0 }, tone: { base: "neutral", md: "primary" } } },
        ],
      },
      { type: "Video", id: "v", props: { video, autoplay: true, loop: true, controls: false } },
      { type: "Embed", id: "e", props: { url: "https://maps.test/embed?x=1", title: "Map" } },
      { type: "Embed", id: "blocked", props: { url: "https://evil.test/", title: "Nope" } },
      { type: "Select", id: "s", props: { label: "Size", placeholder: "Choose", value: { $state: "size" }, options: [{ value: "m", label: "Medium" }] } },
      { type: "DateField", id: "d", props: { label: "Date", value: { $state: "date" }, min: "2026-01-01" } },
      { type: "Button", id: "b", props: { label: "Save", busy: true } },
      { type: "Switch", id: "w", props: { label: "On", checked: true } },
    ),
    state: { name: "", size: "", date: "2026-03-14" },
  };
  const withEmbeds = createStdRegistry({ embeds: ["https://maps.test/embed"] });
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  const html = serverRender(doc, { registry: withEmbeds });
  expect(html).toContain("<video");
  expect(html).toContain('src="https://maps.test/embed?x=1"');
  expect(html).not.toContain("evil.test");
  // The blurhash is decoded on the client only: the server output keeps the average color.
  expect(html).not.toContain("data:image/png");
  const el = parse(html);
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  const recoverable = vi.fn();
  const transport = { loadDocument: vi.fn(), sendEvent: vi.fn(), loadTheme: vi.fn() } as never;
  const client = createClient({ baseUrl: "https://x.test", catalog: std, breakpoints: stdBreakpoints, transport });
  await act(async () => {
    root = hydrateRoot(
      el,
      <ViewdatProvider client={client} registry={withEmbeds} theme={builtIn} onDiagnostic={() => {}}>
        <ViewdatView path="/a" initialDocument={doc} />
      </ViewdatProvider>,
      { onRecoverableError: recoverable },
    );
  });
  expect(recoverable).not.toHaveBeenCalled();
  expect(errors.mock.calls.filter((c) => !String(c[0]).includes("multiple renderers")).map((c) => c.map(String).join(" ").slice(-1500))).toEqual([]);
  expect((el.querySelector("video") as HTMLVideoElement).muted).toBe(true);
  expect((el.querySelector("input[type=date]") as HTMLInputElement).value).toBe("2026-03-14");
});

it("a Text with inline runs hydrates, its URL links real links before JavaScript runs", async () => {
  const runs = [{ text: "Read the " }, { text: "docs", link: { do: "navigate", to: "/docs" } }, { text: " now", marks: ["bold"] }];
  const doc = page({ type: "Text", id: "t", props: { text: runs as unknown as Value, heading: 2, lines: 2 } });
  const html = serverRender(doc);
  expect(html).toMatch(/<h2[^>]*>.*<a href="\/docs"[^>]*>docs<\/a>.*<strong> now<\/strong>.*<\/h2>/);
  const { el } = await hydrate(html, doc);
  expect(el.querySelector("h2")!.textContent).toBe("Read the docs now");
});

describe("an autoplaying Video in server output", () => {
  const video = {
    sources: [{ src: "https://cdn.test/v.mp4", type: "video/mp4" }],
    width: 1920,
    height: 1080,
    alt: "",
    poster: { src: "https://cdn.test/p.jpg", width: 1920, height: 1080, alt: "" },
  };
  const doc = page({ type: "Video", id: "v", props: { video, autoplay: true, loop: true, controls: false } });
  const reduceMotion = (reduce: boolean) =>
    vi.stubGlobal("matchMedia", (q: string) => ({
      matches: reduce && q.includes("reduced-motion"),
      media: q,
      addEventListener() {},
      removeEventListener() {},
    }));

  it("is muted, so it plays on a page that never hydrates, and shows users who reduce motion its poster instead", () => {
    const html = serverRender(doc);
    const el = parse(html);
    const v = el.querySelector("video")!;
    expect([v.hasAttribute("muted"), v.hasAttribute("autoplay")]).toEqual([true, true]);
    expect(v.parentElement!.classList.contains("viewdat-std-video-auto")).toBe(true);
    const still = v.nextElementSibling as HTMLImageElement;
    expect([still.tagName, still.getAttribute("src"), still.getAttribute("loading"), still.getAttribute("alt")]).toEqual([
      "IMG",
      "https://cdn.test/p.jpg",
      "lazy",
      "",
    ]);
    expect(html).toContain("@media (prefers-reduced-motion:reduce){.viewdat-std-video-auto>video{visibility:hidden}");
  });

  it("hydrates without a mismatch and keeps playing, muted, for users who don't reduce motion", async () => {
    const html = serverRender(doc);
    reduceMotion(false);
    const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
    const load = vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
    const { el } = await hydrate(html, doc);
    const v = el.querySelector("video")!;
    expect([v.muted, v.autoplay, v.controls]).toEqual([true, true, false]);
    expect(play).toHaveBeenCalled();
    expect(load).not.toHaveBeenCalled();
  });

  it("goes back to its poster, with controls, once hydrated for users who reduce motion", async () => {
    const html = serverRender(doc);
    reduceMotion(true);
    vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
    // The browser started it from the markup, before the page hydrated.
    vi.spyOn(HTMLMediaElement.prototype, "paused", "get").mockReturnValue(false);
    const load = vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
    const { el } = await hydrate(html, doc);
    const v = el.querySelector("video")!;
    expect(load).toHaveBeenCalled();
    expect([v.autoplay, v.controls]).toEqual([false, true]);
    expect(v.parentElement!.classList.contains("viewdat-std-video-auto")).toBe(false);
    expect(el.querySelector("img")).toBeNull();
  });
});

it("what the user typed or checked before hydration goes into state", async () => {
  const doc: Document = {
    ...page(
      { type: "TextField", id: "f", props: { label: "Name", value: { $state: "name" } } },
      { type: "Checkbox", id: "c", props: { label: "Agree", checked: { $state: "agree" } } },
      {
        type: "Select",
        id: "s",
        props: {
          label: "Size",
          value: { $state: "size" },
          options: [
            { value: "s", label: "S" },
            { value: "m", label: "M" },
          ],
        },
      },
      { type: "Text", id: "echo", props: { text: { $state: "name" } } },
      { type: "Text", id: "echo2", props: { text: { $state: "size" } } },
    ),
  };
  const el = parse(serverRender(doc));
  (el.querySelector("input:not([type=checkbox])") as HTMLInputElement).value = "Ada";
  (el.querySelector("input[type=checkbox]") as HTMLInputElement).checked = true;
  (el.querySelector("select") as HTMLSelectElement).value = "m";
  vi.spyOn(console, "error").mockImplementation(() => {});
  const transport = { loadDocument: vi.fn(), sendEvent: vi.fn(), loadTheme: vi.fn() } as never;
  const client = createClient({ baseUrl: "https://x.test", catalog: std, breakpoints: stdBreakpoints, transport });
  await act(async () => {
    root = hydrateRoot(
      el,
      <ViewdatProvider client={client} registry={registry} theme={builtIn}>
        <ViewdatView path="/a" initialDocument={doc} />
      </ViewdatProvider>,
      { onRecoverableError: () => {} },
    );
  });
  expect((el.querySelector("input:not([type=checkbox])") as HTMLInputElement).value).toBe("Ada");
  expect((el.querySelector("input[type=checkbox]") as HTMLInputElement).checked).toBe(true);
  expect(el.textContent).toContain("Ada");
  expect(el.textContent).toMatch(/m$/);
});
