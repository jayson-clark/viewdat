// @vitest-environment jsdom
// biome-ignore-all lint/correctness/noComponentHookFactories: tests declare small components inside each test to close over its fixtures.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Activity, Component, StrictMode, type ReactNode } from "react";
import { createClient } from "@viewdat/client";
import { ViewStore } from "@viewdat/client/internal";
import { ViewdatView, usePlaceholderHeight } from "@viewdat/react";
import { CoreProvider as ViewdatProvider } from "@viewdat/react/internal";
import { ViewdatEditorView, useEditorStore } from "@viewdat/react/editor";
import { animationHint, createAnimator, type AnimationHint } from "@viewdat/react/internal";
import type { Document } from "@viewdat/protocol";
import { catalog, doc, fakeTransport, registry } from "./fixtures.js";

afterEach(cleanup);

const list = () =>
  doc({
    type: "Stack",
    id: "root",
    children: [{ type: "Text", id: "a", props: { text: "A" } }],
  });

describe("animationHint", () => {
  it("collects animated ops and their transition names", () => {
    const hint = animationHint([
      { op: "remove", id: "a", animate: true },
      { op: "insert", parent: "root", nodes: [{ type: "Text", id: "b" }, { type: "Text" }], animate: "slide" },
      { op: "replace", id: "c", node: { type: "Text" }, animate: "slide" },
      { op: "update", id: "d", props: {} },
      { op: "move", id: "e", parent: "root", animate: false },
    ]);
    expect(hint).toEqual({
      default: true,
      names: ["slide"],
      ops: [
        { op: "remove", id: "a", animate: true },
        { op: "insert", id: "root", inserted: ["b"], animate: "slide" },
        { op: "replace", id: "c", animate: "slide" },
      ],
    });
  });

  it("is null without hints", () => {
    expect(animationHint([{ op: "update", id: "a", props: {} }])).toBeNull();
  });
});

describe("store.committingOps", () => {
  it("is set while a commit notifies, and null otherwise", () => {
    const store = new ViewStore(list());
    const seen: (readonly unknown[] | null)[] = [];
    store.subscribe(() => seen.push(store.committingOps()));
    const ops = [{ op: "update", id: "a", props: { text: "B" } }] as const;
    store.apply(ops);
    store.writeState("k", 1);
    expect(seen).toEqual([ops, null]);
    expect(store.committingOps()).toBeNull();
  });

  it("restores the outer batch when a subscriber applies another", () => {
    const store = new ViewStore(list());
    const outer = [{ op: "update", id: "a", props: { text: "1" } }] as const;
    const inner = [{ op: "update", id: "a", props: { text: "2" } }] as const;
    const seen: unknown[] = [];
    let nested = false;
    store.subscribe(() => {
      if (!nested) {
        nested = true;
        store.apply(inner);
        seen.push(store.committingOps());
      }
    });
    store.apply(outer);
    expect(seen).toEqual([outer]);
    expect(store.committingOps()).toBeNull();
  });
});

function Harness({ runs, hold }: { runs: AnimationHint[]; hold: { render?: () => void } }) {
  const animator = createAnimator((hint, render) => {
    runs.push(hint);
    if (hold.render !== undefined) hold.render = render;
    else render();
  });
  return (
    <ViewdatProvider registry={registry} animator={animator}>
      <Inner />
    </ViewdatProvider>
  );
}

let store!: ViewStore;
function Inner() {
  store = useEditorStore(list());
  return <ViewdatEditorView store={store} />;
}

