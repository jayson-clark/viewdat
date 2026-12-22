// @vitest-environment jsdom
import { existsSync, readFileSync } from "node:fs";
import { act } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StrictMode, useId } from "react";
import { hydrateRoot, type Root } from "react-dom/client";
import type { Document } from "@viewdat/protocol";
import { ViewdatProvider, ViewdatView, RouteFrame, createClient, createRegistry, readDocumentScript } from "@viewdat/react-dom";
import { documentScript, renderDocumentToStream, renderDocumentToString } from "@viewdat/react-dom/server";
import { catalog, doc, fakeTransport, registry } from "../../react/test/fixtures.js";

// React reports hydration mismatches through console.error (and the root's onRecoverableError).
// One warning is an artifact of rendering on the server and in the client in the same JS realm
// (the server renderer leaves its mark on React contexts): it is ignored, everything else counts.
const REALM_WARNING = "Detected multiple renderers concurrently rendering the same context provider";
const page = (): Document =>
  doc(
    {
      type: "Stack",
      id: "root",
      children: [
        { type: "Text", id: "title", props: { text: "Cart </script><!-- \u2028 & more" } },
        { type: "TextField", id: "promo", props: { value: { $state: "promo" }, label: "Promo" } },
        { type: "Button", id: "apply", props: { label: "Apply" }, on: { press: { do: "server", event: "apply" } } },
      ],
    },
    { promo: "SAVE" },
    "/cart",
  );

const WithId = () => <div id={useId()} />;

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

describe("renderDocumentToString", () => {
  it("renders the document to HTML with no client", () => {
    const html = renderDocumentToString(page(), { registry });
    expect(html).toContain("<p");
    expect(html).toContain("Apply");
    expect(html).toContain('value="SAVE"');
    expect(html).not.toContain("<script");
  });
});

describe("renderDocumentToStream", () => {
  it("returns the same markup as a web ReadableStream", async () => {
    const stream = await renderDocumentToStream(page(), { registry, waitForAll: true });
    expect(stream).toBeInstanceOf(ReadableStream);
    const text = await new Response(stream).text();
    expect(text).toBe(renderDocumentToString(page(), { registry }));
  });
});

const redirect = Object.assign(new Error("NEXT_REDIRECT"), { digest: "NEXT_REDIRECT;replace;/login;307;" });
const Redirects = (): never => {
  throw redirect;
};

describe("a component that throws on the server", () => {
  const text = (value: unknown, extra: object = {}) => ({ type: "Text", props: { text: value as string }, ...extra });
  const broken = (): Document =>
    doc({
      type: "Stack",
      id: "root",
      children: [text("one"), text({ a: 1 }, { fallback: text("instead") }), text({ a: 1 }), text("two")],
    } as NonNullable<Document["root"]>);

  it("shows its fallback, or nothing, in the string and in the stream", async () => {
    const onDiagnostic = vi.fn();
    const want = /one.*instead.*two/s;
    expect(renderDocumentToString(broken(), { registry, onDiagnostic })).toMatch(want);
    expect(onDiagnostic.mock.calls.map(([d]) => d.code)).toEqual(["render_error"]);
    const stream = await renderDocumentToStream(broken(), { registry, onDiagnostic, onError: () => {}, waitForAll: true });
    expect(await new Response(stream).text()).toMatch(want);
  });

  it("leaves an error for the framework to it (Next's redirect())", async () => {
    const onDiagnostic = vi.fn();
    // Every component throws it.
    const all = createRegistry(catalog, new Proxy({}, { get: () => Redirects }) as never);
    const options = { registry: all, onDiagnostic };
    expect(() => renderDocumentToString(page(), options)).toThrow(redirect);
    await expect(renderDocumentToStream(page(), { ...options, onError: () => {} })).rejects.toBe(redirect);
    // Also when another node throws first.
    const mixed = createRegistry(catalog, new Proxy({}, { get: (_, type) => (type === "Button" ? Redirects : registry.get(type as never)!.impl) }) as never);
    const both = doc({ type: "Stack", id: "root", children: [text({ a: 1 }), { type: "Button", props: { label: "x" } }] } as NonNullable<Document["root"]>);
    expect(() => renderDocumentToString(both, { registry: mixed, onDiagnostic })).toThrow(redirect);
    await expect(renderDocumentToStream(both, { registry: mixed, onDiagnostic, onError: () => {} })).rejects.toBe(redirect);
    expect(onDiagnostic).not.toHaveBeenCalled();
  });

  it("hydrates to the same page", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    document.body.innerHTML = `<div id="app">${renderDocumentToString(broken(), { registry, onDiagnostic: () => {} })}</div>`;
    const app = document.getElementById("app")!;
    await act(async () => {
      root = hydrateRoot(
        app,
        <ViewdatProvider registry={registry} onDiagnostic={() => {}}>
          <RouteFrame path="/">
            <ViewdatView document={broken()} />
          </RouteFrame>
        </ViewdatProvider>,
        { onRecoverableError: () => {} },
      );
    });
    expect(app.textContent).toBe("oneinsteadtwo");
  });
});

const Boom = (): never => {
  throw new Error("shell failed");
};
const Never = (): never => {
  throw new Promise(() => {});
};

