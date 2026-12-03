// @vitest-environment jsdom
// biome-ignore-all lint/correctness/noComponentHookFactories: tests declare small components inside each test to close over its fixtures.
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useRef, useState } from "react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import type { Document } from "@viewdat/protocol";
import type { LoadResult } from "@viewdat/client";
import { ViewdatProvider, ViewdatView, a11yProps, createClient, useAppear } from "@viewdat/react-dom";
import { resetPresentationHistory, whenPresentationHistorySettled } from "../src/history.js";
import { isExternalUrl, runtimeOf } from "@viewdat/client/internal";
import { ViewdatRouteScreen, useReactRouterAdapter } from "@viewdat/react-dom/react-router";
import { actions, catalog, doc, fakeTransport, registry } from "../../react/test/fixtures.js";

afterEach(cleanup);

// jsdom has no <dialog>.showModal(): a minimal stand-in (open attribute, `close` event; the browser's inert/focus trap are not simulated).
const dialogProto = HTMLDialogElement.prototype as { showModal?: () => void; close?: () => void };
dialogProto.showModal = function (this: HTMLDialogElement) {
  this.setAttribute("open", "");
};
dialogProto.close = function (this: HTMLDialogElement) {
  if (this.hasAttribute("open")) {
    this.removeAttribute("open");
    this.dispatchEvent(new Event("close"));
  }
};

/** What the browser does on Escape for a modal dialog. */
const pressEscape = (dialog: Element) => fireEvent(dialog, new Event("cancel", { cancelable: true }));

const cart = (): Document =>
  doc(
    {
      type: "Stack",
      id: "root",
      children: [
        { type: "Text", id: "title", props: { text: "Cart" } },
        { type: "Button", id: "push", props: { label: "Push" }, on: { press: { do: "navigate", to: "/details" } } },
        { type: "Button", id: "modal", props: { label: "Modal" }, on: { press: { do: "navigate", to: "/details", presentation: "modal" } } },
        { type: "Button", id: "sheet", props: { label: "Sheet" }, on: { press: { do: "navigate", to: "/details", presentation: "sheet" } } },
        { type: "Button", id: "ext", props: { label: "Ext" }, on: { press: { do: "openUrl", url: "https://example.com/terms" } } },
      ],
    },
    undefined,
    "/cart",
  );

const details = (): Document =>
  doc(
    {
      type: "Stack",
      id: "d-root",
      children: [
        { type: "Text", id: "d-title", props: { text: "Details" } },
        { type: "Button", id: "back", props: { label: "Back" }, on: { press: { do: "back" } } },
        { type: "Button", id: "replace", props: { label: "Replace" }, on: { press: { do: "navigate", to: "/other", replace: true } } },
        { type: "Button", id: "nested", props: { label: "Nested" }, on: { press: { do: "navigate", to: "/other", presentation: "modal" } } },
        { type: "Button", id: "go", props: { label: "Go" }, on: { press: { do: "navigate", to: "/other" } } },
      ],
    },
    undefined,
    "/details",
  );

const other = (): Document => doc({ type: "Text", id: "o-title", props: { text: "Other" } }, undefined, "/other");

function Where() {
  return <output data-testid="where">{useLocation().pathname}</output>;
}

type Docs = Parameters<typeof fakeTransport>[0];
function setup(
  opts: { initial?: string; backFallback?: string | false; viewDefaults?: Parameters<typeof ViewdatProvider>[0]["viewDefaults"]; docs?: Docs } = {},
) {
  const { transport } = fakeTransport({ "/cart": cart(), "/details": details(), "/other": other(), ...opts.docs });
  const client = createClient({ baseUrl: "https://x", catalog, transport });
  const open = vi.fn();
  function App() {
    // Memory routers have no history index: the first entry has the key "default".
    const location = useLocation();
    const at = useRef(location);
    at.current = location;
    const navigation = useReactRouterAdapter({
      openUrl: open,
      canGoBack: () => at.current.key !== "default",
      ...(opts.backFallback !== undefined ? { backFallback: opts.backFallback } : {}),
    });
    return (
      <ViewdatProvider client={client} registry={registry} actions={actions} navigation={navigation} viewDefaults={opts.viewDefaults}>
        <Routes>
          <Route path="*" element={<ViewdatRouteScreen loading={<p>loading</p>} />} />
        </Routes>
        <Where />
      </ViewdatProvider>
    );
  }
  render(
    <MemoryRouter initialEntries={[opts.initial ?? "/cart"]}>
      <App />
    </MemoryRouter>,
  );
  return { client, open };
}

const press = (id: string) => act(async () => fireEvent.click(screen.getByTestId(id)));