describe("animator", () => {
  it("runs once per batch with hints, before React renders it, and only for those", () => {
    const runs: AnimationHint[] = [];
    const hold: { render?: () => void } = {};
    render(<Harness runs={runs} hold={hold} />);
    act(() => void store.apply([{ op: "update", id: "a", props: { text: "plain" } }]));
    expect(runs).toHaveLength(0);
    expect(screen.getByText("plain")).toBeTruthy();

    act(() => void store.apply([{ op: "replace", id: "a", node: { type: "Text", id: "a", props: { text: "animated" } }, animate: "fade" }]));
    expect(runs).toHaveLength(1);
    expect(runs[0]!.names).toEqual(["fade"]);
    expect(screen.getByText("animated")).toBeTruthy();
  });

  it("holds the render until the animator calls it, and later batches join it", () => {
    const runs: AnimationHint[] = [];
    const hold: { render?: () => void } = { render: () => {} };
    render(<Harness runs={runs} hold={hold} />);
    act(() => void store.apply([{ op: "update", id: "a", props: { text: "first" } }]));
    expect(screen.getByText("first")).toBeTruthy();

    act(() => void store.apply([{ op: "replace", id: "a", node: { type: "Text", id: "a", props: { text: "second" } }, animate: true }]));
    // The store is final at once; React hasn't rendered it yet.
    expect(store.getNode("a")?.props?.text).toBe("second");
    expect(screen.queryByText("second")).toBeNull();
    // A later batch (animated or not) is applied immediately and renders together with it, never queued behind another animation.
    act(() => void store.apply([{ op: "replace", id: "a", node: { type: "Text", id: "a", props: { text: "third" } }, animate: true }]));
    expect(runs).toHaveLength(1);
    expect(screen.queryByText("third")).toBeNull();
    act(() => hold.render!());
    expect(screen.getByText("third")).toBeTruthy();
  });

  it("renders anyway when the animator throws", () => {
    const animator = createAnimator(() => {
      throw new Error("boom");
    });
    function App() {
      store = useEditorStore(list());
      return <ViewdatEditorView store={store} />;
    }
    render(
      <ViewdatProvider registry={registry} animator={animator}>
        <App />
      </ViewdatProvider>,
    );
    act(() => void store.apply([{ op: "remove", id: "a", animate: true }]));
    expect(screen.queryByText("A")).toBeNull();
  });
});

describe("animation gate", () => {
  it("lets state writes through while an animated batch is held", () => {
    let release: (() => void) | undefined;
    const animator = createAnimator((_h, render) => {
      release = render;
    });
    let store!: ViewStore;
    function App() {
      store = useEditorStore(
        doc(
          {
            type: "Stack",
            id: "root",
            children: [
              { type: "TextField", id: "f", props: { value: { $state: "q" }, label: "q" } },
              { type: "Text", id: "a", props: { text: "A" } },
            ],
          },
          { q: "" },
        ),
      );
      return <ViewdatEditorView store={store} />;
    }
    render(
      <ViewdatProvider registry={registry} animator={animator}>
        <App />
      </ViewdatProvider>,
    );
    act(() => void store.apply([{ op: "replace", id: "a", node: { type: "Text", id: "a", props: { text: "B" } }, animate: true }]));
    const input = screen.getByLabelText("q") as HTMLInputElement;
    act(() => void fireEvent.change(input, { target: { value: "x" } }));
    expect(input.value).toBe("x"); // not reverted while the batch waits
    expect(screen.queryByText("B")).toBeNull();
    act(() => release!());
    expect(screen.getByText("B")).toBeTruthy();
    expect(input.value).toBe("x");
  });
});

describe("initialDocument", () => {
  it("renders the document without fetching, and a path change loads normally", async () => {
    const { transport } = fakeTransport({ "/other": doc({ type: "Text", id: "o", props: { text: "other" } }, undefined, "/other") });
    const load = vi.spyOn(transport, "loadDocument");
    const client = createClient({ baseUrl: "https://x", catalog, platform: "web", transport });
    const initial = doc({ type: "Text", id: "t", props: { text: "server" } }, undefined, "/first");
    const view = (path: string) => (
      <StrictMode>
        <ViewdatProvider client={client} registry={registry}>
          <ViewdatView path={path} initialDocument={initial} initialEtag='"1"' />
        </ViewdatProvider>
      </StrictMode>
    );
    const { rerender } = render(view("/first"));
    expect(screen.getByText("server")).toBeTruthy(); // first render, no waiting
    await act(async () => {});
    expect(load).not.toHaveBeenCalled();
    rerender(view("/other"));
    expect(await screen.findByText("other")).toBeTruthy();
    expect(load).toHaveBeenCalledTimes(1);
  });
});

