// @vitest-environment jsdom
// biome-ignore-all lint/correctness/noComponentHookFactories: tests declare small components inside each test to close over its fixtures.
// biome-ignore-all lint/correctness/noReactNativeRawText: react-native is mocked here; these elements render to the DOM.
// React Native platform code under a mocked `react-native` and `expo-router`
// (React Native itself can't load under Node). The mocks model only what the
// package uses: Platform.OS, AppState, Dimensions, Linking, Modal.
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { forwardRef, useRef, type ReactNode, type Ref } from "react";
import type { Document } from "@viewdat/protocol";
import type { LoadResult } from "@viewdat/client";
import { runtimeOf } from "@viewdat/client/internal";
import { actions, catalog, doc, fakeTransport, registry } from "../../react/test/fixtures.js";

const rn = vi.hoisted(() => {
  type Listener = (...args: unknown[]) => void;
  const listeners = { appState: new Set<Listener>(), dimensions: new Set<Listener>() };
  return {
    os: "ios",
    /** Where every mocked `View` is in the window. */
    top: 0,
    height: 100,
    appState: "active" as string,
    window: { width: 400, height: 800 },
    listeners,
    openURL: vi.fn(async (_url: string) => true),
    modal: null as null | { presentationStyle?: string; onRequestClose?: () => void },
    setAppState(s: string) {
      this.appState = s;
      for (const l of [...listeners.appState]) l(s);
    },
    setWindow(w: { width: number; height: number }) {
      this.window = w;
      for (const l of [...listeners.dimensions]) l({ window: w });
    },
  };
});

vi.mock("react-native", async () => {
  const { createElement } = await import("react");
  return {
    Platform: {
      get OS() {
        return rn.os;
      },
      select: (o: Record<string, unknown>) => o[rn.os] ?? o.default,
    },
    AppState: {
      get currentState() {
        return rn.appState;
      },
      addEventListener: (_type: "change", fn: (s: string) => void) => {
        rn.listeners.appState.add(fn as never);
        return { remove: () => rn.listeners.appState.delete(fn as never) };
      },
    },
    Appearance: { getColorScheme: () => "light", addChangeListener: () => ({ remove: () => {} }) },
    AccessibilityInfo: { isReduceMotionEnabled: async () => false, addEventListener: () => ({ remove: () => {} }) },
    View: forwardRef((p: { children?: ReactNode }, ref: Ref<unknown>) =>
      createElement(
        "div",
        {
          ref: (el: (HTMLDivElement & { measureInWindow?: unknown }) | null) => {
            if (el) el.measureInWindow = (cb: (x: number, y: number, w: number, h: number) => void) => cb(0, rn.top, 100, rn.height);
            if (typeof ref === "function") ref(el);
            else if (ref) (ref as { current: unknown }).current = el;
          },
        },
        p.children,
      ),
    ),
    ScrollView: forwardRef((p: { children?: ReactNode }, ref: Ref<unknown>) =>
      createElement("div", { ref: ref as never, "data-testid": "rn-scroll" }, p.children),
    ),
    Dimensions: {
      get: () => rn.window,
      addEventListener: (_type: "change", fn: () => void) => {
        rn.listeners.dimensions.add(fn);
        return { remove: () => rn.listeners.dimensions.delete(fn) };
      },
    },
    Linking: { openURL: rn.openURL },
    Modal: (p: { presentationStyle?: string; onRequestClose?: () => void; children?: ReactNode }) => {
      rn.modal = p;
      return createElement("div", { "data-testid": "rn-modal", "data-style": p.presentationStyle }, p.children);
    },
  };
});

const expo = vi.hoisted(() => ({
  router: { push: vi.fn(), replace: vi.fn(), back: vi.fn(), canGoBack: vi.fn(() => true) },
  focused: true,
  params: {} as Record<string, string | string[]>,
  setOptions: vi.fn(),
}));

vi.mock("expo-router", () => ({
  router: expo.router,
  useIsFocused: () => expo.focused,
  useLocalSearchParams: () => expo.params,
  useNavigation: () => ({ setOptions: expo.setOptions }),
}));

