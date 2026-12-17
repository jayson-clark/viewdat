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

it("development: a page rendered with another setup reports the setting that differs when it hydrates", async () => {
  const { renderDocumentToString, documentScript } = await import("@viewdat/react-dom/server");
  const { readDocumentScript } = await import("@viewdat/react-dom");
  const render = { registry, as: "region" as const, initialEnv: { breakpoint: "md" as const } };
  const html = renderDocumentToString(page(), render) + documentScript(page(), { etag: '"e1"', render });
  expect(html).toContain("data-rendered=");

  const hydrate = async (initialEnv?: { breakpoint: "md" | "sm" }) => {
    const { transport } = fakeTransport({});
    const diagnostics: { code: string; message: string }[] = [];
    const client = createClient({ baseUrl: "https://x", catalog, platform: "web", transport, onDiagnostic: (d) => diagnostics.push(d) });
    vi.spyOn(console, "error").mockImplementation(() => {});
    const el = document.createElement("div");
    el.innerHTML = html;
    document.body.append(el);
    const saved = readDocumentScript()!;
    await act(async () => {
      root = hydrateRoot(
        el,
        <ViewdatProvider client={client} registry={registry} {...(initialEnv && { initialEnv })}>
          <ViewdatView path="/a" initialDocument={saved.document} initialEtag={saved.etag!} />
        </ViewdatProvider>,
        { onRecoverableError: () => {} },
      );
    });
    act(() => root?.unmount());
    root = undefined;
    document.body.innerHTML = "";
    return diagnostics.filter((d) => d.code === "hydration_mismatch");
  };

  expect(await hydrate({ breakpoint: "md" })).toEqual([]);
  const [d] = await hydrate({ breakpoint: "sm" });
  expect(d?.message).toContain("`initialEnv` differs");
  expect(d?.message).toContain('{"breakpoint":"md"} on the server');
});
