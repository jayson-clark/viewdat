// @vitest-environment jsdom
// biome-ignore-all lint/correctness/noComponentHookFactories: tests declare small components inside each test to close over its fixtures.
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useMemo } from "react";
import { ViewStore } from "@viewdat/client/internal";
import { ViewdatEditorView } from "@viewdat/react/editor";
import { doc, registry } from "../../react/test/fixtures.js";

vi.mock("react-native", async () => (await import("./react-native.mock.js")).reactNative);

const { rn } = await import("./react-native.mock.js");
const { ViewdatProvider } = await import("@viewdat/react-native");
const animate = await import("@viewdat/react-native/animate");

afterEach(() => {
  cleanup();
  rn.reset();
  vi.clearAllMocks();
});

describe("layoutAnimations", () => {
  let store!: ViewStore;
  function App({ animator }: { animator: ReturnType<typeof animate.layoutAnimations> }) {
    store = useMemo(() => new ViewStore(doc({ type: "Stack", id: "root", children: [{ type: "Text", id: "a", props: { text: "A" } }] })), []);
    return (
      <ViewdatProvider registry={registry} animator={animator}>
        <ViewdatEditorView store={store} />
      </ViewdatProvider>
    );
  }
  const edit = (text: string, animateHint?: true | string) =>
    act(
      () =>
        void store.apply([
          { op: "replace", id: "a", node: { type: "Text", id: "a", props: { text } }, ...(animateHint !== undefined && { animate: animateHint }) },
        ]),
    );

  it("calls LayoutAnimation.configureNext before rendering an animated batch, with the named preset", async () => {
    const animator = animate.layoutAnimations({ presets: { pop: { duration: 99, update: { type: "linear" } } as never } });
    await act(async () => {});
    render(<App animator={animator} />);
    edit("plain");
    expect(rn.configureNext).not.toHaveBeenCalled();
    edit("B", "fade");
    expect(rn.configureNext).toHaveBeenCalledTimes(1);
    expect(rn.configureNext.mock.calls[0]![0]).toMatchObject({ create: { property: "opacity" } });
    expect(screen.getByText("B")).toBeTruthy();
    edit("C", "pop");
    expect(rn.configureNext.mock.calls[1]![0]).toMatchObject({ duration: 99 });
    edit("D", true);
    edit("E", "never-heard-of-it");
    edit("F", "constructor");
    expect(rn.configureNext).toHaveBeenCalledTimes(5);
    expect(rn.configureNext.mock.calls[4]![0]).toEqual(rn.configureNext.mock.calls[3]![0]); // the default, as for any unknown name
    expect(screen.getByText("F")).toBeTruthy();
  });

  it("is skipped under reduce motion, and follows changes to the setting", async () => {
    rn.reduceMotion = true;
    const animator = animate.layoutAnimations();
    await act(async () => {});
    render(<App animator={animator} />);
    edit("B", true);
    expect(rn.configureNext).not.toHaveBeenCalled();
    expect(screen.getByText("B")).toBeTruthy();
    act(() => rn.setReduceMotion(false));
    edit("C", true);
    expect(rn.configureNext).toHaveBeenCalledTimes(1);
  });

  it("enables the experimental flag on Android only", () => {
    animate.layoutAnimations();
    expect(rn.experimental).not.toHaveBeenCalled();
    rn.os = "android";
    animate.layoutAnimations();
    expect(rn.experimental).toHaveBeenCalledWith(true);
  });
});