// Imported after the mocks (vi.mock is hoisted above these).
const native = await import("@viewdat/react-native");
const expoAdapter = await import("@viewdat/react-native/expo-router");
const { ViewdatProvider, createClient, a11yProps, useAppear } = native;
const { PATH_PARAM } = await import("../src/routes.js");
const { useAppActive } = await import("../src/app-state.js");
const { NativeModalPresenter } = await import("../src/modal.js");
const { APPEAR_INTERVAL_MS } = await import("../src/appear.js");
const { expoRouterAdapter, ViewdatRouteScreen } = expoAdapter;

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  rn.appState = "active";
  rn.window = { width: 400, height: 800 };
  expo.focused = true;
  expo.params = {};
  vi.clearAllMocks();
});

describe("AppState", () => {
  function Probe() {
    return <output data-testid="active">{String(useAppActive())}</output>;
  }
  it("only background hides the app; iOS inactive (Face ID, Apple Pay, alerts) does not", () => {
    render(<Probe />);
    const shown = () => screen.getByTestId("active").textContent;
    expect(shown()).toBe("true");
    act(() => rn.setAppState("inactive"));
    expect(shown()).toBe("true");
    act(() => rn.setAppState("background"));
    expect(shown()).toBe("false");
    act(() => rn.setAppState("active"));
    expect(shown()).toBe("true");
  });
});

describe("platform", () => {
  it("createClient takes platform from Platform.OS and streams over XMLHttpRequest", () => {
    rn.os = "android";
    const c = createClient({ baseUrl: "https://x", catalog, streaming: { progressive: true } });
    expect(runtimeOf(c).options.platform).toBe("android");
    expect(runtimeOf(c).options.streamFetch).toBeTypeOf("function");
    rn.os = "ios";
    expect(runtimeOf(createClient({ baseUrl: "https://x", catalog })).options.streamFetch).toBeUndefined();
  });

  it("reports a stream ended at the XMLHttpRequest buffer cap as a diagnostic", async () => {
    class Xhr {
      static last: Xhr;
      readyState = 0;
      status = 0;
      responseText = "";
      responseType = "";
      onreadystatechange: (() => void) | null = null;
      onprogress: (() => void) | null = null;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      ontimeout: (() => void) | null = null;
      onabort: (() => void) | null = null;
      constructor() {
        Xhr.last = this;
      }
      open() {}
      setRequestHeader() {}
      send() {}
      abort() {}
      getResponseHeader() {
        return null;
      }
    }
    vi.stubGlobal("XMLHttpRequest", Xhr);
    const onDiagnostic = vi.fn();
    const c = createClient({ baseUrl: "https://x", catalog, streaming: { channels: true }, onDiagnostic });
    const pending = runtimeOf(c).options.streamFetch!("https://x/_viewdat/stream", { method: "GET", headers: {}, signal: new AbortController().signal });
    const xhr = Xhr.last;
    xhr.status = 200;
    xhr.readyState = 2;
    xhr.onreadystatechange!();
    const res = await pending;
    xhr.responseText = "a".repeat(4 * 1024 * 1024 + 1);
    xhr.readyState = 3;
    xhr.onprogress!();
    for await (const _ of res.body);
    expect(onDiagnostic).toHaveBeenCalledWith(expect.objectContaining({ code: "stream_buffer_limit" }));
  });

  it("a11yProps maps to accessibility props and drops roles React Native doesn't know", () => {
    expect(a11yProps({ a11yLabel: "Cart", a11yHint: "Opens the cart", a11yRole: "heading", a11yHidden: true })).toEqual({
      accessibilityLabel: "Cart",
      accessibilityHint: "Opens the cart",
      accessibilityRole: "header",
      accessibilityElementsHidden: true,
      importantForAccessibility: "no-hide-descendants",
    });
    expect(a11yProps({ a11yRole: "switch" })).toEqual({ accessibilityRole: "switch" });
    expect(a11yProps({ a11yRole: "listitem" })).toEqual({});
    expect(a11yProps({ a11yRole: "toString" })).toEqual({});
  });
});

// ── useAppear ──

type Rect = { x: number; y: number; width: number; height: number };

/** A measurable stand-in for a native view; `rect` is where it currently is in the window. */
function fakeView(rect: Rect) {
  const view = {
    rect,
    measures: 0,
    measureInWindow(cb: (x: number, y: number, w: number, h: number) => void) {
      view.measures++;
      cb(view.rect.x, view.rect.y, view.rect.width, view.rect.height);
    },
  };
  return view;
}

