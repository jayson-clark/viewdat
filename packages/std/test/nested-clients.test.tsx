// @vitest-environment jsdom
// A vendor's view in another app's page: a second client, nested in its own provider (client guide, Views from another server).
import { act } from "@testing-library/react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { Document } from "@viewdat/protocol";
import { defineCatalog, exportCatalog } from "@viewdat/catalog";
import { ViewdatProvider, ViewdatView, createClient } from "@viewdat/react-dom";
import { std } from "@viewdat/std";
import { stdBreakpoints } from "@viewdat/std/client";
import { createStdRegistry } from "@viewdat/std/web";

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
});

const registry = createStdRegistry();
// The shop's catalog includes std, which is also the vendor's catalog: the vendor's client announces that part.
const shop = exportCatalog(defineCatalog({ name: "shop", version: 3, components: {}, include: [{ catalog: std, adopted: { [std.version]: 2 } }] }));

const page = (path: string, label: string, event: string): Document => ({
  viewdat: "1.0",
  path,
  root: { type: "Stack", id: "root", children: [{ type: "Button", id: "b", props: { label }, on: { press: { do: "server", event } } }] },
});

function server(base: string, doc: Document) {
  const calls: { method: string; url: string; catalog: string | null; body?: unknown }[] = [];
  const fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    calls.push({
      method: init?.method ?? "GET",
      url: String(url),
      catalog: headers.get("viewdat-catalog"),
      ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}),
    });
    const body = init?.method === "POST" ? { ops: [] } : doc;
    return new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });
  });
  return { base, fetch, calls };
}

it("renders a vendor's view with its own client inside the app's page: each view talks to its own server", async () => {
  const home = server("https://shop.test", page("/home", "Shop", "cart.open"));
  const widget = server("https://vendor.test", page("/widget", "Vendor", "loyalty.join"));
  const shopClient = createClient({ baseUrl: home.base, catalog: shop, breakpoints: stdBreakpoints, fetch: home.fetch as unknown as typeof fetch });
  const vendorClient = createClient({
    baseUrl: widget.base,
    catalog: shop,
    part: "std",
    breakpoints: stdBreakpoints,
    fetch: widget.fetch as unknown as typeof fetch,
  });

  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => {
    root!.render(
      <ViewdatProvider client={shopClient} registry={registry}>
        <ViewdatView path="/home" />
        <ViewdatProvider client={vendorClient} registry={registry}>
          <ViewdatView path="/widget" />
        </ViewdatProvider>
      </ViewdatProvider>,
    );
  });
  await vi.waitFor(() => expect(el.textContent).toContain("Vendor"));
  expect(el.textContent).toContain("Shop");
  expect(home.calls[0]).toMatchObject({ url: "https://shop.test/home", catalog: "shop@3" });
  expect(widget.calls[0]).toMatchObject({ url: "https://vendor.test/widget", catalog: `std@${std.version}` });

  const [shopButton, vendorButton] = [...el.querySelectorAll("button")];
  await act(async () => vendorButton!.click());
  await act(async () => shopButton!.click());
  await vi.waitFor(() => expect(widget.calls.some((c) => c.method === "POST")).toBe(true));
  await vi.waitFor(() => expect(home.calls.some((c) => c.method === "POST")).toBe(true));
  expect(widget.calls.filter((c) => c.method === "POST").map((c) => c.body)).toEqual([expect.objectContaining({ event: "loyalty.join" })]);
  expect(home.calls.filter((c) => c.method === "POST").map((c) => c.body)).toEqual([expect.objectContaining({ event: "cart.open" })]);
});
