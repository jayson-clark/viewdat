/** @jsxImportSource @viewdat/server */
import { describe, expect, it } from "vitest";
import { components, createApp } from "@viewdat/server";
import { logs } from "./helpers.js";
import { shop } from "./shop.js";

const { Stack, Text } = components(shop);

describe("user identity", () => {
  const body = () => ({
    root: (
      <Stack id="r">
        <Text text="x" />
      </Stack>
    ),
  });
  const tag = async (app: ReturnType<typeof createApp<typeof shop, any>>, auth: string) =>
    (await app.fetch(new Request("http://x/u", { headers: { Authorization: auth } }))).headers.get("etag");

  it("uses id, then sub, then a string or integer user", async () => {
    for (const make of [
      (a: string) => ({ id: a, iat: Math.random() }),
      (a: string) => ({ sub: a, iat: Math.random() }),
      (a: string) => a,
      (a: string) => a.length,
    ]) {
      const app = createApp({ catalog: shop, mode: "production", logger: logs().logger, auth: (r) => make(r.headers.get("authorization")!) });
      app.view("/u", { version: () => "v", varies: ["user"], render: body });
      // Stable per user despite changing claims (iat), distinct across users.
      expect(await tag(app, "alice")).toBe(await tag(app, "alice"));
      if (typeof make("x") !== "number") expect(await tag(app, "alice")).not.toBe(await tag(app, "bob"));
    }
  });

  it("uses the identity option when given", async () => {
    const app = createApp({
      catalog: shop,
      mode: "production",
      logger: logs().logger,
      auth: (r) => ({ email: r.headers.get("authorization")! }),
      identity: (u) => u.email,
    });
    app.view("/u", { version: () => "v", varies: ["user"], render: body });
    expect(await tag(app, "a@x")).not.toBe(await tag(app, "b@x"));
  });

  it("fails with 500 internal and logs a configuration error naming `identity` when nothing identifies the user, in every mode", async () => {
    for (const mode of ["development", "production"] as const) {
      const { app, lines } = (() => {
        const l = logs();
        const app = createApp({ catalog: shop, mode, logger: l.logger, auth: () => ({ name: "no id" }) });
        app.view("/u", { version: () => "v", varies: ["user"], render: body });
        return { app, lines: l.lines };
      })();
      const res = await app.fetch(new Request("http://x/u"));
      expect(res.status).toBe(500);
      expect((await res.json()).error.code).toBe("internal");
      expect(lines.some((l) => l.includes("configuration error") && l.includes("identity"))).toBe(true);
    }
  });

  it("treats an empty-string id as no id: it falls through to sub, then to the configuration error", async () => {
    const mk = (user: unknown) => createApp({ catalog: shop, mode: "production", logger: logs().logger, auth: (() => user) as () => any });
    const a = mk({ id: "", sub: "s1" });
    a.view("/u", { version: () => "v", varies: ["user"], render: body });
    const b = mk({ id: "", sub: "s2" });
    b.view("/u", { version: () => "v", varies: ["user"], render: body });
    expect(await tag(a, "x")).not.toBe(await tag(b, "x"));
    for (const user of [{ id: "" }, "", { id: true, sub: {} }, { id: 1.5 }, { id: 2 ** 53 }]) {
      const app = mk(user);
      app.view("/u", { version: () => "v", varies: ["user"], render: body });
      const res = await app.fetch(new Request("http://x/u"));
      expect(res.status, JSON.stringify(user)).toBe(500);
    }
  });

  it("falls through a boolean or non-scalar id to sub, and accepts safe integer ids", async () => {
    const app = createApp({
      catalog: shop,
      mode: "production",
      logger: logs().logger,
      auth: (r) => ({ id: r.headers.get("authorization") === "n" ? 7 : true, sub: "s" }),
    });
    app.view("/u", { version: () => "v", varies: ["user"], render: body });
    expect(await tag(app, "n")).not.toBe(await tag(app, "o"));
  });

  it("makes an identity option returning an empty or non-string value a configuration error", async () => {
    for (const ret of ["", 5, undefined]) {
      const app = createApp({ catalog: shop, mode: "production", logger: logs().logger, auth: () => ({ name: "a" }), identity: () => ret as never });
      app.view("/u", { version: () => "v", varies: ["user"], render: body });
      expect((await app.fetch(new Request("http://x/u"))).status).toBe(500);
    }
  });
});