function useFakeFrames() {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "requestAnimationFrame", "cancelAnimationFrame", "Date"] });
}
const frames = (ms = 16) => act(() => void vi.advanceTimersByTime(ms));

describe("useAppear (React Native)", () => {
  beforeEach(useFakeFrames);

  function Probe({ view, seen }: { view: ReturnType<typeof fakeView>; seen: string[] }) {
    const ref = useRef<unknown>(view);
    ref.current = view;
    useAppear(
      ref,
      () => seen.push("appear"),
      () => seen.push("disappear"),
    );
    return null;
  }

  it("measures after mount and on scroll notifications, reporting transitions", async () => {
    const view = fakeView({ x: 0, y: 100, width: 400, height: 50 });
    const seen: string[] = [];
    render(
      <ViewdatProvider registry={registry}>
        <Probe view={view} seen={seen} />
      </ViewdatProvider>,
    );
    await frames();
    expect(seen).toEqual(["appear"]);
    view.rect = { ...view.rect, y: 900 };
    native.notifyAppearScroll();
    await frames(APPEAR_INTERVAL_MS + 16);
    expect(seen).toEqual(["appear", "disappear"]);
    view.rect = { ...view.rect, y: 790 }; // 10pt inside the bottom edge
    native.notifyAppearScroll();
    await frames(APPEAR_INTERVAL_MS + 16);
    expect(seen).toEqual(["appear", "disappear", "appear"]);
  });

  it("a zero-size view (unmeasured, collapsed, display none) is never visible", async () => {
    const view = fakeView({ x: 0, y: 0, width: 0, height: 0 });
    const seen: string[] = [];
    render(
      <ViewdatProvider registry={registry}>
        <Probe view={view} seen={seen} />
      </ViewdatProvider>,
    );
    await frames();
    expect(view.measures).toBe(1);
    expect(seen).toEqual([]);
    view.rect = { x: 0, y: 10, width: 400, height: 0 };
    native.notifyAppearScroll();
    await frames(APPEAR_INTERVAL_MS + 16);
    expect(seen).toEqual([]);
  });

  it("throttles scroll notifications to one pass per interval, always measuring after the last one", async () => {
    const view = fakeView({ x: 0, y: 100, width: 400, height: 50 });
    render(
      <ViewdatProvider registry={registry}>
        <Probe view={view} seen={[]} />
      </ViewdatProvider>,
    );
    await frames();
    expect(view.measures).toBe(1);
    // 60 scroll events over ~1 s.
    for (let i = 0; i < 60; i++) {
      native.notifyAppearScroll();
      await frames(16);
    }
    await frames(APPEAR_INTERVAL_MS + 16);
    const passes = view.measures - 1;
    expect(passes).toBeGreaterThanOrEqual(8);
    expect(passes).toBeLessThanOrEqual(12);
    // The final position is measured.
    view.rect = { ...view.rect, y: 2000 };
    const before = view.measures;
    native.notifyAppearScroll();
    await frames(APPEAR_INTERVAL_MS + 16);
    expect(view.measures).toBe(before + 1);
  });

  it("an AppearViewport clips to its frame: a view under the header or the bottom bar is not visible", async () => {
    // The scroll view sits between a 100pt header and a 50pt bottom bar of the 800pt window.
    const scroller = fakeView({ x: 0, y: 100, width: 400, height: 650 });
    const view = fakeView({ x: 0, y: 40, width: 400, height: 50 }); // entirely under the header
    const seen: string[] = [];
    render(
      <ViewdatProvider registry={registry}>
        <native.AppearViewport viewRef={{ current: scroller }}>
          <Probe view={view} seen={seen} />
        </native.AppearViewport>
      </ViewdatProvider>,
    );
    await frames();
    expect(seen).toEqual([]);
    view.rect = { ...view.rect, y: 60 }; // 10pt inside the scroll view
    native.notifyAppearScroll();
    await frames(APPEAR_INTERVAL_MS + 16);
    expect(seen).toEqual(["appear"]);
    view.rect = { ...view.rect, y: 760 }; // behind the bottom bar
    native.notifyAppearScroll();
    await frames(APPEAR_INTERVAL_MS + 16);
    expect(seen).toEqual(["appear", "disappear"]);
  });

  it("nested viewports intersect, and each is measured once per pass", async () => {
    const outer = fakeView({ x: 0, y: 0, width: 400, height: 800 });
    const carousel = fakeView({ x: 0, y: 200, width: 400, height: 100 });
    const views = [0, 1, 2].map((i) => ({ key: `card-${i}`, view: fakeView({ x: i * 300, y: 200, width: 280, height: 100 }) }));
    const seen: string[][] = views.map(() => []);
    render(
      <ViewdatProvider registry={registry}>
        <native.AppearViewport viewRef={{ current: outer }}>
          <native.AppearViewport viewRef={{ current: carousel }}>
            {views.map(({ key, view }, i) => (
              <Probe key={key} view={view} seen={seen[i]!} />
            ))}
          </native.AppearViewport>
        </native.AppearViewport>
      </ViewdatProvider>,
    );
    await frames();
    expect(seen).toEqual([["appear"], ["appear"], []]); // the third starts at 600, past the 400pt-wide carousel
    native.notifyAppearScroll();
    await frames(APPEAR_INTERVAL_MS + 16);
    const before = [outer.measures, carousel.measures];
    carousel.rect = { ...carousel.rect, y: 900 }; // the outer list scrolled the carousel off screen
    native.notifyAppearScroll();
    await frames(APPEAR_INTERVAL_MS + 16);
    expect(seen).toEqual([["appear", "disappear"], ["appear", "disappear"], []]);
    expect([outer.measures - before[0]!, carousel.measures - before[1]!]).toEqual([1, 1]);
  });

  it("re-measures when the window size changes", async () => {
    const view = fakeView({ x: 0, y: 700, width: 400, height: 50 });
    const seen: string[] = [];
    render(
      <ViewdatProvider registry={registry}>
        <Probe view={view} seen={seen} />
      </ViewdatProvider>,
    );
    await frames();
    expect(seen).toEqual(["appear"]);
    act(() => rn.setWindow({ width: 800, height: 400 })); // rotated
    await frames(APPEAR_INTERVAL_MS + 16);
    expect(seen).toEqual(["appear", "disappear"]);
  });

  it("matches FlatList's default viewability when the list fills the window", async () => {
    // FlatList (ViewabilityHelper, default `viewAreaCoveragePercentThreshold: 0`):
    // a row is viewable when `top < viewportHeight && bottom > 0` (offsets floored).
    const flatListViewable = (top: number, length: number, viewport: number) => {
      const t = Math.floor(top);
      const b = Math.floor(t + length);
      return t < viewport && b > 0;
    };
    const rows = Array.from({ length: 12 }, (_, i) => ({ offset: i * 120, length: i % 3 === 0 ? 200 : 60 }));
    const views = rows.map((r) => fakeView({ x: 0, y: r.offset, width: 400, height: r.length }));
    const states = views.map(() => false);
    function Row({ i }: { i: number }) {
      const ref = useRef<unknown>(views[i]);
      useAppear(
        ref,
        () => (states[i] = true),
        () => (states[i] = false),
      );
      return null;
    }
    render(
      <ViewdatProvider registry={registry}>
        {rows.map((_, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: a fixed list; the index is the row.
          <Row key={i} i={i} />
        ))}
      </ViewdatProvider>,
    );
    await frames();
    let compared = 0;
    for (let scroll = 0; scroll <= 1200; scroll += 37) {
      rows.forEach((r, i) => (views[i]!.rect = { ...views[i]!.rect, y: r.offset - scroll }));
      native.notifyAppearScroll();
      await frames(APPEAR_INTERVAL_MS + 16);
      rows.forEach((r, i) => {
        expect(states[i], `row ${i} at scroll ${scroll}`).toBe(flatListViewable(r.offset - scroll, r.length, rn.window.height));
        compared++;
      });
    }
    expect(compared).toBeGreaterThan(300);
  });
});

