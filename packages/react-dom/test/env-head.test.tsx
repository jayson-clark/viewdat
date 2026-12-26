// @vitest-environment jsdom
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { hydrateRoot, type Root } from "react-dom/client";
import { ViewdatProvider, ViewdatView, RouteFrame, createClient } from "@viewdat/react-dom";
import { headTags, renderDocumentToString } from "@viewdat/react-dom/server";
import { catalog, doc, fakeTransport, registry } from "../../react/test/fixtures.js";

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  cleanup();
  document.body.innerHTML = "";
  document.head.innerHTML = "";
  document.title = "";
  vi.restoreAllMocks();
});

const BREAKPOINTS = { sm: 0, md: 600, lg: 900 };

const page = () =>
  doc(
    {
      type: "Stack",
      id: "root",
      children: [
        { type: "Text", id: "desk", props: { text: "desktop" }, visible: { $env: "breakpoint", eq: "lg" } },
        { type: "Text", id: "mob", props: { text: "mobile" }, visible: { $env: "breakpoint", not: true, eq: "lg" } },
        { type: "Text", id: "dark", props: { text: { $env: "colorScheme" } } },
      ],
    },
    undefined,
    "/p",
  );

describe("a document without a client", () => {
  it("follows the device's environment", () => {
    const d = doc({ type: "Text", id: "t", props: { text: { $env: "orientation" } } }, undefined, "/p");
    const size = (width: number, height: number) => Object.assign(window, { innerWidth: width, innerHeight: height });
    const before = { width: window.innerWidth, height: window.innerHeight };
    vi.stubGlobal("requestAnimationFrame", (fn: () => void) => (fn(), 1));
    size(800, 400);
    const { container } = render(
      <ViewdatProvider registry={registry}>
        <ViewdatView document={d} />
      </ViewdatProvider>,
    );
    expect(container.textContent).toBe("landscape");
    size(400, 800);
    act(() => void window.dispatchEvent(new Event("resize")));
    expect(container.textContent).toBe("portrait");
    size(before.width, before.height);
    vi.unstubAllGlobals();
  });
});

