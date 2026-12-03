// @vitest-environment jsdom
// Server-rendered pages hydrated the way an app does it: `<ViewdatView path initialDocument>` with a client.
import { act } from "@testing-library/react";
import { hydrateRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { Document, Node as RNode } from "@viewdat/protocol";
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
  const el = document.createElement("div");
  el.innerHTML = html;
  document.body.append(el);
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
  expect(saved).toEqual({ document: doc, theme: brand });
  const { el, loadTheme } = await hydrate(html, saved.document, { initialTheme: saved.theme });
  expect(el.querySelector("p")!.style.color).toBe("rgb(18, 52, 86)");
  expect(loadTheme).not.toHaveBeenCalled();
});

it("theme fonts the allowlist refuses aren't in the markup", () => {
  const html = serverRender(page(), { initialTheme: brand, allowUrls: ["https://cdn.test/a"] });
  expect(html).not.toContain("b.woff2");
});
