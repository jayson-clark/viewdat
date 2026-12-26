// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StrictMode, type ReactNode } from "react";
import type { Document } from "@viewdat/protocol";
import { createClient, type NavigateRequest } from "@viewdat/client";
import { ViewdatView, useViewStatus, type NavigationAdapter, type PresenterProps } from "@viewdat/react";
import { CoreProvider as ViewdatProvider } from "@viewdat/react/internal";
import { PresentationStack } from "@viewdat/react/internal";
import { actions, catalog, doc, fakeTransport, registry, renders, rendersOf, toasts } from "./fixtures.js";

afterEach(cleanup);

describe("ViewdatProvider without a client", () => {
  it("makes ViewdatView throw an error that names the fix", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(() =>
      render(
        <ViewdatProvider registry={registry}>
          <ViewdatView path="/cart" />
        </ViewdatProvider>,
      ),
    ).toThrow("ViewdatView needs `client` on ViewdatProvider");
    error.mockRestore();
  });
});
beforeEach(() => {
  renders.clear();
  toasts.length = 0;
});

const cart = (): Document =>
  doc(
    {
      type: "Stack",
      id: "root",
      children: [
        { type: "TextField", id: "promo", props: { value: { $state: "promo" }, label: "Promo" } },
        { type: "Text", id: "total", props: { text: "$10" } },
        {
          type: "Button",
          id: "apply",
          props: { label: "Apply", busy: { $state: "applying" } },
          on: { press: { do: "server", event: "cart.applyPromo", send: ["promo"], pending: "applying" } },
        },
        { type: "Button", id: "open", props: { label: "Details" }, on: { press: { do: "navigate", to: "/details", presentation: "modal" } } },
      ],
    },
    { promo: "" },
    "/cart",
  );

const details = (): Document =>
  doc(
    { type: "Stack", id: "d-root", children: [{ type: "Button", id: "close", props: { label: "Close" }, on: { press: { do: "back" } } }] },
    undefined,
    "/details",
  );

function fakeNav(extra: Partial<NavigationAdapter> = {}) {
  const calls: (NavigateRequest | "back" | { openUrl: string })[] = [];
  const nav: NavigationAdapter = {
    navigate: (r) => void calls.push(r),
    back: () => void calls.push("back"),
    openUrl: (url) => void calls.push({ openUrl: url }),
    ...extra,
  };
  return { nav, calls };
}

function Dialog({ presentation, onDismiss, children }: PresenterProps) {
  return (
    <div role="dialog" data-presentation={presentation}>
      <button type="button" onClick={onDismiss}>
        dismiss
      </button>
      {children}
    </div>
  );
}

function Status() {
  const s = useViewStatus();
  return <output data-testid="status">{s.status}</output>;
}

