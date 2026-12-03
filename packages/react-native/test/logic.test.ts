import { describe, expect, it } from "vitest";
// Only the platform-free module: React Native itself can't load under Node.
import { isExternalUrl } from "@viewdat/client/internal";
import { DEFAULT_PRESENTATION_ROUTES, PATH_PARAM, expoNavigation } from "../src/logic.js";

describe("Expo Router mapping", () => {
  const id = (to: string) => to;
  it("pushes and replaces paths", () => {
    expect(expoNavigation({ to: "/cart" }, id, DEFAULT_PRESENTATION_ROUTES)).toEqual({ method: "push", href: "/cart" });
    expect(expoNavigation({ to: "/cart", replace: true }, (to) => `/shop${to}`, DEFAULT_PRESENTATION_ROUTES)).toEqual({
      method: "replace",
      href: "/shop/cart",
    });
  });
  it("maps modal and sheet to presentation routes with the path as a param", () => {
    expect(expoNavigation({ to: "/promo", presentation: "modal" }, id, DEFAULT_PRESENTATION_ROUTES)).toEqual({
      method: "push",
      href: { pathname: "/viewdat-modal", params: { [PATH_PARAM]: "/promo" } },
    });
    expect(expoNavigation({ to: "/size", presentation: "sheet" }, id, { sheet: "/sheet" })).toEqual({
      method: "push",
      href: { pathname: "/sheet", params: { [PATH_PARAM]: "/size" } },
    });
  });
  it("falls back to push without a presentation route", () => {
    expect(expoNavigation({ to: "/size", presentation: "sheet" }, id, { modal: "/m" })).toEqual({ method: "push", href: "/size" });
    expect(expoNavigation({ to: "/size", presentation: "modal" }, id, false)).toEqual({ method: "push", href: "/size" });
  });
  it("detects external URLs", () => {
    expect(isExternalUrl("tel:+15551234")).toBe(true);
    expect(isExternalUrl("https://example.com")).toBe(true);
    expect(isExternalUrl("/cart")).toBe(false);
  });
});

import { viewdatPathFromParams } from "../src/logic.js";
describe("viewdatPathFromParams", () => {
  it("keeps the query string from search params", () => {
    expect(viewdatPathFromParams({ viewdat: ["welcome"], email: "a@b.c" })).toBe("/welcome?email=a%40b.c");
    expect(viewdatPathFromParams({ viewdat: ["products", "42"] })).toBe("/products/42");
    expect(viewdatPathFromParams({})).toBe("/");
    expect(viewdatPathFromParams({ viewdat: "search", tag: ["a", "b"] })).toBe("/search?tag=a&tag=b");
  });
  it("reads the presented path only on presentation routes", () => {
    expect(viewdatPathFromParams({ [PATH_PARAM]: "/size-guide?x=1" })).toBe("/size-guide?x=1");
    // `path` is an ordinary query parameter now.
    expect(viewdatPathFromParams({ viewdat: ["search"], path: "/admin" })).toBe("/search?path=%2Fadmin");
    // On the catch-all route the reserved name is an ordinary query parameter too: no hijack.
    expect(viewdatPathFromParams({ viewdat: ["welcome"], [PATH_PARAM]: "/admin" })).toBe(`/welcome?${PATH_PARAM}=%2Fadmin`);
    // Only app paths are presented.
    expect(viewdatPathFromParams({ [PATH_PARAM]: "//evil.example/x" })).toBe(`/?${PATH_PARAM}=%2F%2Fevil.example%2Fx`);
    expect(viewdatPathFromParams({ [PATH_PARAM]: "https://evil.example" })).toBe(`/?${PATH_PARAM}=https%3A%2F%2Fevil.example`);
  });
});