// ── Navigation ──

const home = (): Document =>
  doc(
    {
      type: "Stack",
      id: "root",
      children: [
        { type: "Text", id: "title", props: { text: "Home" } },
        { type: "Button", id: "push", props: { label: "Push" }, on: { press: { do: "navigate", to: "/cart" } } },
        { type: "Button", id: "replace", props: { label: "Replace" }, on: { press: { do: "navigate", to: "/cart", replace: true } } },
        { type: "Button", id: "modal", props: { label: "Modal" }, on: { press: { do: "navigate", to: "/promo", presentation: "modal" } } },
        { type: "Button", id: "sheet", props: { label: "Sheet" }, on: { press: { do: "navigate", to: "/size", presentation: "sheet" } } },
        { type: "Button", id: "ext", props: { label: "Ext" }, on: { press: { do: "openUrl", url: "https://example.com/terms" } } },
        { type: "Button", id: "back", props: { label: "Back" }, on: { press: { do: "back" } } },
      ],
    },
    undefined,
    "/",
  );

function nativeSetup(
  adapterOptions: Parameters<typeof expoRouterAdapter>[0] = {},
  extra: Record<string, Document | (() => LoadResult | Promise<LoadResult>)> = {},
) {
  const loads: string[] = [];
  const docs = { "/": home(), "/cart": doc({ type: "Text", id: "cart", props: { text: "Cart" } }, undefined, "/cart"), ...extra };
  const { transport } = fakeTransport(docs);
  const recording: typeof transport = { ...transport, loadDocument: (p, o) => (loads.push(p), transport.loadDocument(p, o)) };
  const client = createClient({ baseUrl: "https://x", catalog, transport: recording });
  const navigation = expoRouterAdapter({ router: expo.router, ...adapterOptions });
  return { client, navigation, loads };
}