describe("ViewdatView", () => {
  it("loads, renders, and round-trips a server event through the transport", async () => {
    const { transport, events } = fakeTransport({ "/cart": cart() }, () => [
      { op: "update", id: "total", props: { text: "$8" } },
      { op: "setState", values: { promo: "" } },
    ]);
    const client = createClient({ baseUrl: "https://x", catalog, platform: "web", transport });
    render(
      <ViewdatProvider client={client} registry={registry} actions={actions}>
        <ViewdatView path="/cart" loading={<p>loading</p>} />
      </ViewdatProvider>,
    );
    expect(screen.getByText("loading")).toBeTruthy();
    await screen.findByTestId("total");

    fireEvent.change(screen.getByLabelText("Promo"), { target: { value: "SAVE2" } });
    const before = new Map(renders);
    await act(async () => fireEvent.click(screen.getByTestId("apply")));
    await waitFor(() => expect(screen.getByTestId("total").textContent).toBe("$8"));

    // Binding writes land before the dispatch reads `send` state (§5.1).
    expect(events).toEqual([{ path: "/cart", body: { event: "cart.applyPromo", state: { promo: "SAVE2" } } }]);
    expect((screen.getByLabelText("Promo") as HTMLInputElement).value).toBe("");
    // The pending key toggled the button's `busy` (true then false); the field, total, and button re-rendered.
    expect(rendersOf("apply")).toBeGreaterThan(before.get("apply")!);
    expect(rendersOf("open")).toBe(before.get("open"));
  });

  it("works under StrictMode (views and embedded views)", async () => {
    const { transport, events } = fakeTransport({ "/cart": cart() }, () => [{ op: "update", id: "total", props: { text: "$1" } }]);
    const client = createClient({ baseUrl: "https://x", catalog, platform: "web", transport });
    const onEvent = vi.fn(() => [{ op: "update" as const, id: "v", props: { label: "clicked" } }]);
    render(
      <StrictMode>
        <ViewdatProvider client={client} registry={registry} actions={actions}>
          <ViewdatView path="/cart" />
          <ViewdatView document={doc({ type: "Button", id: "v", props: { label: "view" }, on: { press: { do: "server", event: "e" } } })} onEvent={onEvent} />
        </ViewdatProvider>
      </StrictMode>,
    );
    await screen.findByTestId("total");
    await act(async () => fireEvent.click(screen.getByTestId("apply")));
    await waitFor(() => expect(screen.getByTestId("total").textContent).toBe("$1"));
    expect(events).toHaveLength(1);
    await act(async () => fireEvent.click(screen.getByTestId("v")));
    expect(screen.getByTestId("v").textContent).toBe("clicked");
  });

  it("shows the error view and retries", async () => {
    let fail = true;
    const { transport } = fakeTransport({
      "/cart": () => (fail ? { kind: "error", status: 500, error: { code: "boom", message: "boom" } } : { kind: "document", document: cart(), url: "/cart" }),
    });
    const client = createClient({ baseUrl: "https://x", catalog, platform: "web", transport, onDiagnostic: () => {} });
    render(
      <ViewdatProvider client={client} registry={registry}>
        <ViewdatView
          path="/cart"
          error={(err, retry) => (
            <button type="button" onClick={retry}>
              retry {err.kind}
            </button>
          )}
        />
      </ViewdatProvider>,
    );
    const retry = await screen.findByText("retry http");
    fail = false;
    await act(async () => fireEvent.click(retry));
    await screen.findByTestId("total");
  });

  it("reports status to components through useViewStatus", async () => {
    const reg = { ...registry, get: (t: string) => (t === "Text" ? statusText : registry.get(t)) };
    const statusText = { ...registry.get("Text")!, impl: Status };
    const { transport } = fakeTransport({ "/cart": cart() });
    const client = createClient({ baseUrl: "https://x", catalog, platform: "web", transport });
    render(
      <ViewdatProvider client={client} registry={reg}>
        <ViewdatView path="/cart" />
      </ViewdatProvider>,
    );
    expect((await screen.findByTestId("status")).textContent).toBe("ready");
  });

  it("disposes the view and opens a new one when the path changes", async () => {
    const { transport } = fakeTransport({ "/cart": cart(), "/details": details() });
    const client = createClient({ baseUrl: "https://x", catalog, platform: "web", transport });
    const ui = (path: string) => (
      <ViewdatProvider client={client} registry={registry}>
        <ViewdatView path={path} />
      </ViewdatProvider>
    );
    const { rerender } = render(ui("/cart"));
    await screen.findByTestId("total");
    rerender(ui("/details"));
    await screen.findByTestId("close");
    expect(screen.queryByTestId("total")).toBeNull();
  });

  it("drives view visibility from the adapter (refreshOnFocus reloads on re-focus)", async () => {
    const load = vi.fn(() => ({ kind: "document" as const, document: { ...cart(), options: { refreshOnFocus: true } }, url: "/cart" }));
    const { transport } = fakeTransport({ "/cart": load });
    const client = createClient({ baseUrl: "https://x", catalog, platform: "web", transport });
    let focused = true;
    const { nav } = fakeNav({ useScreenVisible: () => focused });
    const ui = () => (
      <ViewdatProvider client={client} registry={registry} navigation={nav}>
        <ViewdatView path="/cart" />
      </ViewdatProvider>
    );
    const { rerender } = render(ui());
    await screen.findByTestId("total");
    expect(load).toHaveBeenCalledTimes(1);
    focused = false;
    rerender(ui());
    focused = true;
    rerender(ui());
    await waitFor(() => expect(load).toHaveBeenCalledTimes(2));
  });
});

