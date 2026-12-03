// @vitest-environment jsdom
// biome-ignore-all lint/correctness/noComponentHookFactories: the registry's components close over the test's fixtures.
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useState, type ReactNode } from "react";
import { defineTheme } from "@viewdat/catalog";
import type { Diagnostic } from "@viewdat/client";
import { createClient } from "@viewdat/client";
import { createRegistry, ViewdatView, useTheme } from "@viewdat/react";
import { ViewdatEditorView, useEditorStore } from "@viewdat/react/editor";
import { CoreProvider as ViewdatProvider } from "@viewdat/react/internal";
import { catalog, doc, fakeTransport, registry, renders, rendersOf } from "./fixtures.js";

afterEach(cleanup);
beforeEach(() => renders.clear());

const BREAKPOINTS = { sm: 0, md: 600, lg: 900 };

function setup(docs: Parameters<typeof fakeTransport>[0], extra: Record<string, unknown> = {}) {
  const { transport } = fakeTransport(docs);
  Object.assign(transport, extra);
  const diagnostics: Diagnostic[] = [];
  const client = createClient({
    baseUrl: "https://x",
    catalog,
    platform: "web",
    transport,
    breakpoints: BREAKPOINTS,
    onDiagnostic: (d) => diagnostics.push(d),
  });
  return { client, diagnostics };
}

const Wrap = ({ client, children, ...rest }: { client: ReturnType<typeof createClient>; children: ReactNode } & Record<string, unknown>) => (
  <ViewdatProvider client={client} registry={registry} {...rest}>
    {children}
  </ViewdatProvider>
);

describe("$env", () => {
  const page = () =>
    doc({
      type: "Stack",
      id: "root",
      children: [
        { type: "Text", id: "size", props: { text: { $env: "breakpoint" } } },
        { type: "Text", id: "wide", props: { text: "wide" }, visible: { $env: "colorScheme", eq: "dark" } },
        { type: "Text", id: "other", props: { text: "other" } },
      ],
    });

  it("resolves props and visible from the client's environment and re-renders only the nodes that read the changed fact", async () => {
    const { client } = setup({ "/a": page() });
    client.env.setViewport({ width: 700, height: 500 });
    render(
      <Wrap client={client}>
        <ViewdatView path="/a" />
      </Wrap>,
    );
    expect((await screen.findByTestId("size")).textContent).toBe("md");
    expect(screen.queryByTestId("wide")).toBeNull();
    const before = { size: rendersOf("size"), other: rendersOf("other") };
    act(() => client.env.set({ colorScheme: "dark" }));
    expect(screen.getByTestId("wide")).toBeTruthy();
    expect(rendersOf("size")).toBe(before.size);
    expect(rendersOf("other")).toBe(before.other);
    act(() => client.env.setViewport({ width: 1000, height: 500 }));
    expect(screen.getByTestId("size").textContent).toBe("lg");
    expect(rendersOf("other")).toBe(before.other);
  });
});

describe("empty views", () => {
  it("render nothing once the 204 arrives", async () => {
    const { client } = setup({ "/e": () => ({ kind: "empty" }) });
    const { container } = render(
      <Wrap client={client}>
        <ViewdatView path="/e" loading="loading" />
      </Wrap>,
    );
    expect(container.textContent).toBe("loading");
    await waitFor(() => expect(container.textContent).toBe(""));
  });
});

