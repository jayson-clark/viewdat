// @vitest-environment jsdom
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { Document, Json } from "@viewdat/protocol";
import type { Diagnostic } from "@viewdat/client";
import { createClient } from "@viewdat/client";
import { parseAppMenu, useAppMenu, type AppMenu, type AppMenuRules } from "@viewdat/react";
import { CoreProvider as ViewdatProvider } from "@viewdat/react/internal";
import { catalog, fakeTransport, registry } from "./fixtures.js";

afterEach(cleanup);

const fallback: AppMenu = { kind: "tabs", items: [{ id: "home", path: "/home", label: "Home" }] };
const rules: AppMenuRules = { fallback, kinds: ["tabs", "drawer"], maxItems: 3, icons: ["home", "bag"] };

describe("parseAppMenu", () => {
  it("keeps what the rules allow, adds badges by item id, and names what it dropped", () => {
    const meta: Record<string, Json> = {
      menu: {
        kind: "tabs",
        initial: "/shop",
        items: [
          { id: "home", path: "/home", label: "Home", icon: "home" },
          { id: "shop", path: "/shop", label: "Shop", icon: "rocket" },
          { id: "bad", path: "https://evil.test", label: "X" },
          { id: "home", path: "/again", label: "Dup" },
          { id: "acct", path: "/account", label: "Account" },
          { id: "more", path: "/more", label: "More" },
        ],
      },
      badges: { shop: 2, acct: "", home: null },
    };
    const r = parseAppMenu(meta, rules);
    expect(r.menu).toEqual({
      kind: "tabs",
      initial: "/shop",
      items: [
        { id: "home", path: "/home", label: "Home", icon: "home" },
        { id: "shop", path: "/shop", label: "Shop", badge: 2 },
        { id: "acct", path: "/account", label: "Account" },
      ],
    });
    expect(r.ignored).toEqual(["menu.items[1].icon", "menu.items[2]", "menu.items[3]", "menu.items[5]"]);
  });

  it("is unusable (the app falls back) for a kind the app doesn't render or no usable item", () => {
    expect(parseAppMenu({ menu: { kind: "drawer", items: [{ id: "a", path: "/a", label: "A" }] } }, { fallback }).menu).toBeNull();
    expect(parseAppMenu({ menu: { kind: "tabs", items: [{ id: "a", path: "a", label: "A" }] } }, rules)).toEqual({
      menu: null,
      ignored: ["menu.items[0]", "menu.items"],
    });
    expect(parseAppMenu(undefined, rules)).toEqual({ menu: null, ignored: [] });
  });
});

function Shell() {
  const { menu, source } = useAppMenu("/app", rules);
  return <nav data-source={source}>{menu.items.map((i) => `${i.label}${i.badge ?? ""}`).join(" ")}</nav>;
}

describe("useAppMenu", () => {
  it("starts with the fallback, follows the view (refreshes included), and reports what it dropped", async () => {
    let n = 0;
    const manifest = (badge: number): Document => ({
      viewdat: "1.0",
      path: "/app",
      root: null,
      meta: {
        menu: {
          kind: "tabs",
          items: [
            { id: "home", path: "/home", label: "Home" },
            { id: "cart", path: "/cart", label: "Cart", icon: "cart" },
          ],
        },
        badges: { cart: badge },
      },
    });
    const { transport } = fakeTransport({ "/app": () => ({ kind: "document", document: manifest(++n), url: "/app" }) });
    const diagnostics: Diagnostic[] = [];
    const client = createClient({ baseUrl: "https://x", catalog, transport, onDiagnostic: (d) => diagnostics.push(d) });
    render(
      <ViewdatProvider client={client} registry={registry}>
        <Shell />
      </ViewdatProvider>,
    );
    expect(screen.getByRole("navigation").textContent).toBe("Home");
    await waitFor(() => expect(screen.getByRole("navigation").textContent).toBe("Home Cart1"));
    expect(screen.getByRole("navigation").dataset.source).toBe("server");
    act(() => client.refreshAll("test"));
    await waitFor(() => expect(screen.getByRole("navigation").textContent).toBe("Home Cart2"));
    const dropped = diagnostics.filter((d) => d.code === "menu_ignored");
    expect(dropped).toHaveLength(1); // the same drop isn't reported again after a refresh
    expect(dropped[0]!.detail).toEqual({ path: "/app", ignored: ["menu.items[1].icon"] });
  });
});