describe("hidden by breakpoint", () => {
  it("min resolves in server rendering without a client, in the registry catalog's breakpoint order", () => {
    // Without widths, `visible` resolves from `initialEnv` (no CSS variants).
    const wide = doc({ type: "Text", id: "t", props: { text: "wide" }, visible: { $env: "breakpoint", min: "md" } }, undefined, "/p");
    expect(renderDocumentToString(wide, { registry, initialEnv: { breakpoint: "lg" } })).toContain(">wide<");
    expect(renderDocumentToString(wide, { registry, initialEnv: { breakpoint: "sm" } })).not.toContain(">wide<");
    // With `min`, `visible` is plain CSS too: hidden at sm only.
    const html = renderDocumentToString(doc({ type: "Text", id: "v", props: { text: "md+" }, visible: { $env: "breakpoint", min: "md" } }, undefined, "/p"), {
      registry,
      breakpoints: BREAKPOINTS,
    });
    expect(html).toMatch(/class="viewdat-hide-0-600"/);
  });

  it("a page whose providers have other widths hides each one's nodes at its own", () => {
    const at = (md: number, lg: number) => renderDocumentToString(page(), { registry, breakpoints: { sm: 0, md, lg } });
    const rules = (html: string) => new Map([...html.matchAll(/(@media [^{]*)\{(\.[\w-]+)\{/g)].map((m) => [m[2]!, m[1]!]));
    const a = rules(at(600, 900));
    const b = rules(at(700.5, 900));
    expect([...a.keys()]).toEqual([".viewdat-hide-0-600", ".viewdat-hide-600-900", ".viewdat-hide-900-up"]);
    expect([...b.keys()]).toEqual([".viewdat-hide-0-700_5", ".viewdat-hide-700_5-900", ".viewdat-hide-900-up"]);
    // A class that both have hides at the same widths.
    for (const [name, media] of b) if (a.has(name)) expect(a.get(name)).toBe(media);
  });

  it("renders both nodes in display:contents wrappers with one stylesheet, and hydrates without a mismatch", async () => {
    const html = renderDocumentToString(page(), { registry, breakpoints: BREAKPOINTS, initialEnv: { colorScheme: "dark" } });
    expect(html).toContain("desktop");
    expect(html).toContain("mobile");
    expect(html).toContain("display:contents");
    expect(html.match(/\.viewdat-hide-0-600\{display:none!important\}/g)).toHaveLength(1);
    expect(html.match(/@media \(min-width:900px\)/g)).toHaveLength(1);
    expect(html).toContain(">dark<");
    // desktop is hidden at sm and md; mobile at lg.
    expect(html).toMatch(/class="viewdat-hide-0-600 viewdat-hide-600-900"[^>]*>(<style[^>]*>[^<]*<\/style>)?<p[^>]*>desktop/);
    expect(html).toMatch(/class="viewdat-hide-900-up"/);

    const container = document.createElement("div");
    container.innerHTML = html;
    document.body.append(container);
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const recoverable: unknown[] = [];
    const { transport } = fakeTransport({});
    const client = createClient({ baseUrl: "https://x", catalog, platform: "web", transport, breakpoints: BREAKPOINTS });
    await act(async () => {
      root = hydrateRoot(
        container,
        <ViewdatProvider client={client} registry={registry} initialEnv={{ colorScheme: "dark" }}>
          <RouteFrame path="/p">
            <ViewdatView path="/p" initialDocument={page()} />
          </RouteFrame>
        </ViewdatProvider>,
        { onRecoverableError: (e) => recoverable.push(e) },
      );
    });
    expect(recoverable).toEqual([]);
    expect(errors.mock.calls.filter(([m]) => String(m).includes("hydrat"))).toEqual([]);
  });

  it("feeds the viewport, color scheme and reduced motion into the client's environment, one frame after a resize", async () => {
    const { transport } = fakeTransport({ "/p": page() });
    const client = createClient({ baseUrl: "https://x", catalog, platform: "web", transport, breakpoints: BREAKPOINTS });
    const mq = { matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() };
    window.matchMedia = vi.fn(() => mq) as never;
    Object.assign(window, { innerWidth: 700, innerHeight: 900 });
    render(
      <ViewdatProvider client={client} registry={registry}>
        <span />
      </ViewdatProvider>,
    );
    expect(client.env.get()).toMatchObject({ breakpoint: "md", orientation: "portrait", colorScheme: "dark", reducedMotion: true });
    Object.assign(window, { innerWidth: 1000 });
    window.dispatchEvent(new Event("resize"));
    window.dispatchEvent(new Event("resize"));
    await waitFor(() => expect(client.env.get().breakpoint).toBe("lg"));
  });
});

describe("head metadata", () => {
  const meta = {
    title: "fallback",
    head: {
      title: "Cart <1>",
      description: "Your cart",
      canonical: "https://x.test/cart",
      robots: "noindex",
      openGraph: { title: "Cart", "og:image": "https://x.test/i.png" },
      twitter: { card: "summary" },
      jsonLd: [{ "@type": "Thing", name: "</script><b>" }],
      alternates: [{ hreflang: "de", href: "https://x.test/de/cart" }],
    },
  };

  it("headTags writes title, meta, link and escaped JSON-LD tags", () => {
    const html = headTags({ meta });
    expect(html).toContain("<title>Cart &#60;1&#62;</title>");
    expect(html).toContain('<meta name="description" content="Your cart" data-viewdat-head>');
    expect(html).toContain('<link rel="canonical" href="https://x.test/cart" data-viewdat-head>');
    expect(html).toContain('<meta property="og:title" content="Cart" data-viewdat-head>');
    expect(html).toContain('<meta property="og:image" content="https://x.test/i.png" data-viewdat-head>');
    expect(html).toContain('<meta name="twitter:card" content="summary" data-viewdat-head>');
    expect(html).toContain('<link rel="alternate" hreflang="de" href="https://x.test/de/cart" data-viewdat-head>');
    expect(html).toContain('<script type="application/ld+json" data-viewdat-head>');
    expect(html).not.toContain("</script><b>");
    expect(html).toContain("\\u003c/script>");
    expect(headTags({ meta: { title: "Only" } })).toBe("<title>Only</title>");
    expect(headTags({})).toBe("");
  });

  it("the route view keeps document.title and the managed tags current; a region doesn't", async () => {
    const withMeta = () => ({ ...doc({ type: "Text", id: "t", props: { text: "x" } }, undefined, "/c"), meta });
    const { transport } = fakeTransport({ "/c": withMeta(), "/r": withMeta() });
    const client = createClient({ baseUrl: "https://x", catalog, platform: "web", transport });
    // A region first: it leaves the head alone.
    const region = render(
      <ViewdatProvider client={client} registry={registry}>
        <ViewdatView path="/r" />
      </ViewdatProvider>,
    );
    await region.findByText("x");
    expect(document.title).toBe("");
    region.unmount();

    const route = render(
      <ViewdatProvider client={client} registry={registry}>
        <RouteFrame path="/c">
          <ViewdatView path="/c" />
        </RouteFrame>
      </ViewdatProvider>,
    );
    await waitFor(() => expect(document.title).toBe("Cart <1>"));
    expect(document.head.querySelectorAll("[data-viewdat-head]").length).toBe(8);
    expect(document.head.querySelector('meta[name="description"]')?.getAttribute("content")).toBe("Your cart");
    route.unmount();
    expect(document.head.querySelectorAll("[data-viewdat-head]").length).toBe(0);
  });
});

describe("theme fonts", () => {
  it("registers each file once with FontFace and reports a failed one", async () => {
    const added: unknown[] = [];
    const faces: { family: string; src: string; desc: unknown }[] = [];
    class FakeFace {
      constructor(
        public family: string,
        public src: string,
        public desc: unknown,
      ) {
        faces.push({ family, src, desc });
      }
      load() {
        return this.src.includes("bad") ? Promise.reject(new Error("404")) : Promise.resolve(this);
      }
    }
    Object.assign(globalThis, { FontFace: FakeFace });
    Object.assign(document, { fonts: { add: (f: unknown) => added.push(f) } });
    const { webPlatform } = await import("../src/platform.js");
    const report = vi.fn();
    const fonts = { display: { family: "Fraunces", files: { "400": "https://c/a.woff2", "700italic": "https://c/bad.woff2" } } };
    webPlatform.loadFonts!(fonts, report);
    webPlatform.loadFonts!(fonts, report);
    await vi.waitFor(() => expect(report).toHaveBeenCalledTimes(1));
    expect(faces).toHaveLength(2); // the second call finds both registered
    expect(faces[0]).toMatchObject({ family: "Fraunces", desc: { weight: "400", style: "normal" } });
    expect(added).toHaveLength(1);
    expect(report.mock.calls[0]![0].code).toBe("font_failed");
  });
});

describe("regions", () => {
  it("a view outside a route screen is visible only while it intersects the viewport; an explicit visible overrides", async () => {
    let notify!: (entries: { isIntersecting: boolean }[]) => void;
    class FakeIO {
      constructor(cb: (e: { isIntersecting: boolean }[]) => void) {
        notify = cb;
      }
      observe() {}
      disconnect() {}
    }
    Object.assign(globalThis, { IntersectionObserver: FakeIO });
    const { transport } = fakeTransport({ "/a": doc({ type: "Text", id: "a", props: { text: "a" } }, undefined, "/a") });
    const client = createClient({ baseUrl: "https://x", catalog, platform: "web", transport });
    const calls: boolean[] = [];
    const open = client.openView.bind(client);
    client.openView = (path, host) => {
      const v = open(path, host);
      const set = v.setVisible.bind(v);
      v.setVisible = (b: boolean) => {
        calls.push(b);
        set(b);
      };
      return v;
    };
    const r = render(
      <ViewdatProvider client={client} registry={registry}>
        <ViewdatView path="/a" />
      </ViewdatProvider>,
    );
    await r.findByText("a");
    expect(r.container.firstElementChild?.tagName).toBe("DIV");
    act(() => notify([{ isIntersecting: false }]));
    expect(calls.at(-1)).toBe(false);
    act(() => notify([{ isIntersecting: true }]));
    expect(calls.at(-1)).toBe(true);
    r.unmount();

    calls.length = 0;
    const forced = render(
      <ViewdatProvider client={client} registry={registry}>
        <ViewdatView path="/a" visible />
      </ViewdatProvider>,
    );
    await forced.findByText("a");
    act(() => notify([{ isIntersecting: false }]));
    expect(calls.every(Boolean)).toBe(true);
  });
});