describe("navigation", () => {
  async function setup(extra: Partial<NavigationAdapter> = {}) {
    const { transport } = fakeTransport({ "/cart": cart(), "/details": details() });
    const client = createClient({ baseUrl: "https://x", catalog, platform: "web", transport });
    const { nav, calls } = fakeNav(extra);
    const ui = (children: ReactNode) => (
      <ViewdatProvider client={client} registry={registry} navigation={nav}>
        {children}
      </ViewdatProvider>
    );
    render(ui(<ViewdatView path="/cart" />));
    await screen.findByTestId("total");
    return { calls };
  }

  it("presents modal views in the provider's layer and dismisses them with back", async () => {
    const { calls } = await setup({ Presenter: Dialog });
    await act(async () => fireEvent.click(screen.getByTestId("open")));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.getAttribute("data-presentation")).toBe("modal");
    await screen.findByTestId("close");
    await act(async () => fireEvent.click(screen.getByTestId("close")));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(calls).toEqual([]); // neither navigate nor back reached the router
  });

  it("lets the adapter map presentations it supports", async () => {
    const { calls } = await setup({ Presenter: Dialog, presents: ["modal"] });
    await act(async () => fireEvent.click(screen.getByTestId("open")));
    expect(calls).toEqual([{ to: "/details", presentation: "modal" }]);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("falls back to push without a Presenter", async () => {
    const { calls } = await setup();
    await act(async () => fireEvent.click(screen.getByTestId("open")));
    expect(calls).toEqual([{ to: "/details" }]);
  });
});

describe("presentation stack", () => {
  it("a replace keeps the entry's key, so its presenter stays mounted", () => {
    const stack = new PresentationStack();
    stack.push("/a", "modal");
    const [before] = stack.getSnapshot();
    stack.replaceTop("/b");
    const [after] = stack.getSnapshot();
    expect(after).toEqual({ key: before!.key, path: "/b", presentation: "modal" });
    stack.replaceTop("/c", "sheet");
    expect(stack.getSnapshot()[0]).toEqual({ key: before!.key, path: "/c", presentation: "sheet" });
  });
});

describe("provider props fixed for its lifetime", () => {
  it("warns in development when the animator changes", () => {
    const diags: string[] = [];
    const animator = () => ({ gate: (_s: unknown, cb: () => void) => cb, begin: () => {}, end: () => {} }) as never;
    const ui = (a: never) => (
      <ViewdatProvider registry={registry} animator={a} onDiagnostic={(d) => diags.push(d.code)}>
        {null}
      </ViewdatProvider>
    );
    const { rerender } = render(ui(animator()));
    expect(diags).toEqual([]);
    rerender(ui(animator()));
    expect(diags).toEqual(["provider_prop_changed"]);
  });
});

describe("refreshes keep the tree mounted (protocol §6.10)", () => {
  it("keeps them when a new slot is named like something objects inherit", async () => {
    let n = 0;
    const item: NonNullable<Document["root"]> = { type: "Text", id: "item", props: { text: "in a slot" } };
    const version = (v: number): Document => {
      const box = { type: "Stack", id: "box", slots: { [v === 1 ? "other" : "constructor"]: [item] } };
      return doc({ type: "Stack", id: "root", children: [box, { type: "Text", id: "t", props: { text: `v${v}` } }] }, undefined, "/page");
    };
    const { transport } = fakeTransport({ "/page": () => ({ kind: "document", document: version(++n), url: "/page" }) });
    const client = createClient({ baseUrl: "https://x", catalog, platform: "web", transport });
    render(
      <ViewdatProvider client={client} registry={registry}>
        <ViewdatView path="/page" />
      </ViewdatProvider>,
    );
    const text = await screen.findByText("v1");
    act(() => client.refreshAll());
    // The same element: React renders again after an error, which would hide one but remount the tree.
    expect(await screen.findByText("v2")).toBe(text);
  });

  it("keeps the elements of nodes the new document still has, by id or by position, and remounts what changed type", async () => {
    let n = 0;
    const version = (v: number): Document =>
      doc(
        {
          type: "Stack",
          id: "root",
          children: [
            { type: "Text", id: "title", props: { text: `v${v}` } },
            { type: "Text", props: { text: `anonymous v${v}` } },
            v === 1 ? { type: "Text", id: "swap", props: { text: "text" } } : { type: "Button", id: "swap", props: { label: "button" } },
            { type: "Button", id: "reload", props: { label: "reload" }, on: { press: { do: "refresh" } } },
          ],
        },
        undefined,
        "/page",
      );
    const { transport } = fakeTransport({ "/page": () => ({ kind: "document", document: version(++n), url: "/page" }) });
    const client = createClient({ baseUrl: "https://x", catalog, platform: "web", transport });
    render(
      <ViewdatProvider client={client} registry={registry}>
        <ViewdatView path="/page" />
      </ViewdatProvider>,
    );
    const title = await screen.findByTestId("title");
    const anonymous = screen.getByText("anonymous v1");
    const swap = screen.getByTestId("swap");
    fireEvent.click(screen.getByTestId("reload"));
    await screen.findByText("v2");
    expect(screen.getByTestId("title")).toBe(title);
    expect(screen.getByText("anonymous v2")).toBe(anonymous);
    expect(screen.getByTestId("swap")).not.toBe(swap);
    expect(screen.getByTestId("swap").tagName).toBe("BUTTON");
  });
});
