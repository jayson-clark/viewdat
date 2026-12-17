// @vitest-environment jsdom
// std's Region: another view of the same server, loaded by path inside a page.
import { act } from "@testing-library/react";
import { createRoot, hydrateRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { Document, Node as RNode } from "@viewdat/protocol";
import { ViewdatProvider, ViewdatView, createClient } from "@viewdat/react-dom";
import { needsClient, renderDocumentToString } from "@viewdat/react-dom/server";
import { std } from "@viewdat/std";
import { stdBreakpoints } from "@viewdat/std/client";
import { createStdRegistry } from "@viewdat/std/web";

const registry = createStdRegistry();
let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
});

const doc = (path: string, root: RNode, extra: Partial<Document> = {}): Document => ({ viewdat: "1.0", path, root, ...extra });
const button = (id: string, label: string, event: string): RNode => ({ type: "Button", id, props: { label }, on: { press: { do: "server", event } } });

function server(views: Record<string, Document>) {
  const calls: { method: string; path: string; body?: { event: string } }[] = [];
  const fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(url)).pathname;
    if (init?.method === "POST") {
      calls.push({ method: "POST", path, body: JSON.parse(String(init.body)) });
      return Response.json({ ops: [] });
    }
    calls.push({ method: "GET", path });
    const v = views[path];
    return v ? Response.json(v, { headers: { ETag: `"${path}"` } }) : new Response(null, { status: 404 });
  });
  const client = createClient({ baseUrl: "https://x.test", catalog: std, breakpoints: stdBreakpoints, fetch: fetch as unknown as typeof globalThis.fetch });
  return { client, calls };
}

async function mount(client: ReturnType<typeof createClient>, path: string, onDiagnostic?: (d: { code: string; message: string }) => void) {
  const el = document.createElement("div");
  document.body.append(el);
  root = createRoot(el);
  await act(async () => {
    root!.render(
      <ViewdatProvider client={client} registry={registry} onDiagnostic={onDiagnostic}>
        <ViewdatView path={path} />
      </ViewdatProvider>,
    );
  });
  return el;
}

it("loads its path as a view of its own: its own request, and its events go to that view", async () => {
  const { client, calls } = server({
    "/home": doc("/home", {
      type: "Stack",
      id: "r",
      children: [button("a", "Page", "page.go"), { type: "Region", id: "live", props: { path: "/home/stock", minHeight: 40 } }],
    }),
    "/home/stock": doc("/home/stock", { type: "Stack", id: "r", children: [button("a", "Stock", "stock.reserve")] }, { channels: ["stock"] }),
  });
  const el = await mount(client, "/home");
  await vi.waitFor(() => expect(el.textContent).toContain("Stock"));
  expect(calls.filter((c) => c.method === "GET").map((c) => c.path)).toEqual(["/home", "/home/stock"]);
  // Both views have a node "a": each is its own tree.
  const [page, stock] = [...el.querySelectorAll("button")];
  await act(async () => stock!.click());
  await act(async () => page!.click());
  await vi.waitFor(() => expect(calls.filter((c) => c.method === "POST")).toHaveLength(2));
  expect(calls.filter((c) => c.method === "POST").map((c) => [c.path, c.body!.event])).toEqual([
    ["/home/stock", "stock.reserve"],
    ["/home", "page.go"],
  ]);
});

it("refuses a view inside itself, a path that isn't a view path, and nesting past the limit", async () => {
  const chain: Record<string, Document> = {};
  for (let i = 0; i < 7; i++)
    chain[`/n${i}`] = doc(`/n${i}`, {
      type: "Stack",
      id: "r",
      children: [
        { type: "Text", props: { text: `level ${i}` } },
        { type: "Region", props: { path: `/n${i + 1}` } },
      ],
    });
  const { client, calls } = server({
    "/loop": doc("/loop", {
      type: "Stack",
      id: "r",
      children: [
        { type: "Text", props: { text: "outer" } },
        { type: "Region", props: { path: "/loop" } },
      ],
    }),
    ...chain,
  });
  const seen: string[] = [];
  const el = await mount(client, "/loop", (d) => seen.push(`${d.code}: ${d.message}`));
  await vi.waitFor(() => expect(el.textContent).toBe("outer"));
  expect(calls.filter((c) => c.path === "/loop")).toHaveLength(1);
  expect(seen).toEqual(['nested_view_refused: nested view: "/loop" is inside itself (/loop → /loop)']);

  act(() => root?.unmount());
  seen.length = 0;
  const deep = await mount(client, "/n0", (d) => seen.push(d.code));
  await vi.waitFor(() => expect(deep.textContent).toContain("level 4"));
  await act(async () => {});
  expect(deep.textContent).not.toContain("level 5");
  expect(seen).toEqual(["nested_view_refused"]);
});

it("renders nothing on the server, so the page hydrates and loads it then", () => {
  const html = renderDocumentToString(
    doc("/home", {
      type: "Stack",
      id: "r",
      children: [
        { type: "Text", props: { text: "Page" } },
        { type: "Region", props: { path: "/home/stock" } },
      ],
    }),
    {
      registry,
      breakpoints: stdBreakpoints,
      as: "region",
    },
  );
  expect(html).toContain("Page");
  expect(html).not.toContain("stock");
  // So a page with a Region needs its script.
  const need = needsClient(doc("/home", { type: "Region", props: { path: "/home/stock" } }), registry);
  expect(need).toMatchObject({ needed: true });
});

it("hydrates without a mismatch, with a loading UI, then loads its view", async () => {
  const page = doc("/home", {
    type: "Stack",
    id: "r",
    children: [
      { type: "Text", props: { text: "Page" } },
      { type: "Region", props: { path: "/home/stock" } },
    ],
  });
  // As a server renders it: without a window, and as a region (the page around it is the app's).
  vi.stubGlobal("window", undefined);
  const html = renderDocumentToString(page, { registry, breakpoints: stdBreakpoints, as: "region" });
  vi.unstubAllGlobals();
  const { client } = server({ "/home": page, "/home/stock": doc("/home/stock", { type: "Text", props: { text: "In stock" } }) });
  const el = document.createElement("div");
  el.innerHTML = html;
  document.body.append(el);
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  const recoverable = vi.fn();
  await act(async () => {
    root = hydrateRoot(
      el,
      <ViewdatProvider client={client} registry={registry} viewDefaults={{ loading: <p aria-busy="true" /> }}>
        <ViewdatView path="/home" initialDocument={page} />
      </ViewdatProvider>,
      { onRecoverableError: recoverable },
    );
  });
  await vi.waitFor(() => expect(el.textContent).toContain("In stock"));
  expect(recoverable).not.toHaveBeenCalled();
  expect(errors.mock.calls.filter((c) => !String(c[0]).includes("multiple renderers"))).toEqual([]);
  errors.mockRestore();
});
