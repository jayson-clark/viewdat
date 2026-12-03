// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useMemo } from "react";
import { ViewStore } from "@viewdat/client/internal";
import { ViewdatProvider, createRegistry } from "@viewdat/react-dom";
import { ViewdatEditorView } from "@viewdat/react/editor";
import { viewTransitions } from "@viewdat/react-dom/animate";
import { catalog, doc } from "../../react/test/fixtures.js";

afterEach(cleanup);

const registry = createRegistry(catalog, {
  Stack: ({ children, node }) => <div data-viewdat-id={node.id}>{children}</div>,
  Text: ({ props, node }) => <p data-viewdat-id={node.id}>{props.text}</p>,
  Button: () => null,
  TextField: () => null,
  List: () => null,
});

interface FakeTransition {
  callback: () => void;
  finish: () => void;
}
let transitions: FakeTransition[] = [];
let reduce = false;

beforeEach(() => {
  transitions = [];
  reduce = false;
  vi.stubGlobal("matchMedia", (q: string) => ({ matches: reduce && q.includes("reduce"), addEventListener() {}, removeEventListener() {} }));
  // jsdom has no CSS.escape.
  vi.stubGlobal("CSS", { escape: (s: string) => s });
  (document as unknown as Record<string, unknown>).startViewTransition = (callback: () => void) => {
    let finish!: () => void;
    const finished = new Promise<void>((r) => {
      finish = r;
    });
    transitions.push({ callback, finish });
    return { finished };
  };
});
afterEach(() => {
  vi.unstubAllGlobals();
  delete (document as unknown as Record<string, unknown>).startViewTransition;
});

let store!: ViewStore;
function App({ animator }: { animator: ReturnType<typeof viewTransitions> }) {
  store = useMemo(
    () =>
      new ViewStore(
        doc({
          type: "Stack",
          id: "root",
          children: [
            { type: "Text", id: "a", props: { text: "A" } },
            { type: "Text", id: "b", props: { text: "B" } },
          ],
        }),
      ),
    [],
  );
  return (
    <ViewdatProvider registry={registry} animator={animator}>
      <ViewdatEditorView store={store} />
    </ViewdatProvider>
  );
}
const mount = (opts?: Parameters<typeof viewTransitions>[0]) => render(<App animator={viewTransitions(opts)} />);
const edit = (text: string, animate?: true | string) =>
  act(() => void store.apply([{ op: "replace", id: "a", node: { type: "Text", id: "a", props: { text } }, ...(animate !== undefined && { animate }) }]));

describe("viewTransitions", () => {
  it("wraps the commit of an animated batch in startViewTransition, naming what changed", async () => {
    mount({ transitions: { slide: "slide-in" } });
    edit("A2", "slide");
    // The tree is final, the DOM waits for the transition's update callback.
    expect(store.getNode("a")?.props?.text).toBe("A2");
    expect(screen.queryByText("A2")).toBeNull();
    expect(transitions).toHaveLength(1);
    const old = screen.getByText("A") as HTMLElement;
    expect(old.style.viewTransitionName).toBe("viewdat-0");
    expect(old.style.getPropertyValue("view-transition-class")).toBe("slide-in");
    expect(document.documentElement.dataset.viewdatTransition).toBe("slide");

    await act(async () => transitions[0]!.callback());
    const next = screen.getByText("A2") as HTMLElement;
    expect(next.style.viewTransitionName).toBe("viewdat-0"); // same name: the browser morphs old into new
    await act(async () => transitions[0]!.finish());
    expect(next.style.viewTransitionName).toBe("");
    expect(document.documentElement.dataset.viewdatTransition).toBeUndefined();
  });

  it("applies plain batches immediately", () => {
    mount();
    edit("A2");
    expect(screen.getByText("A2")).toBeTruthy();
    expect(transitions).toHaveLength(0);
  });

  it("skips (never queues) an animation while one is running", async () => {
    mount();
    edit("A2", true);
    await act(async () => transitions[0]!.callback());
    edit("A3", true); // the first transition has not finished
    expect(transitions).toHaveLength(1);
    expect(screen.getByText("A3")).toBeTruthy(); // rendered at once
    await act(async () => transitions[0]!.finish());
    edit("A4", true);
    expect(transitions).toHaveLength(2);
  });

  it("renders at once under prefers-reduced-motion", () => {
    reduce = true;
    mount();
    edit("A2", true);
    expect(transitions).toHaveLength(0);
    expect(screen.getByText("A2")).toBeTruthy();
  });

  it("renders at once without the View Transitions API", () => {
    delete (document as unknown as Record<string, unknown>).startViewTransition;
    mount();
    edit("A2", true);
    expect(screen.getByText("A2")).toBeTruthy();
  });

  it("still renders when startViewTransition throws", () => {
    (document as unknown as Record<string, unknown>).startViewTransition = () => {
      throw new Error("InvalidStateError");
    };
    mount();
    edit("A2", true);
    expect(screen.getByText("A2")).toBeTruthy();
    edit("A3", true); // and the failure doesn't leave it "running"
    expect(screen.getByText("A3")).toBeTruthy();
  });
});
