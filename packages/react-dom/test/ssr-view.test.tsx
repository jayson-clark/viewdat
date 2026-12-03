// @vitest-environment jsdom
import { renderToString } from "react-dom/server";
import { act } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { hydrateRoot, type Root } from "react-dom/client";
import { ViewdatProvider, ViewdatView, createClient } from "@viewdat/react-dom";
import { catalog, doc, fakeTransport, registry } from "../../react/test/fixtures.js";

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

const page = () => doc({ type: "Text", id: "t", props: { text: "server" } }, undefined, "/a");

it("server-rendering a view opens none on the shared client, and hydration makes no request", async () => {
  const { transport } = fakeTransport({});
  const load = vi.spyOn(transport, "loadDocument");
  const client = createClient({ baseUrl: "https://x", catalog, platform: "web", transport });
  const tree = () => (
    <ViewdatProvider client={client} registry={registry}>
      <ViewdatView path="/a" initialDocument={page()} />
    </ViewdatProvider>
  );
  client.observe(() => {});
  await vi.waitFor(() => expect((client as unknown as { obs: unknown }).obs).not.toBeNull());
  let html = "";
  for (let i = 0; i < 5; i++) html = renderToString(tree());
  expect(html).toContain("server");
  expect(client.inspect().views).toHaveLength(0);

  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  const el = document.createElement("div");
  el.innerHTML = html;
  document.body.append(el);
  const recoverable = vi.fn();
  await act(async () => {
    root = hydrateRoot(el, tree(), { onRecoverableError: recoverable });
  });
  expect(recoverable).not.toHaveBeenCalled();
  expect(errors.mock.calls.filter((c) => !String(c[0]).includes("multiple renderers"))).toEqual([]);
  expect(load).not.toHaveBeenCalled();
  expect(client.inspect().views).toHaveLength(1);
});
