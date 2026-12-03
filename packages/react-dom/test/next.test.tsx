// @vitest-environment jsdom
// biome-ignore-all lint/correctness/noComponentHookFactories: tests declare small components inside each test to close over its fixtures.
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Document } from "@viewdat/protocol";
import { ViewdatProvider, createClient } from "@viewdat/react-dom";
import { ViewdatRouteScreen, nextAdapter, useNextAdapter } from "@viewdat/react-dom/next";
import { resetPresentationHistory, whenPresentationHistorySettled } from "../src/history.js";
import { catalog, doc, fakeTransport, registry } from "../../react/test/fixtures.js";

const nav = vi.hoisted(() => ({
  push: vi.fn(),
  replace: vi.fn(),
  back: vi.fn(),
  pathname: "/cart",
  search: "",
}));
vi.mock("next/navigation.js", () => ({
  useRouter: () => ({ push: nav.push, replace: nav.replace, back: nav.back, forward: vi.fn(), refresh: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => nav.pathname,
  useSearchParams: () => new URLSearchParams(nav.search),
}));

afterEach(cleanup);
beforeEach(() => {
  nav.push.mockClear();
  nav.replace.mockClear();
  nav.back.mockClear();
  nav.pathname = "/cart";
  nav.search = "";
  resetPresentationHistory();
});

// jsdom has no <dialog>.showModal().
const dialogProto = HTMLDialogElement.prototype as { showModal?: () => void; close?: () => void };
dialogProto.showModal = function (this: HTMLDialogElement) {
  this.setAttribute("open", "");
};
dialogProto.close = function (this: HTMLDialogElement) {
  this.removeAttribute("open");
};

const cart = (): Document =>
  doc(
    {
      type: "Stack",
      id: "root",
      children: [
        { type: "Button", id: "push", props: { label: "Push" }, on: { press: { do: "navigate", to: "/details" } } },
        { type: "Button", id: "replace", props: { label: "Replace" }, on: { press: { do: "navigate", to: "/other", replace: true } } },
        { type: "Button", id: "modal", props: { label: "Modal" }, on: { press: { do: "navigate", to: "/details", presentation: "modal" } } },
        { type: "Button", id: "ext", props: { label: "Ext" }, on: { press: { do: "openUrl", url: "https://example.com/terms" } } },
        { type: "Button", id: "bad", props: { label: "Bad" }, on: { press: { do: "openUrl", url: "javascript:alert(1)" } } },
        { type: "Button", id: "back", props: { label: "Back" }, on: { press: { do: "back" } } },
      ],
    },
    undefined,
    "/cart",
  );
const details = (): Document => doc({ type: "Text", id: "d", props: { text: "Details" } }, undefined, "/details");

function app(opts: { openUrl?: (u: string) => void; canGoBack?: () => boolean } = {}) {
  const { transport } = fakeTransport({ "/cart": cart(), "/cart?x=1": cart(), "/details": details() });
  const client = createClient({ baseUrl: "https://x", catalog, platform: "web", transport, onDiagnostic: () => {} });
  function Root() {
    const navigation = useNextAdapter(opts);
    return (
      <ViewdatProvider client={client} registry={registry} navigation={navigation}>
        <ViewdatRouteScreen />
      </ViewdatProvider>
    );
  }
  return render(<Root />);
}
const press = async (label: string) => fireEvent.click(await screen.findByText(label));

describe("Next.js adapter", () => {
  it("renders the view for the current pathname and search", async () => {
    nav.search = "x=1";
    app();
    expect(await screen.findByText("Push")).toBeTruthy();
  });

  it("navigates with router.push and router.replace", async () => {
    app();
    await press("Push");
    expect(nav.push).toHaveBeenCalledWith("/details");
    await press("Replace");
    expect(nav.replace).toHaveBeenCalledWith("/other");
  });

  it("goes back with router.back, or to the fallback with no in-app history", async () => {
    app({ canGoBack: () => true });
    await press("Back");
    expect(nav.back).toHaveBeenCalledTimes(1);
    cleanup();
    app({ canGoBack: () => false });
    await press("Back");
    expect(nav.replace).toHaveBeenCalledWith("/");
    expect(nav.back).toHaveBeenCalledTimes(1);
  });

  it("opens external URLs through the client allowlist, not the router", async () => {
    const openUrl = vi.fn();
    app({ openUrl });
    await press("Ext");
    expect(openUrl).toHaveBeenCalledWith("https://example.com/terms");
    await press("Bad");
    expect(openUrl).toHaveBeenCalledTimes(1); // javascript: is blocked before the adapter
    expect(nav.push).not.toHaveBeenCalled();
  });

  it("presents modal in the dialog layer, with the router untouched", async () => {
    app();
    await press("Modal");
    const dialog = await waitFor(() => {
      const d = document.querySelector("dialog[data-viewdat-presentation=modal]");
      expect(d).toBeTruthy();
      return d!;
    });
    expect(await screen.findByText("Details")).toBeTruthy();
    expect(dialog.hasAttribute("open")).toBe(true);
    expect(nav.push).not.toHaveBeenCalled();
    await act(async () => whenPresentationHistorySettled());
  });

  it("nextAdapter works with any router-shaped object", () => {
    const router = { push: vi.fn(), replace: vi.fn(), back: vi.fn() };
    const adapter = nextAdapter(router, { href: (to) => `/app${to}` });
    adapter.navigate({ to: "/x" });
    expect(router.push).toHaveBeenCalledWith("/app/x");
    expect(adapter.Presenter).toBeDefined();
  });
});