describe("themes", () => {
  const builtIn = defineTheme(catalog, { tone: { neutral: "#666", primary: "#00f", danger: "#f00" } }, { serverOverridable: ["tone"] });
  const resource = { tokens: { tone: { primary: "#123" }, a11yRole: { button: "x" } }, dark: { tone: { primary: "#abc" } } };
  const noop = () => null;
  const themedRegistry = createRegistry(catalog, {
    Stack: ({ children }) => <div>{children}</div>,
    Text: () => {
      const t = useTheme() as { tone: { primary: string } };
      return <p data-testid="primary">{t.tone.primary}</p>;
    },
    Button: noop,
    TextField: noop,
    List: noop,
  });
  const themed = () => ({ ...doc({ type: "Text", id: "t", props: { text: "x" } }, undefined, "/t"), theme: "brand@1" });

  it("merges only what the app allows, reports the rest once per id, and follows the color scheme", async () => {
    const loadTheme = vi.fn(async () => ({ kind: "theme" as const, theme: resource }));
    const { client, diagnostics } = setup({ "/t": themed() }, { loadTheme });
    const tree = (
      <ViewdatProvider client={client} registry={themedRegistry} theme={builtIn}>
        <ViewdatView path="/t" />
        <ViewdatView path="/t" />
      </ViewdatProvider>
    );
    render(tree);
    await waitFor(() => expect(screen.getAllByTestId("primary")[0]!.textContent).toBe("#123"));
    expect(loadTheme).toHaveBeenCalledTimes(1);
    act(() => client.env.set({ colorScheme: "dark" }));
    expect(screen.getAllByTestId("primary")[0]!.textContent).toBe("#abc");
    const ignored = diagnostics.filter((d) => d.code === "theme_override_ignored");
    expect(ignored).toHaveLength(1);
    expect(ignored[0]!.message).toContain("tokens.a11yRole");
  });

  it("an editor view takes a local theme, and follows it when it changes", () => {
    const { client } = setup({});
    const onThemeIgnored = vi.fn();
    const Canvas = ({ primary }: { primary: string }) => {
      const store = useEditorStore(doc({ type: "Text", id: "t", props: { text: "x" } }));
      const [theme, setTheme] = useState({ tokens: { tone: { primary }, space: { sm: 1 } } });
      if (theme.tokens.tone.primary !== primary) setTheme({ tokens: { tone: { primary }, space: { sm: 1 } } });
      return <ViewdatEditorView store={store} theme={theme} onThemeIgnored={onThemeIgnored} />;
    };
    const tree = (primary: string) => (
      <ViewdatProvider client={client} registry={themedRegistry} theme={builtIn}>
        <Canvas primary={primary} />
      </ViewdatProvider>
    );
    const { rerender } = render(tree("#999"));
    expect(screen.getByTestId("primary").textContent).toBe("#999");
    expect(onThemeIgnored).toHaveBeenCalledWith(["tokens.space"]);
    rerender(tree("#777"));
    expect(screen.getByTestId("primary").textContent).toBe("#777");
  });

  it("a local theme stands in for the server theme, through the same merge, and reports what it ignored", async () => {
    const loadTheme = vi.fn(async () => ({ kind: "theme" as const, theme: resource }));
    const { client, diagnostics } = setup({ "/t": themed() }, { loadTheme });
    const draft = { tokens: { tone: { primary: "#999" }, space: { sm: 1 } } };
    const onThemeIgnored = vi.fn();
    render(
      <ViewdatProvider client={client} registry={themedRegistry} theme={builtIn}>
        <ViewdatView path="/t" theme={draft} onThemeIgnored={onThemeIgnored} />
        <ViewdatView document={doc({ type: "Text", id: "t", props: { text: "x" } }, undefined, "/l")} theme={draft} />
      </ViewdatProvider>,
    );
    await waitFor(() => expect(screen.getAllByTestId("primary").map((e) => e.textContent)).toEqual(["#999", "#999"]));
    // The server's brand@1 is not layered under the draft.
    await waitFor(() => expect(onThemeIgnored).toHaveBeenCalledWith(["tokens.space"]));
    expect(diagnostics.filter((d) => d.code === "theme_override_ignored")).toEqual([]);
  });

  it("is the built-in theme while the view has no server theme", async () => {
    const { client } = setup({ "/t": doc({ type: "Text", id: "t", props: { text: "x" } }, undefined, "/t") });
    render(
      <ViewdatProvider client={client} registry={themedRegistry} theme={builtIn}>
        <ViewdatView path="/t" />
      </ViewdatProvider>,
    );
    expect((await screen.findByTestId("primary")).textContent).toBe("#00f");
  });

  it("built-in dark values apply without a server theme, and server tokens and dark layer over them", async () => {
    const dk = defineTheme(
      catalog,
      { tone: { neutral: "#666", primary: "#00f", danger: "#f00" } },
      { dark: { tone: { primary: "#0af", danger: "#a00" } }, serverOverridable: ["tone"] },
    );
    const { client } = setup({ "/t": doc({ type: "Text", id: "t", props: { text: "x" } }, undefined, "/t") });
    render(
      <ViewdatProvider client={client} registry={themedRegistry} theme={dk}>
        <ViewdatView path="/t" />
      </ViewdatProvider>,
    );
    expect((await screen.findByTestId("primary")).textContent).toBe("#00f");
    act(() => client.env.set({ colorScheme: "dark" }));
    expect(screen.getByTestId("primary").textContent).toBe("#0af");
    act(() => client.env.set({ colorScheme: "light" }));
    expect(screen.getByTestId("primary").textContent).toBe("#00f");
  });

  it("with a server theme: built-in dark, then server tokens, then server dark", async () => {
    const dk = defineTheme(
      catalog,
      { tone: { neutral: "#666", primary: "#00f", danger: "#f00" } },
      { dark: { tone: { primary: "#0af" } }, serverOverridable: ["tone"] },
    );
    const { client } = setup({ "/t": themed() }, { loadTheme: async () => ({ kind: "theme" as const, theme: { tokens: { tone: { primary: "#123" } } } }) });
    render(
      <ViewdatProvider client={client} registry={themedRegistry} theme={dk}>
        <ViewdatView path="/t" />
      </ViewdatProvider>,
    );
    await waitFor(() => expect(screen.getByTestId("primary").textContent).toBe("#123"));
    act(() => client.env.set({ colorScheme: "dark" }));
    expect(screen.getByTestId("primary").textContent).toBe("#123"); // server tokens beat built-in dark
  });
});