describe("initialDocument views", () => {
  const mk = async () => {
    const { transport } = fakeTransport({});
    const load = vi.spyOn(transport, "loadDocument");
    const client = createClient({ baseUrl: "https://x", catalog, platform: "web", transport });
    // `inspect()` lists views once the observation chunk has loaded.
    client.observe(() => {});
    await vi.waitFor(() => expect((client as unknown as { obs: unknown }).obs).not.toBeNull());
    return { load, client };
  };
  const text = (t: string, path: string) => doc({ type: "Text", id: "t", props: { text: t } }, undefined, path);

  it("adopts a new initialDocument for a new path without fetching", async () => {
    const { load, client } = await mk();
    const view = (path: string, d: Document) => (
      <ViewdatProvider client={client} registry={registry}>
        <ViewdatView path={path} initialDocument={d} />
      </ViewdatProvider>
    );
    const { rerender } = render(view("/a", text("A", "/a")));
    await act(async () => {});
    rerender(view("/b", text("B", "/b")));
    expect(await screen.findByText("B")).toBeTruthy();
    expect(load).not.toHaveBeenCalled();
    expect(client.inspect().views).toHaveLength(1);
  });

  it("loads when it reopens: for a new client, and when a hidden Activity is shown again", async () => {
    const user = (name: string) => {
      const { transport } = fakeTransport({ "/a": text(name, "/a") });
      return createClient({ baseUrl: "https://x", catalog, platform: "web", transport });
    };
    const [one, two, initial] = [user("one"), user("two"), text("from the server", "/a")];
    const view = (client: typeof one, mode: "visible" | "hidden" = "visible") => (
      <ViewdatProvider client={client} registry={registry}>
        <Activity mode={mode}>
          <ViewdatView path="/a" initialDocument={initial} />
        </Activity>
      </ViewdatProvider>
    );
    const { rerender } = render(view(one));
    await act(async () => {});
    expect(screen.getByTestId("t").textContent).toBe("from the server");
    rerender(view(one, "hidden"));
    await act(async () => {});
    rerender(view(one));
    await act(async () => {});
    expect(screen.getByTestId("t").textContent).toBe("one");
    rerender(view(two));
    await act(async () => {});
    expect(screen.getByTestId("t").textContent).toBe("two");
  });

  it("opens nothing while rendering: a discarded render leaks no view", async () => {
    const { client } = await mk();
    function Boom(): never {
      throw new Error("discarded");
    }
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    class Catch extends Component<{ children: ReactNode }, { failed: boolean }> {
      state = { failed: false };
      static getDerivedStateFromError() {
        return { failed: true };
      }
      render() {
        return this.state.failed ? null : this.props.children;
      }
    }
    render(
      <Catch>
        <ViewdatProvider client={client} registry={registry}>
          <ViewdatView path="/a" initialDocument={text("A", "/a")} />
          <Boom />
        </ViewdatProvider>
      </Catch>,
    );
    spy.mockRestore();
    expect(client.inspect().views).toHaveLength(0);
  });
});

describe("usePlaceholderHeight", () => {
  it("remembers the last recorded height per id and client", () => {
    const { transport } = fakeTransport({});
    const mk = () => createClient({ baseUrl: "https://x", catalog, platform: "web", transport });
    const a = mk();
    const b = mk();
    let hook!: ReturnType<typeof usePlaceholderHeight>;
    function Probe({ id }: { id: string }) {
      hook = usePlaceholderHeight({ id });
      return null;
    }
    const at = (client: typeof a, id: string) => (
      <ViewdatProvider client={client} registry={registry}>
        <Probe id={id} />
      </ViewdatProvider>
    );
    const r = render(at(a, "page-1"));
    expect(hook.height).toBeUndefined();
    hook.record(640);
    hook.record(Number.NaN);
    hook.record(-1);
    r.rerender(at(a, "page-1"));
    expect(hook.height).toBe(640);
    r.rerender(at(a, "page-2"));
    expect(hook.height).toBeUndefined();
    r.rerender(at(b, "page-1"));
    expect(hook.height).toBeUndefined();
    r.rerender(at(a, "page-1"));
    expect(hook.height).toBe(640);
  });
});
