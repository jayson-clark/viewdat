// @vitest-environment jsdom
// biome-ignore-all lint/correctness/noComponentHookFactories: tests declare small components inside each test to close over its fixtures.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StrictMode, useEffect, useState, type ReactNode } from "react";
import type { Document, Value } from "@viewdat/protocol";
import type { Diagnostic } from "@viewdat/client";
import type { ViewStore } from "@viewdat/client/internal";
import { createRegistry, ViewdatView, type ViewdatProviderProps } from "@viewdat/react";
import { CoreProvider as ViewdatProvider } from "@viewdat/react/internal";
import { ViewdatEditorView, useEditorStore, type ViewdatEditorViewProps } from "@viewdat/react/editor";
import { actions, catalog, doc, registry, renders, rendersOf, toasts } from "./fixtures.js";

afterEach(cleanup);
beforeEach(() => {
  renders.clear();
  toasts.length = 0;
});

function Provider(props: Partial<ViewdatProviderProps> & { children: ReactNode }) {
  return <ViewdatProvider registry={registry} actions={actions} {...props} />;
}

/** Renders a document through ViewdatView and hands back its store. */
function mount(d: Document, providerProps: Partial<ViewdatProviderProps> = {}, editor: Partial<ViewdatEditorViewProps> = {}) {
  let store!: ViewStore;
  function Host() {
    const s = useEditorStore(d);
    store = s;
    return <ViewdatEditorView store={s} {...editor} />;
  }
  const r = render(
    <Provider {...providerProps}>
      <Host />
    </Provider>,
  );
  return { ...r, store };
}

const form = (): Document =>
  doc(
    {
      type: "Stack",
      id: "root",
      children: [
        { type: "TextField", id: "q", props: { value: { $state: "q" }, label: "Search" } },
        { type: "Text", id: "echo", props: { text: { $state: "q" } } },
        { type: "Text", id: "static", props: { text: "Static" } },
        {
          type: "Stack",
          children: [{ type: "Button", id: "go", props: { label: "Go" }, on: { press: { do: "toast.show", text: { $state: "q" } } } }],
        },
      ],
    },
    { q: "" },
  );

