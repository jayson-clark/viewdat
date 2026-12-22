// @vitest-environment jsdom
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("react-native", async () => (await import("./react-native.mock.js")).reactNative);

const { rn } = await import("./react-native.mock.js");
const { ViewdatProvider, createClient } = await import("@viewdat/react-native");
const { loadFonts } = await import("../src/platform.js");
const { catalog, fakeTransport, registry } = await import("../../react/test/fixtures.js");

afterEach(cleanup);

describe("environment", () => {
  it("feeds the window, Appearance and reduce motion into the client, and stops when the provider unmounts", async () => {
    Object.assign(rn, { window: { width: 700, height: 900 }, colorScheme: "dark", reduceMotion: true });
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
      rn.setWindow({ width: 1000, height: 400 });
      rn.setColorScheme("light");
    });
    expect(client.env.get()).toMatchObject({ breakpoint: "lg", orientation: "landscape", colorScheme: "light" });
    r.unmount();
    expect(rn.listeners.window.size + rn.listeners.colorScheme.size + rn.listeners.reduceMotion.size).toBe(0);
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
