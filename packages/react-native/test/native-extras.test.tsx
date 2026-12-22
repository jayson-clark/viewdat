// @vitest-environment jsdom
// biome-ignore-all lint/correctness/noComponentHookFactories: tests declare small components inside each test to close over its fixtures.
// biome-ignore-all lint/correctness/noReactNativeRawText: react-native is mocked here; these elements render to the DOM.
// Layout animations, the React Navigation adapter and expo/fetch streaming under mocked `react-native`,
// `@react-navigation/native` and `expo/fetch`.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useMemo, type ReactNode } from "react";
import { ViewStore, runtimeOf } from "@viewdat/client/internal";
import { ViewdatEditorView } from "@viewdat/react/editor";
import { actions, catalog, doc, fakeTransport, registry } from "../../react/test/fixtures.js";

const rn = vi.hoisted(() => {
  type Listener = (...args: never[]) => void;
  return {
    os: "ios",
    appState: "active" as string,
    reduceMotion: false,
    listeners: { appState: new Set<Listener>(), reduceMotion: new Set<Listener>() },
    configureNext: vi.fn(),
    experimental: vi.fn(),
    openURL: vi.fn(async (_url: string) => true),
  };
});

vi.mock("react-native", async () => {
  const { createElement } = await import("react");
  return {
    Platform: {
      get OS() {
        return rn.os;
      },
    },
    AppState: {
      get currentState() {
        return rn.appState;
      },
      addEventListener: (_t: "change", fn: never) => {
        rn.listeners.appState.add(fn);
        return { remove: () => rn.listeners.appState.delete(fn) };
      },
    },
    AccessibilityInfo: {
      isReduceMotionEnabled: async () => rn.reduceMotion,
      addEventListener: (_t: string, fn: never) => {
        rn.listeners.reduceMotion.add(fn);
        return { remove: () => rn.listeners.reduceMotion.delete(fn) };
      },
    },
    LayoutAnimation: {
      configureNext: rn.configureNext,
      Types: { easeInEaseOut: "easeInEaseOut", spring: "spring", linear: "linear" },
      Properties: { opacity: "opacity", scaleXY: "scaleXY" },
    },
    UIManager: {
      get setLayoutAnimationEnabledExperimental() {
        return rn.os === "android" ? rn.experimental : undefined;
      },
    },
    Appearance: { getColorScheme: () => "light", addChangeListener: () => ({ remove: () => {} }) },
    View: (p: { children?: ReactNode }) => createElement("div", null, p.children),
    ScrollView: (p: { children?: ReactNode }) => createElement("div", { "data-testid": "rn-scroll" }, p.children),
    Dimensions: { get: () => ({ width: 400, height: 800 }), addEventListener: () => ({ remove: () => {} }) },
    Linking: { openURL: rn.openURL },
    Modal: (p: { children?: ReactNode }) => createElement("div", { "data-testid": "rn-modal" }, p.children),
  };
});

const nav = vi.hoisted(() => ({
  dispatch: vi.fn(),
  goBack: vi.fn(),
  canGoBack: vi.fn(() => true),
  focused: true,
  setOptions: vi.fn(),
  params: {} as Record<string, unknown>,
}));
vi.mock("@react-navigation/native", () => ({
  StackActions: {
    push: (name: string, params?: object) => ({ type: "PUSH", payload: { name, params } }),
    replace: (name: string, params?: object) => ({ type: "REPLACE", payload: { name, params } }),
  },
  useNavigation: () => ({ dispatch: nav.dispatch, goBack: nav.goBack, canGoBack: nav.canGoBack, setOptions: nav.setOptions }),
  useIsFocused: () => nav.focused,
  useRoute: () => ({ params: nav.params }),
}));

const expoFetchMock = vi.hoisted(() => ({ fetch: vi.fn() as ReturnType<typeof vi.fn> | undefined }));
vi.mock("../src/expo-fetch.js", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../src/expo-fetch.js")>();
  return { ...orig, expoFetch: () => expoFetchMock.fetch, expoFetchStream: (f = expoFetchMock.fetch) => orig.expoFetchStream(f as never) };
});

const native = await import("@viewdat/react-native");
const { PATH_PARAM } = await import("../src/routes.js");
const { NativeModalPresenter } = await import("../src/modal.js");
const animate = await import("@viewdat/react-native/animate");
const rnav = await import("@viewdat/react-native/react-navigation");
const { ViewdatProvider, createClient } = native;