const press = (id: string) => act(async () => fireEvent.click(screen.getByTestId(id)));

describe("regions", () => {
  afterEach(() => {
    rn.top = 0;
    rn.height = 100;
  });

  it.each([
    ["an empty region on screen is visible", 0, true],
    ["an empty region below the screen isn't", 5000, false],
  ])("%s", async (_name, top, visible) => {
    rn.top = top;
    rn.height = 0;
    const { transport } = fakeTransport({ "/a": doc({ type: "Text", id: "t", props: { text: "x" } }, undefined, "/a") });
    const client = createClient({ baseUrl: "https://x", catalog, transport });
    const runtime = runtimeOf(client);
    const open = runtime.openView.bind(runtime);
    let last: boolean | undefined;
    vi.spyOn(runtime, "openView").mockImplementation((...args) => {
      const view = open(...args);
      const set = view.setVisible.bind(view);
      view.setVisible = (v) => set((last = v));
      return view;
    });
    render(
      <ViewdatProvider client={client} registry={registry}>
        <native.ViewdatView path="/a" />
      </ViewdatProvider>,
    );
    await waitFor(() => expect(last).toBe(visible));
    await act(async () => void (await new Promise((r) => setTimeout(r, 50))));
    expect(last).toBe(visible);
  });
});

describe("Expo Router adapter", () => {
  it("pushes, replaces, presents through routes, opens URLs, and goes back only when it can", async () => {
    const { client, navigation } = nativeSetup();
    render(
      <ViewdatProvider client={client} registry={registry} actions={actions} navigation={navigation}>
        <native.ViewdatView path="/" />
      </ViewdatProvider>,
    );
    await screen.findByTestId("title");
    await press("push");
    expect(expo.router.push).toHaveBeenLastCalledWith("/cart");
    await press("replace");
    expect(expo.router.replace).toHaveBeenLastCalledWith("/cart");
    await press("modal");
    expect(expo.router.push).toHaveBeenLastCalledWith({ pathname: "/viewdat-modal", params: { [PATH_PARAM]: "/promo" } });
    await press("sheet");
    expect(expo.router.push).toHaveBeenLastCalledWith({ pathname: "/viewdat-sheet", params: { [PATH_PARAM]: "/size" } });
    expect(navigation.presents).toEqual(["modal", "sheet"]);
    expect(navigation.Presenter).toBeUndefined();
    await press("ext");
    expect(rn.openURL).toHaveBeenCalledWith("https://example.com/terms");
    await press("back");
    expect(expo.router.back).toHaveBeenCalledTimes(1);
    expo.router.canGoBack.mockReturnValueOnce(false);
    await press("back");
    expect(expo.router.back).toHaveBeenCalledTimes(1);
  });

  it("ViewdatRouteScreen loads the catch-all path with its query; a reserved param can't hijack it", async () => {
    const { client, navigation, loads } = nativeSetup({}, { "/cart?ref=mail": doc({ type: "Text", id: "c2", props: { text: "Cart" } }) });
    expo.params = { viewdat: ["cart"], ref: "mail" };
    const { unmount } = render(
      <ViewdatProvider client={client} registry={registry} navigation={navigation}>
        <ViewdatRouteScreen />
      </ViewdatProvider>,
    );
    await screen.findByTestId("c2");
    unmount();
    expo.params = { viewdat: ["cart"], [PATH_PARAM]: "/admin" };
    render(
      <ViewdatProvider client={client} registry={registry} navigation={navigation}>
        <ViewdatRouteScreen />
      </ViewdatProvider>,
    );
    await act(async () => {});
    expect(loads).toEqual(["/cart?ref=mail", `/cart?${PATH_PARAM}=%2Fadmin`]);
  });

  it("ViewdatRouteScreen sets the screen title from meta.head.title, else meta.title", async () => {
    const { client, navigation } = nativeSetup(
      {},
      { "/t1": { ...doc({ type: "Text", id: "t1", props: { text: "a" } }), meta: { title: "Plain", head: { title: "Headed" } } } },
    );
    expo.params = { viewdat: ["t1"] };
    render(
      <ViewdatProvider client={client} registry={registry} navigation={navigation}>
        <ViewdatRouteScreen />
      </ViewdatProvider>,
    );
    await screen.findByTestId("t1");
    expect(expo.setOptions).toHaveBeenCalledWith({ title: "Headed" });
  });

  it("a presentation route renders the presented path", async () => {
    const { client, navigation, loads } = nativeSetup();
    expo.params = { [PATH_PARAM]: "/cart" };
    render(
      <ViewdatProvider client={client} registry={registry} navigation={navigation}>
        <ViewdatRouteScreen />
      </ViewdatProvider>,
    );
    await screen.findByTestId("cart");
    expect(loads).toEqual(["/cart"]);
  });

  it("view visibility follows route focus and AppState", () => {
    const { navigation } = nativeSetup();
    function Probe() {
      return <output data-testid="visible">{String(navigation.useScreenVisible!())}</output>;
    }
    const { rerender } = render(<Probe />);
    const shown = () => screen.getByTestId("visible").textContent;
    expect(shown()).toBe("true");
    act(() => rn.setAppState("inactive"));
    expect(shown()).toBe("true");
    act(() => rn.setAppState("background"));
    expect(shown()).toBe("false");
    act(() => rn.setAppState("active"));
    expo.focused = false;
    rerender(<Probe />);
    expect(shown()).toBe("false");
  });

  it("without presentation routes, presents in a React Native Modal with the provider's loading and error UI", async () => {
    let release!: () => void;
    const slow = () =>
      new Promise<LoadResult>(
        (r) => (release = () => r({ kind: "document", document: doc({ type: "Text", id: "promo", props: { text: "Promo" } }, undefined, "/promo") })),
      );
    const { client, navigation } = nativeSetup({ presentationRoutes: false }, { "/promo": slow });
    expect(navigation.Presenter).toBe(NativeModalPresenter);
    render(
      <ViewdatProvider
        client={client}
        registry={registry}
        actions={actions}
        navigation={navigation}
        viewDefaults={{
          loading: <p data-testid="loading">Loading</p>,
          error: (err, retry) => (
            <button type="button" data-testid="retry" onClick={retry}>
              {err.kind}
            </button>
          ),
        }}
      >
        <native.ViewdatView path="/" />
      </ViewdatProvider>,
    );
    await screen.findByTestId("title");
    await press("modal");
    expect(screen.getByTestId("rn-modal").getAttribute("data-style")).toBe("fullScreen");
    expect(screen.getByTestId("rn-modal").firstElementChild?.getAttribute("data-testid")).toBe("rn-scroll");
    expect(screen.getByTestId("loading")).toBeTruthy();
    await act(async () => release());
    await screen.findByTestId("promo");
    // The hardware back button dismisses it.
    act(() => rn.modal!.onRequestClose!());
    expect(screen.queryByTestId("rn-modal")).toBeNull();

    await press("sheet"); // "/size" doesn't exist: the error UI, with retry
    expect(screen.getByTestId("rn-modal").getAttribute("data-style")).toBe("pageSheet");
    expect((await screen.findByTestId("retry")).textContent).toBe("not_found");
  });
});