describe("renderDocumentToStream failures", () => {
  it("rejects on a shell error and reports it through onError", async () => {
    const onError = vi.fn();
    await expect(
      renderDocumentToStream(page(), {
        registry,
        onError,
        wrap: (view) => (
          <>
            <Boom />
            {view}
          </>
        ),
      }),
    ).rejects.toThrow("shell failed");
    expect(onError).toHaveBeenCalled();
  });

  it("an aborted signal rejects before the shell is ready", async () => {
    const ctl = new AbortController();
    ctl.abort(new Error("stop"));
    const onError = vi.fn();
    await expect(
      renderDocumentToStream(page(), {
        registry,
        signal: ctl.signal,
        onError,
        wrap: (view) => (
          <>
            <Never />
            {view}
          </>
        ),
      }),
    ).rejects.toBeDefined();
  });
});

describe("document-script files", () => {
  it("contain no raw U+2028/U+2029 (source and build output), which Vite's transform rejects in regex literals", () => {
    for (const rel of ["../src/document-script.ts", "../dist/document-script.js"]) {
      const url = new URL(rel, import.meta.url);
      if (existsSync(url)) expect(readFileSync(url, "utf8")).not.toMatch(/[\u2028\u2029]/);
    }
  });
});

describe("documentScript / readDocumentScript", () => {
  it("escapes <, U+2028 and U+2029 and round-trips", () => {
    const d = page();
    const html = documentScript(d, { etag: '"abc"' });
    expect(html.startsWith('<script type="application/json" id="viewdat-doc">')).toBe(true);
    const body = html.slice(html.indexOf(">") + 1, html.lastIndexOf("</script>"));
    expect(body).not.toMatch(/[<\u2028\u2029]/);
    expect(body).toContain("\\u003c");
    document.body.innerHTML = html;
    expect(readDocumentScript()).toEqual({ path: d.path, document: d, etag: '"abc"' });
  });

  it("embeds one snapshot (protocol §10.1), with the registry's catalog and the theme", () => {
    const d = page();
    const theme = { tokens: { color: { accent: "#f00" } } };
    const html = documentScript(d, { etag: '"e"', theme, render: { registry } });
    expect(html.match(/<script/g)).toHaveLength(1);
    const body = JSON.parse(html.slice(html.indexOf(">") + 1, html.lastIndexOf("</script>")));
    expect(body).toEqual({ path: d.path, document: d, etag: '"e"', catalog: `${registry.info.name}@${registry.info.version}`, theme });
  });

  it("is null when missing or malformed", () => {
    expect(readDocumentScript()).toBeNull();
    document.body.innerHTML = '<script type="application/json" id="viewdat-doc">{nope</script>';
    expect(readDocumentScript()).toBeNull();
    document.body.innerHTML = '<script type="application/json" id="viewdat-doc">{"a":1}</script>';
    expect(readDocumentScript()).toBeNull();
    document.body.innerHTML = '<script type="application/json" id="viewdat-doc">{"path":"/a","document":null}</script>';
    expect(readDocumentScript()).toBeNull();
  });
});

describe("hydration", () => {
  it("hydrates server output with no mismatch warnings, keeping its DOM, without fetching", async () => {
    const d = page();
    const container = document.createElement("div");
    container.innerHTML = renderDocumentToString(d, { registry });
    document.body.append(container);
    const title = container.querySelector("p");
    const input = container.querySelector("input");

    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const recoverable: unknown[] = [];
    const { transport } = fakeTransport({});
    const load = vi.spyOn(transport, "loadDocument");
    const client = createClient({ baseUrl: "https://x", catalog, platform: "web", transport });
    await act(async () => {
      root = hydrateRoot(
        container,
        <StrictMode>
          <ViewdatProvider client={client} registry={registry}>
            <RouteFrame path="/cart">
              <ViewdatView path="/cart" initialDocument={JSON.parse(JSON.stringify(d))} />
            </RouteFrame>
          </ViewdatProvider>
        </StrictMode>,
        { onRecoverableError: (e) => recoverable.push(e) },
      );
    });
    expect(recoverable).toEqual([]);
    expect(errors.mock.calls.filter(([m]) => !String(m).includes(REALM_WARNING))).toEqual([]);
    expect(load).not.toHaveBeenCalled();
    // The server's nodes were adopted, not replaced.
    expect(container.querySelector("p")).toBe(title);
    expect(container.querySelector("input")).toBe(input);
    expect(container.querySelector("input")?.value).toBe("SAVE");
  });

  it("gives components the same useId as the server did", async () => {
    const { Text, Button, TextField, List } = Object.fromEntries(["Text", "Button", "TextField", "List"].map((t) => [t, registry.get(t)!.impl]));
    const ids = createRegistry(catalog, { Stack: WithId, Text, Button, TextField, List } as never);
    const d = doc({ type: "Stack" }, undefined, "/ids");
    const container = document.createElement("div");
    container.innerHTML = renderDocumentToString(d, { registry: ids });
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const client = createClient({ baseUrl: "https://x", catalog, platform: "web", transport: fakeTransport({}).transport });
    await act(async () => {
      root = hydrateRoot(
        container,
        <ViewdatProvider client={client} registry={ids}>
          <RouteFrame path="/ids">
            <ViewdatView path="/ids" initialDocument={d} />
          </RouteFrame>
        </ViewdatProvider>,
      );
    });
    expect(errors.mock.calls.filter(([m]) => !String(m).includes(REALM_WARNING))).toEqual([]);
  });
});
