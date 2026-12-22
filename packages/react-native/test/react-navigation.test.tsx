// @vitest-environment jsdom
// biome-ignore-all lint/correctness/noComponentHookFactories: tests declare small components inside each test to close over its fixtures.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import { actions, catalog, doc, fakeTransport, registry } from "../../react/test/fixtures.js";

vi.mock("react-native", async () => (await import("./react-native.mock.js")).reactNative);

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

const { rn } = await import("./react-native.mock.js");
const { ViewdatProvider, ViewdatView, createClient } = await import("@viewdat/react-native");
const { PATH_PARAM } = await import("../src/routes.js");
const { NativeModalPresenter } = await import("../src/modal.js");
const rnav = await import("@viewdat/react-native/react-navigation");

afterEach(() => {
  cleanup();
  rn.reset();
  vi.clearAllMocks();
  nav.canGoBack.mockReturnValue(true);
  nav.focused = true;
  nav.params = {};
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
          <ViewdatView path="/cart" />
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
    act(() => rn.setAppState("background"));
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
