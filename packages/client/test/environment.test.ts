import { describe, expect, it, vi } from "vitest";
import { resolve } from "@viewdat/client/internal";
import { catalog, json, setup } from "./fixtures.js";

describe("environment", () => {
  const sized = (breakpoints: Record<string, number>) =>
    setup(() => json(null), {
      breakpoints,
      catalog: {
        ...catalog,
        tokens: { breakpoint: { sm: 1, md: 1, lg: 1 } },
        breakpoints: ["sm", "md", "lg"],
        $defs: { "tokens.breakpoint": { enum: ["sm", "md", "lg"] } },
      },
    });

  it("setViewport derives breakpoint and orientation; keys notify on their own", () => {
    const { client } = sized({ sm: 0, md: 600 });
    const bp = vi.fn();
    const scheme = vi.fn();
    client.env.subscribe(bp, "breakpoint");
    client.env.subscribe(scheme, "colorScheme");
    client.env.setViewport({ width: 700, height: 500 });
    expect(client.env.get()).toEqual({ breakpoint: "md", orientation: "landscape" });
    client.env.setViewport({ width: 800, height: 500 });
    client.env.set({ reducedMotion: true });
    expect(bp).toHaveBeenCalledTimes(1);
    expect(scheme).not.toHaveBeenCalled();
    client.env.setViewport({ width: 300, height: 500 });
    expect(client.env.get()).toMatchObject({ breakpoint: "sm", orientation: "portrait" });
  });

  it("min compares positions in the catalog's breakpoint order", () => {
    const { client } = sized({ sm: 0, md: 600, lg: 1000 });
    const at = (width: number) => {
      client.env.setViewport({ width, height: 500 });
      return [
        resolve({ $env: "breakpoint", min: "md" }, () => undefined, client.env.get(), client.info.breakpoints),
        resolve({ $env: "breakpoint", min: "lg", not: true }, () => undefined, client.env.get(), client.info.breakpoints),
        resolve({ $env: "breakpoint", min: "xl" }, () => undefined, client.env.get(), client.info.breakpoints),
      ];
    };
    expect(at(300)).toEqual([false, true, null]);
    expect(at(700)).toEqual([true, true, null]);
    expect(at(1200)).toEqual([true, false, null]);
  });

  it("rejects breakpoint widths that aren't the catalog's, or don't increase in its order", () => {
    expect(() => sized({ sm: 0, md: 600, xl: 900 })).toThrow(/"xl" is not a breakpoint/);
    expect(() => sized({ sm: 0, md: 600, lg: 500 })).toThrow(/"lg" \(500px\) must be wider than "md"/);
  });
});
