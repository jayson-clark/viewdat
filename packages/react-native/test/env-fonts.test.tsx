// @vitest-environment jsdom
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";

const rn = vi.hoisted(() => {
  const dims = new Set<(e: { window: { width: number; height: number } }) => void>();
  const scheme = new Set<(e: { colorScheme: string }) => void>();
  const motion = new Set<(v: boolean) => void>();
  return { dims, scheme, motion };
});

vi.mock("react-native", async () => {
  const { createElement } = await import("react");
  return {
    Platform: { OS: "ios" },
    AppState: { currentState: "active", addEventListener: () => ({ remove: () => {} }) },
    Dimensions: {
      get: () => ({ width: 700, height: 900 }),
      addEventListener: (_: string, fn: never) => {
        rn.dims.add(fn);
        return { remove: () => rn.dims.delete(fn) };
      },
    },
    Appearance: {
      getColorScheme: () => "dark",
      addChangeListener: (fn: never) => {
        rn.scheme.add(fn);
        return { remove: () => rn.scheme.delete(fn) };
      },
    },
    AccessibilityInfo: {
      isReduceMotionEnabled: async () => true,
      addEventListener: (_: string, fn: never) => {
        rn.motion.add(fn);
        return { remove: () => rn.motion.delete(fn) };
      },
    },
    View: (p: { children?: ReactNode }) => createElement("div", null, p.children),
    ScrollView: (p: { children?: ReactNode }) => createElement("div", null, p.children),
  };
});

const { ViewdatProvider, createClient } = await import("@viewdat/react-native");
const { loadFonts } = await import("../src/platform.js");
const { catalog, fakeTransport, registry } = await import("../../react/test/fixtures.js");

afterEach(cleanup);

describe("environment", () => {
  it("feeds the window, Appearance and reduce motion into the client, and stops when the provider unmounts", async () => {
    const { transport } = fakeTransport({});
    const client = createClient({ baseUrl: "https://x", catalog, transport, breakpoints: { sm: 0, md: 600, lg: 900 } });
    const r = render(
      <ViewdatProvider client={client} registry={registry}>
        <span />
      </ViewdatProvider>,
    );
    expect(client.env.get()).toMatchObject({ breakpoint: "md", orientation: "portrait", colorScheme: "dark" });
    await waitFor(() => expect(client.env.get().reducedMotion).toBe(true));
    act(() => {
      for (const fn of rn.dims) fn({ window: { width: 1000, height: 400 } });
      for (const fn of rn.scheme) fn({ colorScheme: "light" });
    });
    expect(client.env.get()).toMatchObject({ breakpoint: "lg", orientation: "landscape", colorScheme: "light" });
    r.unmount();
    expect(rn.dims.size + rn.scheme.size + rn.motion.size).toBe(0);
  });
});

describe("loadFonts", () => {
  const fonts = { display: { family: "Fraunces", files: { "400": "https://c/a.woff2", "700": "https://c/b.woff2" } } };

  it("registers each file by family and weight with expo-font, once", () => {
    const loadAsync = vi.fn(async () => {});
    loadFonts(fonts, vi.fn(), { loadAsync });
    loadFonts(fonts, vi.fn(), { loadAsync });
    const names = loadAsync.mock.calls.map((c) => Object.keys((c as unknown as [Record<string, unknown>])[0])[0]);
    expect(names).toEqual(["Fraunces-400", "Fraunces", "Fraunces-700"]);
  });

  it("reports font_unsupported without expo-font", () => {
    const report = vi.fn();
    loadFonts({ x: { family: "Other", files: { "400": "https://c/o.woff2" } } }, report, undefined);
    expect(report.mock.calls[0]![0].code).toBe("font_unsupported");
  });
});