describe("rendering", () => {
  it("renders a document with a typed registry", () => {
    mount(form());
    expect(screen.getByTestId("root")).toBeTruthy();
    expect(screen.getByLabelText("Search")).toBeTruthy();
    expect(screen.getByTestId("static").textContent).toBe("Static");
    expect(screen.getByTestId("go").textContent).toBe("Go");
  });

  it("treats props that resolve to null as absent (no validation noise for unset keys)", () => {
    const diagnostics: Diagnostic[] = [];
    mount(doc({ type: "Button", id: "b", props: { label: "Go", busy: { $state: "unset" } } }), { onDiagnostic: (d) => void diagnostics.push(d) });
    expect(screen.getByTestId("b").textContent).toBe("Go");
    expect(diagnostics.filter((d) => d.code === "invalid_props")).toEqual([]);
  });

  it("passes undefined events for nodes without actions, and slots for every declared slot", () => {
    mount(
      doc({
        type: "Stack",
        children: [
          { type: "Button", id: "inert", props: { label: "Inert" } },
          { type: "List", id: "empty-list", slots: { empty: [{ type: "Text", id: "none", props: { text: "Nothing here" } }] } },
          {
            type: "List",
            id: "list",
            slots: { header: [{ type: "Text", id: "hdr", props: { text: "Header" } }] },
            children: [{ type: "Text", id: "row", props: { text: "Row" } }],
          },
        ],
      }),
    );
    expect((screen.getByTestId("inert") as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByTestId("none").textContent).toBe("Nothing here");
    expect(screen.getByTestId("list").textContent).toBe("HeaderRow");
  });

  it("renders the fallback for unknown types, nesting, and nothing (plus a diagnostic) without one", () => {
    const diags: Diagnostic[] = [];
    mount(
      doc({
        type: "Stack",
        id: "root",
        children: [
          {
            type: "Carousel",
            id: "c1",
            fallback: { type: "Hologram", fallback: { type: "Text", id: "fb", props: { text: "Fallback" } } },
          },
          { type: "Carousel", id: "c2" },
        ],
      }),
      { onDiagnostic: (d) => diags.push(d) },
    );
    expect(screen.getByTestId("fb").textContent).toBe("Fallback");
    expect(screen.getByTestId("root").children.length).toBe(1);
    expect(diags.filter((d) => d.code === "unknown_type").map((d) => (d.detail as { id: string }).id)).toEqual(["c2"]);
  });

  it("validates resolved props in development and reports, without throwing", () => {
    const diags: Diagnostic[] = [];
    mount(doc({ type: "Text", id: "t", props: { text: 42 } }), { onDiagnostic: (d) => diags.push(d) });
    expect(screen.getByTestId("t").textContent).toBe("42");
    expect(diags.map((d) => d.code)).toContain("invalid_props");
  });

  it("hides nodes whose `visible` reference is falsy and shows them when it changes", () => {
    const { store } = mount(
      doc(
        {
          type: "Stack",
          id: "root",
          children: [
            { type: "Text", id: "adv", props: { text: "Advanced" }, visible: { $state: "showAdvanced" } },
            { type: "Text", id: "ov", props: { text: "Overview" }, visible: { $state: "tab", eq: "overview" } },
            { type: "Text", id: "never", props: { text: "Never" }, visible: false },
          ],
        },
        { tab: "overview" },
      ),
    );
    expect(screen.queryByTestId("adv")).toBeNull();
    expect(screen.getByTestId("ov")).toBeTruthy();
    expect(screen.queryByTestId("never")).toBeNull();
    act(() => store.writeStateValues({ showAdvanced: true, tab: "specs" }));
    expect(screen.getByTestId("adv")).toBeTruthy();
    expect(screen.queryByTestId("ov")).toBeNull();
    // Hidden nodes stay in the tree and remain targetable.
    act(() => void store.apply([{ op: "update", id: "never", visible: true }]));
    expect(screen.getByTestId("never")).toBeTruthy();
  });
});

describe("fine-grained updates", () => {
  it("a keystroke in a bound TextField re-renders only the nodes reading that key", () => {
    const { store } = mount(form());
    const before = new Map(renders);
    fireEvent.change(screen.getByLabelText("Search"), { target: { value: "shoes" } });
    expect(store.getState("q")).toBe("shoes");
    expect(screen.getByTestId("echo").textContent).toBe("shoes");
    const delta = [...renders].filter(([k, n]) => n !== (before.get(k) ?? 0)).map(([k]) => k);
    expect(delta.sort()).toEqual(["echo", "q"]);
    expect(rendersOf("q") - before.get("q")!).toBe(1);
  });

  it("an update op re-renders only its target, even though its ancestors were copied", () => {
    const { store } = mount(form());
    const before = new Map(renders);
    act(() => void store.apply([{ op: "update", id: "go", props: { label: "Search now" } }]));
    expect(screen.getByTestId("go").textContent).toBe("Search now");
    const delta = [...renders].filter(([k, n]) => n !== (before.get(k) ?? 0)).map(([k]) => k);
    expect(delta).toEqual(["go"]);
  });

  it("an insert re-renders the parent but not its existing children", () => {
    const { store } = mount(form());
    const before = new Map(renders);
    act(() => void store.apply([{ op: "insert", parent: "root", at: { after: "q" }, nodes: [{ type: "Text", id: "new", props: { text: "New" } }] }]));
    expect(screen.getByTestId("new").textContent).toBe("New");
    const delta = [...renders].filter(([k, n]) => n !== (before.get(k) ?? 0)).map(([k]) => k);
    expect(delta.sort()).toEqual(["new", "root"]);
    expect([...screen.getByTestId("root").children].map((c) => c.getAttribute("data-testid"))[1]).toBe("new");
  });

  it("a replace remounts the node (new instance) while keeping siblings", () => {
    const mounts: string[] = [];
    function Probe({ id }: { id: string }) {
      useEffect(() => void mounts.push(id), [id]);
      return null;
    }
    const probeText = { ...registry.get("Text")!, impl: ({ node }: { node: { id: string } }) => <Probe id={node.id} /> };
    const reg = { ...registry, get: (t: string) => (t === "Text" ? probeText : registry.get(t)) };
    let store!: ViewStore;
    function Host() {
      store = useEditorStore(form());
      return <ViewdatEditorView store={store} />;
    }
    render(
      <ViewdatProvider registry={reg}>
        <Host />
      </ViewdatProvider>,
    );
    mounts.length = 0;
    act(() => void store.apply([{ op: "update", id: "echo", props: { text: "x" } }]));
    expect(mounts).toEqual([]);
    act(() => void store.apply([{ op: "replace", id: "echo", node: { type: "Text", props: { text: "y" } } }]));
    expect(mounts).toEqual(["echo"]);
  });

  it("a setState op re-renders only nodes reading the key", () => {
    const { store } = mount(form());
    const before = new Map(renders);
    act(() => void store.apply([{ op: "setState", values: { q: "hat", other: 1 } }]));
    const delta = [...renders].filter(([k, n]) => n !== (before.get(k) ?? 0)).map(([k]) => k);
    expect(delta.sort()).toEqual(["echo", "q"]);
  });
});

describe("events", () => {
  it("dispatches app actions with resolved params, after binding writes", async () => {
    mount(form());
    fireEvent.change(screen.getByLabelText("Search"), { target: { value: "boots" } });
    await act(async () => fireEvent.click(screen.getByTestId("go")));
    expect(toasts).toEqual(["boots"]);
  });

  it("binds only a plain `{ $state }`: a reference with `not`, whatever its value, is read-only", () => {
    const field = (id: string, value: object) => ({ type: "TextField", id, props: { value: value as Value, label: id } });
    mount(doc({ type: "Stack", children: [field("plain", { $state: "q" }), field("not", { $state: "q", not: false })] }, { q: "hat" }));
    const readOnly = (id: string) => (screen.getByLabelText(id) as HTMLInputElement).readOnly;
    expect([readOnly("plain"), readOnly("not")]).toEqual([false, true]);
    expect((screen.getByLabelText("not") as HTMLInputElement).value).toBe("hat");
  });

  it("interceptAction can handle an event instead of dispatching it", async () => {
    const seen: string[] = [];
    mount(
      form(),
      {},
      {
        interceptAction: (action, node) => {
          seen.push(`${node.id}:${action.do}`);
          return "handled";
        },
      },
    );
    await act(async () => fireEvent.click(screen.getByTestId("go")));
    expect(seen).toEqual(["go:toast.show"]);
    expect(toasts).toEqual([]);
  });

  it("`once` fires at most once per node instance; a replace makes a new instance", async () => {
    const { store } = mount(
      doc({
        type: "Stack",
        children: [{ type: "Button", id: "b", props: { label: "B" }, on: { press: { do: "toast.show", text: "hi", once: true } } }],
      }),
    );
    await act(async () => fireEvent.click(screen.getByTestId("b")));
    await act(async () => fireEvent.click(screen.getByTestId("b")));
    expect(toasts).toEqual(["hi"]);
    act(() => void store.apply([{ op: "update", id: "b", props: { label: "B2" } }]));
    await act(async () => fireEvent.click(screen.getByTestId("b")));
    expect(toasts).toEqual(["hi"]);
    act(
      () =>
        void store.apply([
          { op: "replace", id: "b", node: { type: "Button", props: { label: "B3" }, on: { press: { do: "toast.show", text: "hi", once: true } } } },
        ]),
    );
    await act(async () => fireEvent.click(screen.getByTestId("b")));
    expect(toasts).toEqual(["hi", "hi"]);
  });
});

describe("ViewdatView", () => {
  it("sends server events to onEvent and applies the returned ops", async () => {
    const onEvent = vi.fn(() => [{ op: "update" as const, id: "go", props: { label: "Done" } }]);
    const d = doc(
      {
        type: "Stack",
        children: [
          { type: "TextField", id: "q", props: { value: { $state: "q" }, label: "Search" } },
          { type: "Button", id: "go", props: { label: "Go" }, on: { press: { do: "server", event: "search", args: { q: { $state: "q" } }, send: ["q"] } } },
        ],
      },
      { q: "" },
    );
    render(
      <Provider>
        <ViewdatView document={d} onEvent={onEvent} />
      </Provider>,
    );
    fireEvent.change(screen.getByLabelText("Search"), { target: { value: "socks" } });
    await act(async () => fireEvent.click(screen.getByTestId("go")));
    expect(onEvent).toHaveBeenCalledWith({ event: "search", args: { q: "socks" }, state: { q: "socks" } });
    expect(screen.getByTestId("go").textContent).toBe("Done");
  });

  it("fails server events without onEvent, running onError and reporting a diagnostic", async () => {
    const diags: Diagnostic[] = [];
    render(
      <Provider onDiagnostic={(d) => diags.push(d)}>
        <ViewdatView
          document={doc({
            type: "Button",
            id: "go",
            props: { label: "Go" },
            on: { press: { do: "server", event: "x", onError: { do: "toast.show", text: "failed" } } },
          })}
        />
      </Provider>,
    );
    await act(async () => fireEvent.click(screen.getByTestId("go")));
    expect(toasts).toEqual(["failed"]);
    expect(diags.map((d) => d.code)).toContain("no_event_handler");
  });

  it("reloads when given a new document", () => {
    const { rerender } = render(
      <Provider>
        <ViewdatView document={doc({ type: "Text", id: "t", props: { text: "one" } })} />
      </Provider>,
    );
    expect(screen.getByTestId("t").textContent).toBe("one");
    rerender(
      <Provider>
        <ViewdatView document={doc({ type: "Text", id: "t", props: { text: "two" } })} />
      </Provider>,
    );
    expect(screen.getByTestId("t").textContent).toBe("two");
  });

  it("decorate wraps every node with its JSON Pointer path", () => {
    const paths: string[] = [];
    mount(
      form(),
      {},
      {
        decorate: (node, path, el) => {
          paths.push(`${path}=${node.type}`);
          return (
            <section data-path={path} key={path}>
              {el}
            </section>
          );
        },
      },
    );
    expect(paths).toEqual(expect.arrayContaining(["=Stack", "/children/0=TextField", "/children/3=Stack", "/children/3/children/0=Button"]));
    expect(screen.getByTestId("go").parentElement!.getAttribute("data-path")).toBe("/children/3/children/0");
  });

  it("an editor view re-rendered with a new decorate applies it in the same pass", () => {
    const wrap =
      (tag: string): NonNullable<ViewdatEditorViewProps["decorate"]> =>
      (_node, path, el) => (
        <section data-wrap={tag} key={path}>
          {el}
        </section>
      );
    const d = doc({ type: "Text", id: "t", props: { text: "one" } });
    function Editor({ tag }: { tag: string }) {
      return <ViewdatEditorView store={useEditorStore(d)} decorate={wrap(tag)} />;
    }
    const view = (tag: string) => (
      <Provider>
        <Editor tag={tag} />
      </Provider>
    );
    const { rerender } = render(view("A"));
    expect(screen.getByTestId("t").parentElement!.getAttribute("data-wrap")).toBe("A");
    rerender(view("B"));
    expect(screen.getByTestId("t").parentElement!.getAttribute("data-wrap")).toBe("B");
  });

  it("blocks openUrl and external navigate with url_blocked, with or without a client", async () => {
    const diags: Diagnostic[] = [];
    const opened: string[] = [];
    const navigated: string[] = [];
    const navigation = { navigate: (r: { to: string }) => void navigated.push(r.to), back: () => {}, openUrl: (u: string) => void opened.push(u) };
    const d = doc({
      type: "Stack",
      children: [
        { type: "Button", id: "js", props: { label: "js" }, on: { press: { do: "openUrl", url: "javascript:alert(1)" } } },
        { type: "Button", id: "nav", props: { label: "nav" }, on: { press: { do: "navigate", to: "data:text/html,x" } } },
        { type: "Button", id: "ok", props: { label: "ok" }, on: { press: { do: "openUrl", url: "https://example.com" } } },
      ],
    });
    render(
      <Provider navigation={navigation} onDiagnostic={(x) => diags.push(x)}>
        <ViewdatView document={d} />
      </Provider>,
    );
    await act(async () => fireEvent.click(screen.getByTestId("js")));
    await act(async () => fireEvent.click(screen.getByTestId("nav")));
    expect(opened).toEqual([]);
    expect(navigated).toEqual([]);
    expect(diags.filter((x) => x.code === "url_blocked")).toHaveLength(1);
    expect(diags.filter((x) => x.code === "invalid_action")).toHaveLength(1); // navigate is in-app only
    await act(async () => fireEvent.click(screen.getByTestId("ok")));
    expect(opened).toEqual(["https://example.com"]);
  });

  it("source mode renders section references through sectionRefs.render and keeps them through ops", () => {
    let store!: ViewStore;
    const sectionRefs = { render: (ref: { section: string; params?: unknown }) => <i data-testid={`ref-${ref.section}`}>{JSON.stringify(ref.params)}</i> };
    const source = {
      viewdat: "1.0",
      path: "/promo",
      root: { type: "Stack", id: "root", children: [{ section: "recommendedProducts", params: { limit: 6 }, id: "recs" }] },
    } as unknown as Document;
    function Host() {
      store = useEditorStore(source, { sourceMode: true });
      return <ViewdatEditorView store={store} sectionRefs={sectionRefs} />;
    }
    render(
      <Provider>
        <Host />
      </Provider>,
    );
    expect(screen.getByTestId("ref-recommendedProducts").textContent).toBe('{"limit":6}');
    const r = store.apply([{ op: "insert", parent: "root", nodes: [{ section: "userGreeting", id: "hi" } as never] }]);
    expect(r.ok).toBe(true);
    expect(store.apply([{ op: "insert", parent: "recs", nodes: [{ type: "Text", props: { text: "x" } }] }]).ok).toBe(false);
    expect(store.toDocument().root!.children).toEqual([
      { section: "recommendedProducts", params: { limit: 6 }, id: "recs" },
      { section: "userGreeting", id: "hi" },
    ]);
  });
});

describe("hardening", () => {
  it("reports unknown_type even when the client doesn't validate (production)", async () => {
    const { createClient } = await import("@viewdat/client");
    const { runtimeOf } = await import("@viewdat/client/internal");
    const diags: Diagnostic[] = [];
    const client = createClient({ baseUrl: "https://x", catalog, platform: "web", validate: "never" });
    expect(runtimeOf(client).validate).toBe(false);
    mount(doc({ type: "Carousel", id: "c" }), { client, onDiagnostic: (d) => diags.push(d) });
    expect(diags.map((d) => d.code)).toContain("unknown_type");
  });

  describe("a component that throws", () => {
    const bad = { a: 1 }; // not something React can show
    const text = (id: string, value: unknown, fallback?: string) => ({
      type: "Text",
      id,
      props: { text: value as string },
      ...(fallback ? { fallback: { type: "Text", id: `${id}-fb`, props: { text: fallback } } } : {}),
    });
    const show = (children: Document["root"][], state: Document["state"] = {}) => {
      vi.spyOn(console, "error").mockImplementation(() => {}); // React logs what a boundary catches
      const diags: Diagnostic[] = [];
      const r = mount(doc({ type: "Stack", id: "root", children: children as never }, state), { onDiagnostic: (d) => diags.push(d) });
      return { ...r, thrown: () => diags.filter((d) => d.code === "render_error").map((d) => d.message.split(":")[0]) };
    };
    afterEach(() => vi.restoreAllMocks());

    it("is replaced by its fallback, or nothing, and the rest of the page stays", () => {
      const { container, thrown } = show([text("a", "one"), text("b", bad, "instead"), text("c", bad), text("d", "two")]);
      expect(container.textContent).toBe("oneinsteadtwo");
      expect(thrown()).toEqual(["Text#b", "Text#c"]);
    });

    it("shows nothing when its fallback throws too", () => {
      const { container } = show([{ ...text("a", bad), fallback: text("b", bad) }, text("c", "ok")]);
      expect(container.textContent).toBe("ok");
    });

    it("throws later, from a state change, and is tried again when its props change", () => {
      const { container, store, thrown } = show([text("a", { $state: "x" }, "instead"), text("b", { $state: "y" })], { x: "fine", y: "1" });
      expect(container.textContent).toBe("fine1");
      act(() => void store.apply([{ op: "setState", values: { x: bad } }]));
      expect(container.textContent).toBe("instead1");
      // Another node's change doesn't try it again.
      act(() => void store.apply([{ op: "setState", values: { y: "2" } }]));
      expect(container.textContent).toBe("instead2");
      expect(thrown()).toEqual(["Text#a"]);
      act(() => void store.apply([{ op: "setState", values: { x: "back" } }]));
      expect(container.textContent).toBe("back2");
      act(() => void store.apply([{ op: "update", id: "a", props: { text: bad as never } }]));
      expect(container.textContent).toBe("instead2");
      act(() => void store.apply([{ op: "replace", id: "a", node: { type: "Text", id: "a", props: { text: "new" } } }]));
      expect(container.textContent).toBe("new2");
    });

    it("reaches the app's own boundary when it is the framework's (Next's notFound)", () => {
      vi.spyOn(console, "error").mockImplementation(() => {});
      const reg = createRegistry(catalog, {
        ...Object.fromEntries(["Stack", "Button", "TextField", "List"].map((t) => [t, registry.get(t)!.impl])),
        Text: () => {
          throw Object.assign(new Error("NEXT_NOT_FOUND"), { digest: "NEXT_HTTP_ERROR_FALLBACK;404" });
        },
      } as never);
      expect(() => mount(doc(text("a", "x")), { registry: reg })).toThrow("NEXT_NOT_FOUND");
    });
  });

  it("an inline sectionRefs object doesn't re-render every node", () => {
    const source = {
      viewdat: "1.0",
      path: "/promo",
      root: {
        type: "Stack",
        id: "root",
        children: [
          { type: "Text", id: "t", props: { text: "x" } },
          { section: "recs", id: "recs" },
        ],
      },
    } as unknown as Document;
    let bump!: () => void;
    function Host() {
      const store = useEditorStore(source, { sourceMode: true });
      const [n, setN] = useState(0);
      bump = () => setN((x) => x + 1);
      return <ViewdatEditorView store={store} sectionRefs={{ render: (ref) => <i data-testid={`ref-${ref.section}`}>{n}</i> }} />;
    }
    render(
      <Provider>
        <Host />
      </Provider>,
    );
    const before = rendersOf("t");
    act(() => bump());
    act(() => bump());
    expect(rendersOf("t")).toBe(before);
  });

  it("a new document reloads ViewdatView before paint, and diagnostics carry its path", () => {
    const diags: (Diagnostic & { path?: string })[] = [];
    const seen: string[] = [];
    function Spy({ d }: { d: Document }) {
      return <ViewdatView document={d} />;
    }
    const first = doc({ type: "Text", id: "t", props: { text: "one" } }, undefined, "/one");
    const second = doc({ type: "Stack", id: "root", children: [{ type: "Carousel", id: "c" }] }, undefined, "/two");
    const { rerender } = render(
      <Provider onDiagnostic={(d) => diags.push(d)}>
        <Spy d={first} />
      </Provider>,
    );
    seen.push(screen.getByTestId("t").textContent!);
    rerender(
      <Provider onDiagnostic={(d) => diags.push(d)}>
        <Spy d={second} />
      </Provider>,
    );
    expect(screen.queryByTestId("t")).toBeNull();
    expect(screen.getByTestId("root")).toBeTruthy();
    expect(diags.find((d) => d.code === "unknown_type")?.path).toBe("/two");
  });

  it("the provider doesn't write props into the runtime during render (a discarded render leaves no trace)", () => {
    const calls: string[] = [];
    function App({ tag }: { tag: string }) {
      return (
        <ViewdatProvider registry={registry} actions={{ "toast.show": () => void calls.push(tag) }}>
          <ViewdatView document={doc({ type: "Button", id: "b", props: { label: "Go" }, on: { press: { do: "toast.show", text: "x" } } })} />
        </ViewdatProvider>
      );
    }
    const { rerender } = render(
      <StrictMode>
        <App tag="a" />
      </StrictMode>,
    );
    rerender(
      <StrictMode>
        <App tag="b" />
      </StrictMode>,
    );
    fireEvent.click(screen.getByTestId("b"));
    return new Promise<void>((r) => setTimeout(r, 0)).then(() => expect(calls).toEqual(["b"]));
  });
});

describe("registry", () => {
  it("throws for a missing implementation in untyped code", () => {
    expect(() => createRegistry(catalog, {} as never)).toThrow(/missing implementations for Stack, Text/);
  });
});

describe("provider props and replaced nodes", () => {
  it("doesn't re-render nodes for inline viewDefaults", () => {
    const d = doc({ type: "Text", id: "t", props: { text: "x" } });
    const app = () => (
      <Provider viewDefaults={{ loading: null }}>
        <ViewdatView document={d} />
      </Provider>
    );
    const { rerender } = render(app());
    const before = rendersOf("t");
    rerender(app());
    expect(rendersOf("t")).toBe(before);
  });

  it("remounts a replaced node that has no props", () => {
    let mounts = 0;
    const List = () => {
      useEffect(() => void mounts++, []);
      return null;
    };
    const impls = Object.fromEntries(["Stack", "Text", "Button", "TextField"].map((t) => [t, registry.get(t)!.impl]));
    const { store } = mount(doc({ type: "Stack", id: "r", children: [{ type: "List", id: "l" }] }), {
      registry: createRegistry(catalog, { ...impls, List } as never),
    });
    expect(mounts).toBe(1);
    act(() => void store.apply([{ op: "replace", id: "l", node: { type: "List", id: "l" } }]));
    expect(mounts).toBe(2);
  });
});
