import { describe, expect, it, vi } from "vitest";
import type { Op } from "@viewdat/protocol";
import type { ClientOptions, UrlAllowList } from "@viewdat/client";
import { createRuntime, isExternalUrl, isViewPath, urlMatches } from "@viewdat/client/internal";
import { cart, catalog, host, json, setup } from "./fixtures.js";

describe("URL allowlist", () => {
  const open = (options: Partial<ClientOptions> = {}, onEvent: Op[] = []) => {
    const { client, diagnostics } = setup((c) => json(c.method === "GET" ? cart() : { ops: onEvent }), options);
    const h = host();
    const s = client.openView("/cart", h);
    return { client, diagnostics, h, s };
  };

  it("allows https, mailto, and tel by default, and http on localhost outside production", async () => {
    const { client } = open();
    for (const u of ["https://example.com/x", "mailto:a@b.c", "tel:+15551234", "http://localhost:5173/x", "http://127.0.0.1/"])
      expect(client.allowsUrl(u), u).toBe(true);
    for (const u of [
      "javascript:alert(1)",
      " javascript:alert(1)",
      "java\tscript:alert(1)",
      "data:text/html,<script>",
      "http://example.com",
      "file:///etc/passwd",
      "vbscript:x",
    ]) {
      expect(client.allowsUrl(u), u).toBe(false);
    }
    // Relative and protocol-relative URLs resolve against baseUrl.
    expect(client.allowsUrl("/help")).toBe(true);
    expect(client.allowsUrl("//cdn.example.com/a")).toBe(true);
  });

  it("blocks openUrl and external navigate centrally, with url_blocked, failing the action", async () => {
    const { s, h, diagnostics } = open();
    await s.load();
    expect(await s.dispatch({ do: "openUrl", url: "javascript:alert(1)" })).toBe("failed");
    expect(await s.dispatch({ do: "navigate", to: "data:text/html,x" })).toBe("failed");
    expect(
      await s.dispatch({
        do: "sequence",
        actions: [
          { do: "openUrl", url: "javascript:x" },
          { do: "openUrl", url: "https://ok.test" },
        ],
      }),
    ).toBe("failed");
    expect(h.opened).toEqual([]);
    expect(h.navigated).toEqual([]);
    expect(diagnostics.filter((d) => d.code === "url_blocked")).toHaveLength(2);
    expect(diagnostics.some((d) => d.code === "action_failed")).toBe(false);
    // In-app paths and allowed URLs go through.
    expect(await s.dispatch({ do: "navigate", to: "/products/1" })).toBe("ok");
    expect(await s.dispatch({ do: "openUrl", url: "mailto:x@y.z" })).toBe("ok");
    expect(h.navigated).toEqual(["/products/1"]);
    expect(h.opened).toEqual(["mailto:x@y.z"]);
  });

  it("hands the host a relative URL resolved against baseUrl, as it was checked, and an absolute one as given", async () => {
    const { s, h } = open({ baseUrl: "https://api.test/v1/ui" });
    await s.load();
    const urls = ["/help?q=1#a", "help", "?q=1", "//cdn.example.com/a", " /help ", "https://Example.com", "https:example.com/a", "MAILTO:x@y.z"];
    const opened = async () => {
      h.opened.length = 0;
      for (const url of urls) expect(await s.dispatch({ do: "openUrl", url }), url).toBe("ok");
      return [...h.opened];
    };
    const expected = [
      "https://api.test/help?q=1#a",
      "https://api.test/v1/help",
      "https://api.test/v1/ui?q=1",
      "https://cdn.example.com/a",
      "https://api.test/help",
      ...urls.slice(5),
    ];
    expect(await opened()).toEqual(expected);
    /** React Native's own `URL`: it keeps the string as it is, and appends any URL to the whole base. */
    class NativeURL {
      readonly href: string;
      constructor(url: string, base?: string | NativeURL) {
        this.href = base ? `${typeof base === "string" ? base : base.href}/${url}` : url;
      }
      get protocol() {
        return `${/^([a-zA-Z][a-zA-Z\d+\-.]*):/.exec(this.href)?.[1] ?? ""}:`;
      }
    }
    vi.stubGlobal("URL", NativeURL);
    try {
      expect(await opened()).toEqual(expected);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("rejects navigate to an external URL, dispatched here and run by a server (in-app only)", async () => {
    const { h, s, diagnostics } = open({}, [{ op: "run", action: { do: "navigate", to: "javascript:alert(1)" } }]);
    await s.load();
    await s.dispatch({ do: "server", event: "x" });
    expect(h.navigated).toEqual([]);
    expect(diagnostics.map((d) => d.code)).toContain("invalid_action");
    const local = open();
    await local.s.load();
    expect(await local.s.dispatch({ do: "navigate", to: "//evil.test" })).toBe("failed");
    expect(local.diagnostics.map((d) => d.code)).toContain("invalid_action");
    expect(local.h.navigated).toEqual([]);
  });

  it("takes a list of schemes and URL prefixes, or a function", () => {
    const list = open({ allowUrls: ["https://docs.example.com/guide", "myapp:"] }).client;
    expect(list.allowsUrl("https://docs.example.com/guide/a")).toBe(true);
    expect(list.allowsUrl("https://docs.example.com/guide")).toBe(true);
    expect(list.allowsUrl("https://docs.example.com/guidebook")).toBe(false);
    expect(list.allowsUrl("https://docs.example.com.evil.test/guide/a")).toBe(false);
    expect(list.allowsUrl("myapp://open")).toBe(true);
    expect(list.allowsUrl("https://example.com")).toBe(false);
    const fn = open({ allowUrls: (u) => u.hostname.endsWith(".example.com") }).client;
    expect(fn.allowsUrl("https://a.example.com")).toBe(true);
    expect(fn.allowsUrl("https://example.org")).toBe(false);
  });

  it("refuses a scheme URL that fails to parse instead of resolving it against baseUrl (RN URL polyfill)", () => {
    const RealURL = globalThis.URL;
    class ThrowingURL extends RealURL {
      constructor(u: string | URL, b?: string | URL) {
        if (typeof u === "string" && /^javascript:/i.test(u)) throw new TypeError("Invalid URL");
        super(u, b);
      }
    }
    vi.stubGlobal("URL", ThrowingURL);
    try {
      const { client } = open();
      expect(client.allowsUrl("javascript:void(0)#x")).toBe(false);
      expect(client.allowsUrl(" JavaScript:void(0)")).toBe(false);
      expect(client.allowsUrl("/help")).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  describe("React Native's URL", () => {
    /** The getters of React Native's own `URL` (Libraries/Blob/URL.js), which keeps the string as it is. */
    class NativeURL {
      constructor(readonly href: string) {
        if (!/^[a-z][a-z0-9+.-]*:/i.test(href)) throw new TypeError("Invalid URL");
      }
      get protocol() {
        return `${/^([a-zA-Z][a-zA-Z\d+\-.]*):/.exec(this.href)?.[1] ?? ""}:`;
      }
      get hostname() {
        return /^https?:\/\/(?:[^@]+@)?([^:/?#]+)/.exec(this.href)?.[1] ?? "";
      }
      get port() {
        return /:(\d+)(?=[/?#]|$)/.exec(this.href)?.[1] ?? "";
      }
      get pathname() {
        return /https?:\/\/[^/]+(\/[^?#]*)?/.exec(this.href)?.[1] || "/";
      }
    }
    const matches = (raw: string, allow: UrlAllowList) =>
      [URL, NativeURL].map((U) => {
        vi.stubGlobal("URL", U);
        try {
          return urlMatches(new URL(raw), allow);
        } finally {
          vi.unstubAllGlobals();
        }
      });

    it("can't be made to read another host, port or path than the browser that opens the URL", () => {
      const site = ["https://www.example.com/docs", "https://api.example.com:8443"];
      for (const u of [
        "https://evil.test/@www.example.com/docs",
        "https://evil.test/docs?@www.example.com/docs",
        "https://evil.test#@www.example.com/docs",
        "https://evil.test\\@www.example.com/docs",
        "https://www.example.com@evil.test/docs",
        "https://www.example.com:x@evil.test/docs",
        "https://www.example.com/docs/../admin",
        "https://www.example.com/docs/%2e%2E/admin",
        "https://www.example.com?/docs",
        "https://api.example.com/x:8443",
        "http://www.example.com/docs",
      ]) {
        expect(matches(u, site), u).toEqual([false, false]);
      }
      const byHost = (u: URL) => u.hostname === "www.example.com" || u.hostname.endsWith(".example.com");
      for (const u of ["https://evil.test/@www.example.com/", "https://evil.test\\@www.example.com/", "https://evil.test?@a.example.com"])
        expect(matches(u, byHost), u).toEqual([false, false]);
      expect(matches("https://www.example.com?/docs/", (u) => u.pathname.startsWith("/docs/"))).toEqual([false, false]);
    });

    it("still allows what the list names", () => {
      const allow = ["https://www.example.com/docs", "https://api.example.com:8443", "myapp:", "other://settings/a"];
      for (const u of [
        "https://www.example.com/docs",
        "https://WWW.example.com:443/docs/a?next=/../x#@y",
        "https://api.example.com:8443",
        "https://api.example.com:8443/a@b",
        "myapp://open",
        "other://settings/a/b",
      ]) {
        expect(matches(u, allow), u).toEqual([true, true]);
      }
      expect(matches("other://elsewhere/a", allow)).toEqual([false, false]);
      expect(matches("https://www.example.com/a", (u) => u.hostname === "www.example.com")).toEqual([true, true]);
      expect(matches("https://www.example.com", (u) => u.hostname === "www.example.com")).toEqual([true, true]);
      expect(matches("mailto:a@b.test", (u) => u.protocol === "mailto:")).toEqual([true, true]);
    });
  });

  it("isViewPath refuses what browsers read as another host", () => {
    for (const p of ["/", "/a?b=//c", "/a//b", "/a\\b"]) expect(isViewPath(p), p).toBe(true);
    for (const p of ["//x", "/\\x", "/\t/x", "/\n\\x", "/a\u0000", "", "a", 1]) expect(isViewPath(p), String(p)).toBe(false);
  });

  it("with no baseUrl, a path never names another server", async () => {
    for (const baseUrl of ["", "/"]) {
      const t = createRuntime({ baseUrl, catalog }).transport as unknown as { url(path: string): string };
      expect(t.url("/a")).toBe("/a");
      for (const p of ["//evil.test/x", "/\\evil.test/x", "/\t/evil.test/x"]) {
        const u = new URL(t.url(p), "https://shop.test/page");
        expect([u.origin, u.pathname], p).toEqual(["https://shop.test", "//evil.test/x"]);
      }
    }
  });

  it("isExternalUrl matches what navigation adapters open externally", () => {
    for (const u of ["https://x", "mailto:a", "//host/x", "\\\\host", " javascript:x", "\tjavascript:x"]) expect(isExternalUrl(u), u).toBe(true);
    for (const u of ["/a", "a/b", "?q=1", "#top"]) expect(isExternalUrl(u), u).toBe(false);
  });
});