afterEach(cleanup);
beforeEach(() => {
  rn.os = "ios";
  rn.appState = "active";
  rn.reduceMotion = false;
  rn.configureNext.mockClear();
  rn.experimental.mockClear();
  nav.dispatch.mockClear();
  nav.goBack.mockClear();
  nav.canGoBack.mockReturnValue(true);
  nav.focused = true;
  nav.params = {};
  rn.openURL.mockClear();
  expoFetchMock.fetch = vi.fn();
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
    expect(rn.configureNext).toHaveBeenCalledTimes(4);
    expect(screen.getByText("E")).toBeTruthy();
  });

  it("is skipped under reduce motion, and follows changes to the setting", async () => {
    rn.reduceMotion = true;
    const animator = animate.layoutAnimations();
    await act(async () => {});
    render(<App animator={animator} />);
    edit("B", true);
    expect(rn.configureNext).not.toHaveBeenCalled();
    expect(screen.getByText("B")).toBeTruthy();
    act(() => {
      for (const l of rn.listeners.reduceMotion) (l as (v: boolean) => void)(false);
    });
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

describe("React Navigation adapter", () => {
  const press = (label: string) => fireEvent.click(screen.getByText(label));
  const viewDoc = () =>
    doc(
      {
        type: "Stack",
        id: "root",
        children: [
          { type: "Button", id: "push", props: { label: "Push" }, on: { press: { do: "navigate", to: "/details?id=1" } } },
          { type: "Button", id: "replace", props: { label: "Replace" }, on: { press: { do: "navigate", to: "/other", replace: true } } },
          { type: "Button", id: "modal", props: { label: "Modal" }, on: { press: { do: "navigate", to: "/m", presentation: "modal" } } },
          { type: "Button", id: "sheet", props: { label: "Sheet" }, on: { press: { do: "navigate", to: "/s", presentation: "sheet" } } },
          { type: "Button", id: "ext", props: { label: "Ext" }, on: { press: { do: "openUrl", url: "https://example.com/x" } } },
          { type: "Button", id: "bad", props: { label: "Bad" }, on: { press: { do: "openUrl", url: "javascript:alert(1)" } } },
          { type: "Button", id: "back", props: { label: "Back" }, on: { press: { do: "back" } } },
        ],
      },
      undefined,
      "/cart",
    );

  function mount(options?: Parameters<typeof rnav.useReactNavigationAdapter>[0]) {
    const { transport } = fakeTransport({ "/cart": viewDoc() });
    const client = createClient({ baseUrl: "https://x", catalog, transport, onDiagnostic: () => {} });
    function Root() {
      const navigation = rnav.useReactNavigationAdapter(options);
      return (
        <ViewdatProvider client={client} registry={registry} actions={actions} navigation={navigation}>
          <native.ViewdatView path="/cart" />
        </ViewdatProvider>
      );
    }
    return render(<Root />);
  }

  it("maps navigate, replace, presentation and back onto stack actions", async () => {
    mount();
    await screen.findByText("Push");
    press("Push");
    expect(nav.dispatch).toHaveBeenLastCalledWith({ type: "PUSH", payload: { name: "Viewdat", params: { [PATH_PARAM]: "/details?id=1" } } });
    press("Replace");
    expect(nav.dispatch).toHaveBeenLastCalledWith({ type: "REPLACE", payload: { name: "Viewdat", params: { [PATH_PARAM]: "/other" } } });
    press("Modal");
    expect(nav.dispatch).toHaveBeenLastCalledWith({ type: "PUSH", payload: { name: "ViewdatModal", params: { [PATH_PARAM]: "/m" } } });
    press("Sheet");
    expect(nav.dispatch).toHaveBeenLastCalledWith({ type: "PUSH", payload: { name: "ViewdatSheet", params: { [PATH_PARAM]: "/s" } } });
    press("Back");
    expect(nav.goBack).toHaveBeenCalledTimes(1);
    nav.canGoBack.mockReturnValue(false);
    press("Back");
    expect(nav.goBack).toHaveBeenCalledTimes(1);
  });

  it("opens allowed external URLs with Linking and blocks the rest", async () => {
    mount();
    await screen.findByText("Ext");
    press("Ext");
    expect(rn.openURL).toHaveBeenCalledWith("https://example.com/x");
    press("Bad");
    expect(rn.openURL).toHaveBeenCalledTimes(1);
    expect(nav.dispatch).not.toHaveBeenCalled();
  });

  it("maps paths to your own routes, and can present with Modal instead of routes", async () => {
    const adapter = rnav.reactNavigationAdapter(
      { dispatch: nav.dispatch, goBack: nav.goBack, canGoBack: nav.canGoBack },
      { route: (to) => (to === "/settings" ? { name: "Settings" } : undefined), presentationRoutes: false },
    );
    adapter.navigate({ to: "/settings" });
    expect(nav.dispatch).toHaveBeenLastCalledWith({ type: "PUSH", payload: { name: "Settings", params: undefined } });
    expect(adapter.presents).toBeUndefined();
    expect(adapter.Presenter).toBe(NativeModalPresenter);
    expect(rnav.reactNavigationAdapter({ dispatch: nav.dispatch, goBack: nav.goBack, canGoBack: nav.canGoBack }).presents).toEqual(["modal", "sheet"]);
  });

  it("is visible while the route is focused and the app is in the foreground", async () => {
    const seen: boolean[] = [];
    const adapter = rnav.reactNavigationAdapter({ dispatch: nav.dispatch, goBack: nav.goBack, canGoBack: nav.canGoBack });
    function Probe() {
      seen.push(adapter.useScreenVisible!());
      return null;
    }
    const r = render(<Probe />);
    nav.focused = false;
    r.rerender(<Probe />);
    nav.focused = true;
    r.rerender(<Probe />);
    rn.appState = "background";
    act(() => {
      for (const l of rn.listeners.appState) (l as (s: string) => void)("background");
    });
    expect(seen.slice(0, 3)).toEqual([true, false, true]);
    expect(seen.at(-1)).toBe(false);
  });

  it("ViewdatRouteScreen renders the view named by the route's path param", async () => {
    nav.params = { [PATH_PARAM]: "/cart" };
    const { transport } = fakeTransport({ "/cart": viewDoc() });
    const client = createClient({ baseUrl: "https://x", catalog, transport });
    render(
      <ViewdatProvider client={client} registry={registry}>
        <rnav.ViewdatRouteScreen />
      </ViewdatProvider>,
    );
    expect(await screen.findByText("Push")).toBeTruthy();
  });

  it("ViewdatStack registers the view, modal and formSheet routes next to yours", () => {
    const rendered: { kind: string; props: Record<string, unknown> }[] = [];
    const Stack = {
      Navigator: (p: Record<string, unknown> & { children?: ReactNode }) => {
        rendered.push({ kind: "Navigator", props: { initialRouteName: p.initialRouteName } });
        return <>{p.children}</>;
      },
      Screen: (p: Record<string, unknown>) => {
        rendered.push({ kind: "Screen", props: { name: p.name } });
        return null;
      },
      Group: (p: Record<string, unknown> & { children?: ReactNode }) => {
        rendered.push({ kind: "Group", props: { presentation: (p.screenOptions as { presentation: string }).presentation } });
        return <>{p.children}</>;
      },
    };
    render(
      <rnav.ViewdatStack Stack={Stack} initialRouteName="Home">
        <Stack.Screen name="Home" />
      </rnav.ViewdatStack>,
    );
    expect(rendered).toEqual([
      { kind: "Navigator", props: { initialRouteName: "Home" } },
      { kind: "Screen", props: { name: "Home" } },
      { kind: "Screen", props: { name: "Viewdat" } },
      { kind: "Group", props: { presentation: "modal" } },
      { kind: "Screen", props: { name: "ViewdatModal" } },
      { kind: "Group", props: { presentation: "formSheet" } },
      { kind: "Screen", props: { name: "ViewdatSheet" } },
    ]);
  });
});

describe("expo/fetch streaming", () => {
  it("uses expo's fetch for streaming bodies when it is available", async () => {
    const encoder = new TextEncoder();
    expoFetchMock.fetch!.mockResolvedValue(
      new Response(new ReadableStream({ start: (c) => (c.enqueue(encoder.encode("line 1\nline 2\n")), c.close()) }), {
        status: 200,
        headers: { "content-type": "application/x-ndjson" },
      }),
    );
    const client = createClient({ baseUrl: "https://x", catalog, streaming: { progressive: true } });
    const streamFetch = runtimeOf(client).options.streamFetch!;
    expect(streamFetch).toBeTypeOf("function");
    const res = await streamFetch("https://x/a", { method: "GET", headers: { A: "b" }, signal: new AbortController().signal });
    let text = "";
    for await (const chunk of res.body) text += chunk;
    expect(text).toBe("line 1\nline 2\n");
    expect(expoFetchMock.fetch).toHaveBeenCalledWith("https://x/a", expect.objectContaining({ method: "GET", headers: { A: "b" } }));
  });

  it("falls back to XMLHttpRequest without it, and an explicit streamFetch wins", () => {
    expoFetchMock.fetch = undefined;
    const fallback = runtimeOf(createClient({ baseUrl: "https://x", catalog, streaming: { progressive: true } })).options.streamFetch;
    expect(fallback).toBeTypeOf("function");
    expect(String(fallback)).not.toContain("expoFetch");
    expoFetchMock.fetch = vi.fn();
    const mine = vi.fn();
    expect(runtimeOf(createClient({ baseUrl: "https://x", catalog, streaming: { progressive: true }, streamFetch: mine })).options.streamFetch).toBe(mine);
    expect(expoFetchMock.fetch).not.toHaveBeenCalled();
  });

  it("leaves non-streaming clients alone", () => {
    expect(runtimeOf(createClient({ baseUrl: "https://x", catalog })).options.streamFetch).toBeUndefined();
  });
});
