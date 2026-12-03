import { describe, expect, it } from "vitest";
import { createApp, type Logger } from "@viewdat/server";
import { CorsPolicy } from "../src/cors.js";
import { shop } from "./shop.js";

const quiet: Logger = { warn: () => {}, error: () => {} };

describe("cors configuration", () => {
  const bad = (o: unknown) => () => new CorsPolicy(o as never);
  it("rejects what browsers never send or what is unsafe", () => {
    expect(bad({ origins: [] })).toThrow(/non-empty/);
    expect(bad({})).toThrow(/non-empty/);
    expect(bad({ origins: ["*"] })).toThrow(/isn't allowed/);
    expect(bad({ origins: ["null"] })).toThrow(/isn't allowed/);
    expect(bad({ origins: ["https://app.example.com/"] })).toThrow(/exact origin/);
    expect(bad({ origins: ["https://app.example.com/path"] })).toThrow(/exact origin/);
    expect(bad({ origins: ["app.example.com"] })).toThrow(/exact origin/);
    expect(bad({ origins: ["https://x:443"] })).toThrow(/default port/);
    expect(bad({ origins: ["http://x:80"] })).toThrow(/default port/);
    expect(bad({ origins: ["https://App.example.com"] })).toThrow(/lower-case/);
    expect(bad({ origins: ["https://app.example.com"], headers: ["bad header"] })).toThrow(/header name/);
    expect(() => createApp({ catalog: shop, cors: { origins: ["*"] } })).toThrow(/isn't allowed/);
  });
  it("accepts exact origins with explicit non-default ports", () => {
    expect(
      bad({ origins: ["https://app.example.com", "http://localhost:5173", "http://[::1]:3000", "https://x:80", "http://x:443"], headers: ["X-Tenant"] }),
    ).not.toThrow();
  });
});

describe("cors behavior", () => {
  const app = createApp({
    catalog: shop,
    logger: quiet,
    cors: { origins: ["https://app.example.com"], headers: ["X-Tenant"] },
    auth: () => {
      throw new Error("auth must not run for a preflight");
    },
  });
  app.view("/", () => ({ root: { type: "Stack", id: "root" } }));

  it("answers a preflight before routing and auth, with the fixed list plus the configured headers", async () => {
    const res = await app.fetch(
      new Request("http://x/anything", {
        method: "OPTIONS",
        headers: { Origin: "https://app.example.com", "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "X-Evil" },
      }),
    );
    expect(res.status).toBe(204);
    expect(await res.text()).toBe("");
    expect(res.headers.get("access-control-allow-origin")).toBe("https://app.example.com");
    expect(res.headers.get("access-control-allow-methods")).toBe("GET, HEAD, POST");
    expect(res.headers.get("access-control-allow-headers")).toBe(
      "Content-Type, Authorization, Viewdat-Protocol, Viewdat-Catalog, Viewdat-Platform, Viewdat-App-Version, Viewdat-Locale, Viewdat-Timezone, Viewdat-Idempotency-Key, If-None-Match, Last-Event-ID, X-Tenant",
    );
    expect(res.headers.get("access-control-max-age")).toBe("600");
    expect(res.headers.get("access-control-allow-credentials")).toBeNull();
    expect(res.headers.get("access-control-expose-headers")).toBeNull();
    expect(res.headers.get("vary")).toBe("Origin");
  });

  it("lets a disallowed or non-preflight OPTIONS fall through to the app's 405", async () => {
    for (const [headers, origin] of [
      [{ Origin: "https://evil.example.com", "Access-Control-Request-Method": "POST" }, null],
      [{ Origin: "https://app.example.com" }, "https://app.example.com"], // a listed origin's response still carries the allow header
      [{}, null],
    ] as const) {
      const res = await app.fetch(new Request("http://x/", { method: "OPTIONS", headers }));
      expect(res.status).toBe(405);
      expect(res.headers.get("allow")).toBe("GET, HEAD, POST");
      expect(res.headers.get("access-control-allow-origin")).toBe(origin);
      expect(res.headers.get("access-control-allow-methods")).toBeNull();
      expect(res.headers.get("vary")).toContain("Origin");
    }
  });

  it("adds Vary: Origin to the app's own Vary, and the allow headers to every status", async () => {
    const res = await app.fetch(new Request("http://x/", { headers: { Origin: "https://app.example.com", "Viewdat-Protocol": "1.0" } }));
    expect(res.headers.get("vary")).toMatch(/Accept.*Origin/);
    expect(res.headers.get("access-control-allow-origin")).toBe("https://app.example.com");
    expect(res.headers.get("access-control-expose-headers")).toBe("ETag, Viewdat-Protocol, Retry-After");
    expect(res.headers.get("access-control-allow-origin")).not.toBe("*");
  });
});