describe("React Router adapter", () => {
  it("pushes, replaces, and goes back", async () => {
    setup();
    await screen.findByTestId("title");
    await press("push");
    await screen.findByTestId("d-title");
    expect(screen.getByTestId("where").textContent).toBe("/details");
    await press("back");
    await screen.findByTestId("title");
    expect(screen.getByTestId("where").textContent).toBe("/cart");

    await press("push");
    await screen.findByTestId("d-title");
    await press("replace");
    await screen.findByTestId("o-title");
    expect(screen.getByTestId("where").textContent).toBe("/other");
  });

  it("presents modals and sheets in a dialog layer over the current route; back dismisses", async () => {
    setup();
    await screen.findByTestId("title");
    await press("modal");
    const dialog = await screen.findByRole("dialog");
    expect(dialog.getAttribute("data-viewdat-presentation")).toBe("modal");
    await waitFor(() => expect(dialog.textContent).toContain("Details"));
    // The underlying route is untouched.
    expect(screen.getByTestId("where").textContent).toBe("/cart");
    expect(screen.getByTestId("title")).toBeTruthy();

    await press("back");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByTestId("where").textContent).toBe("/cart");

    await press("sheet");
    const sheet = await screen.findByRole("dialog");
    expect(sheet.getAttribute("data-viewdat-presentation")).toBe("sheet");
    await screen.findByTestId("d-title");
    pressEscape(sheet);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("stays open when a file picker inside it is cancelled", async () => {
    setup();
    await screen.findByTestId("title");
    await press("modal");
    fireEvent(await screen.findByTestId("d-title"), new Event("cancel", { bubbles: true }));
    expect(screen.queryByRole("dialog")).not.toBeNull();
  });

  it("a replace inside a presented view replaces the presented view", async () => {
    setup();
    await screen.findByTestId("title");
    await press("modal");
    await screen.findByTestId("d-title");
    await press("replace");
    await screen.findByTestId("o-title");
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect(screen.getByTestId("where").textContent).toBe("/cart");
  });

  it("back with no in-app history goes to the fallback route instead of leaving the app", async () => {
    setup({ initial: "/details", backFallback: "/cart" });
    await screen.findByTestId("d-title");
    await press("back");
    await screen.findByTestId("title");
    expect(screen.getByTestId("where").textContent).toBe("/cart");
    // With history, back goes back.
    await press("push");
    await screen.findByTestId("d-title");
    await press("back");
    await screen.findByTestId("title");
    expect(screen.getByTestId("where").textContent).toBe("/cart");
  });

  it("presented views get the provider's loading and error UI", async () => {
    let release!: () => void;
    let fail = true;
    const slowDetails = () =>
      new Promise<LoadResult>((r) => {
        release = () =>
          r(fail ? { kind: "error", status: 500, error: { code: "internal", message: "boom" } } : { kind: "document", document: details(), url: "/details" });
      });
    setup({
      docs: { "/details": slowDetails },
      viewDefaults: {
        loading: <p data-testid="loading">loading</p>,
        error: (_err, retry) => (
          <button type="button" data-testid="retry" onClick={retry}>
            retry
          </button>
        ),
      },
    });
    await screen.findByTestId("title");
    await press("modal");
    const dialog = screen.getByRole("dialog");
    expect(dialog.contains(screen.getByTestId("loading"))).toBe(true);
    await act(async () => release());
    const retry = await screen.findByTestId("retry");
    expect(dialog.contains(retry)).toBe(true);
    fail = false;
    await press("retry");
    await act(async () => release());
    await screen.findByTestId("d-title");
  });

  it("opens external URLs outside the router", async () => {
    const { open } = setup();
    await screen.findByTestId("title");
    await press("ext");
    expect(open).toHaveBeenCalledWith("https://example.com/terms");
    expect(isExternalUrl("mailto:a@b.c")).toBe(true);
    expect(isExternalUrl("/cart")).toBe(false);
  });
});

describe("browser history for presented views", () => {
  const marked = () => (history.state as { __viewdatPresented?: number } | null)?.__viewdatPresented !== undefined;
  // Deterministic: wait for the history module's queue (and the popstate each history.go waits for), not a fixed sleep.
  const settle = () => act(() => whenPresentationHistorySettled());
  const popstate = () => new Promise<void>((r) => window.addEventListener("popstate", () => r(), { once: true }));
  const traverse = async (go: () => void) => {
    const popped = popstate();
    await act(async () => {
      go();
      await popped;
    });
    await settle();
  };
  const back = () => traverse(() => history.back());
  async function open(id = "modal") {
    await screen.findByTestId("title");
    await press(id);
    await screen.findByTestId("d-title");
    await settle();
  }
  beforeEach(async () => {
    cleanup();
    await settle(); // let the unmounted test's history pops finish
    resetPresentationHistory();
    history.pushState(null, ""); // drops forward entries and any marker from a previous test
  });

  it("presenting pushes an entry with the same URL; browser back dismisses", async () => {
    setup();
    const before = history.length;
    const url = location.href;
    await open();
    expect(history.length).toBe(before + 1);
    expect(location.href).toBe(url);
    expect(marked()).toBe(true);
    await back();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(marked()).toBe(false);
    expect(screen.getByTestId("where").textContent).toBe("/cart");
  });

  it("dismissing in code pops the entry (back action and Escape)", async () => {
    setup();
    const before = history.length;
    await open();
    await press("back");
    await settle();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(marked()).toBe(false);
    // The entry was popped, so history.back() now leaves the page's entry, not a stale modal one.
    await open("sheet");
    pressEscape(screen.getByRole("dialog"));
    await settle();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(marked()).toBe(false);
    await open();
    expect(history.length).toBeLessThanOrEqual(before + 1);
  });

  it("nested modals: each back dismisses one", async () => {
    setup();
    await open();
    await press("nested");
    await screen.findByTestId("o-title");
    await settle();
    expect(screen.getAllByRole("dialog")).toHaveLength(2);
    await back();
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect(marked()).toBe(true);
    await back();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(marked()).toBe(false);
  });

  it("a plain navigate while presented dismisses everything and pops their entries", async () => {
    setup();
    await open();
    await press("nested");
    await screen.findByTestId("o-title");
    await settle();
    await press("go");
    await settle();
    await screen.findByTestId("o-title");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByTestId("where").textContent).toBe("/other");
    expect(marked()).toBe(false);
    // Both marked entries were popped (the memory router adds none of its own).
    expect(history.state).toBeNull();
  });

  it("a replace inside a presented view keeps a single entry", async () => {
    setup();
    const before = history.length;
    await open();
    await press("replace");
    await screen.findByTestId("o-title");
    await settle();
    expect(history.length).toBe(before + 1);
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    await back();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("forward onto a stale marked entry does not reopen the modal", async () => {
    setup();
    await open();
    await back();
    await traverse(() => history.forward());
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(marked()).toBe(true);
  });

  it("a marked entry left over from a reload is ignored", async () => {
    history.replaceState({ __viewdatPresented: 999 }, "");
    setup();
    await screen.findByTestId("title");
    await settle();
    expect(screen.queryByRole("dialog")).toBeNull();
    await open();
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    await back();
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

describe("web platform", () => {
  it("createClient defaults platform to web", () => {
    expect(runtimeOf(createClient({ baseUrl: "https://x", catalog })).options.platform).toBe("web");
  });

  it("a11yProps maps to aria attributes", () => {
    expect(a11yProps({ a11yLabel: "Close", a11yHint: "Closes the cart", a11yRole: "header", a11yHidden: true })).toEqual({
      "aria-label": "Close",
      "aria-description": "Closes the cart",
      role: "heading",
      "aria-hidden": true,
    });
    expect(a11yProps({ a11yRole: "header" }, { headingLevel: 1 })).toEqual({ role: "heading", "aria-level": 1 });
    // An unnamed region isn't a landmark: `summary` gets a role only with a label.
    expect(a11yProps({ a11yRole: "summary" })).toEqual({});
    expect(a11yProps({ a11yRole: "summary", a11yLabel: "Order" })).toEqual({ role: "region", "aria-label": "Order" });
    expect(a11yProps({ a11yRole: "text" })).toEqual({});
    render(
      <ViewdatProvider registry={registry}>
        <ViewdatView document={doc({ type: "Button", id: "b", props: { label: "X", a11yLabel: "Close dialog", a11yRole: "button" } })} />
      </ViewdatProvider>,
    );
    expect(screen.getByLabelText("Close dialog").getAttribute("role")).toBe("button");
  });

  it("useAppear follows a replaced element", () => {
    const observed: Element[] = [];
    const callbacks: IntersectionObserverCallback[] = [];
    class FakeIO {
      constructor(cb: IntersectionObserverCallback) {
        callbacks.push(cb);
      }
      observe(el: Element) {
        observed.push(el);
      }
      disconnect() {}
    }
    vi.stubGlobal("IntersectionObserver", FakeIO);
    const seen: string[] = [];
    let swap!: () => void;
    function Probe() {
      const ref = useRef<HTMLElement>(null);
      const [failed, setFailed] = useState(false);
      swap = () => setFailed(true);
      useAppear(
        ref,
        () => seen.push("appear"),
        () => seen.push("disappear"),
      );
      return failed ? <p ref={ref as never} data-testid="b" /> : <div ref={ref as never} data-testid="a" />;
    }
    render(
      <ViewdatProvider registry={registry}>
        <Probe />
      </ViewdatProvider>,
    );
    expect(observed).toEqual([screen.getByTestId("a")]);
    callbacks[0]!([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver);
    act(() => swap());
    expect(observed).toEqual([expect.anything(), screen.getByTestId("b")]);
    // The replacement continues the state: no disappear/appear blip, and it reports its own transitions.
    callbacks[1]!([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver);
    callbacks[1]!([{ isIntersecting: false } as IntersectionObserverEntry], {} as IntersectionObserver);
    expect(seen).toEqual(["appear", "disappear"]);
    vi.unstubAllGlobals();
  });

  it("useAppear observes with IntersectionObserver and reports transitions", () => {
    const instances: { cb: IntersectionObserverCallback; el?: Element; disconnected: boolean }[] = [];
    class FakeIO {
      rec: (typeof instances)[number];
      constructor(cb: IntersectionObserverCallback) {
        this.rec = { cb, disconnected: false };
        instances.push(this.rec);
      }
      observe(el: Element) {
        this.rec.el = el;
      }
      disconnect() {
        this.rec.disconnected = true;
      }
    }
    vi.stubGlobal("IntersectionObserver", FakeIO);
    const seen: string[] = [];
    function Probe() {
      const ref = useRef<HTMLDivElement>(null);
      useAppear(
        ref,
        () => seen.push("appear"),
        () => seen.push("disappear"),
      );
      return <div ref={ref} />;
    }
    const { unmount } = render(
      <ViewdatProvider registry={registry}>
        <Probe />
      </ViewdatProvider>,
    );
    const io = instances[0]!;
    const fire = (isIntersecting: boolean) => io.cb([{ isIntersecting } as IntersectionObserverEntry], {} as IntersectionObserver);
    fire(false);
    fire(true);
    fire(true);
    fire(false);
    fire(true);
    expect(seen).toEqual(["appear", "disappear", "appear"]);
    unmount();
    expect(io.disconnected).toBe(true);
    vi.unstubAllGlobals();
  });
});

describe("DialogPresenter", () => {
  it("is a native modal <dialog>: open on mount, named, page scroll locked, dismissed by Escape or a backdrop click", async () => {
    setup();
    await screen.findByTestId("title");
    await press("modal");
    const dialog = screen.getByRole("dialog") as HTMLDialogElement;
    await screen.findByTestId("d-title");
    expect(dialog.tagName).toBe("DIALOG");
    expect(dialog.hasAttribute("open")).toBe(true);
    // No heading in the presented view: the fallback label.
    expect(dialog.getAttribute("aria-label")).toBe("Dialog");
    expect(document.documentElement.style.overflow).toBe("hidden");

    // A click inside the panel doesn't dismiss; one on the backdrop (the dialog itself) does.
    fireEvent.mouseDown(screen.getByTestId("d-title"));
    expect(screen.getByRole("dialog")).toBe(dialog);
    fireEvent.mouseDown(dialog);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.documentElement.style.overflow).toBe("");

    await press("sheet");
    const sheet = screen.getByRole("dialog");
    await screen.findByTestId("d-title");
    pressEscape(sheet);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.documentElement.style.overflow).toBe("");
    expect(sheet.hasAttribute("open")).toBe(false);
  });

  it("is named by the presented view's heading once it has loaded, and nests", async () => {
    const headed = (): Document =>
      doc(
        {
          type: "Stack",
          id: "h-root",
          children: [
            { type: "Text", id: "h-title", props: { text: "Size guide" } },
            { type: "Button", id: "nested", props: { label: "Nested" }, on: { press: { do: "navigate", to: "/other", presentation: "modal" } } },
          ],
        },
        undefined,
        "/details",
      );
    setup({ docs: { "/details": headed() } });
    await screen.findByTestId("title");
    await press("modal");
    await screen.findByTestId("h-title");
    const dialog = screen.getByRole("dialog");
    // The fixtures' Text renders a <p>; give it a heading role like a header Text would have.
    act(() => screen.getByTestId("h-title").setAttribute("role", "heading"));
    // The view loaded after the dialog opened: the name is resolved when focus first moves inside.
    act(() => screen.getByTestId("nested").focus());
    expect(dialog.getAttribute("aria-labelledby")).toBe(screen.getByTestId("h-title").id);
    expect(dialog.hasAttribute("aria-label")).toBe(false);
    await press("nested");
    await screen.findByTestId("o-title");
    const [lower, upper] = screen.getAllByRole("dialog");
    expect(lower!.hasAttribute("open") && upper!.hasAttribute("open")).toBe(true);
    pressEscape(upper!);
    expect(screen.getAllByRole("dialog")).toEqual([lower]);
    expect(document.documentElement.style.overflow).toBe("hidden");
  });
});
