import { describe, expect, it } from "vitest";
import { checkFontUrls } from "@viewdat/client/internal";
import { memoryPersistence } from "@viewdat/client/persistence";
import { doc, flush, host, json, setup } from "./fixtures.js";

describe("themes", () => {
  const theme = { tokens: { tone: { primary: "#111" } }, fonts: { f: { family: "F", files: { "400": "https://cdn.test/f.woff2" } } } };

  it("waits for the document's theme, shares one fetch, and exposes view.theme", async () => {
    const { client, calls } = setup(({ url }) => (url.includes("/_viewdat/themes/") ? Response.json(theme) : json(doc("/v", "hi", { theme: "brand@7" }))));
    const a = client.openView("/v", host());
    const b = client.openView("/v", host());
    await Promise.all([a.load(), b.load()]);
    expect(calls.filter((c) => c.url.includes("themes"))).toHaveLength(1);
    expect(calls.find((c) => c.url.includes("themes"))!.url).toBe("https://api.test/_viewdat/themes/brand%407");
    expect(a.theme).toEqual({ id: "brand@7", resource: theme });
    expect(a.getSnapshot().status).toBe("ready");
  });

  it("renders after 2 s without the theme, switches when it arrives, and a theme op switches", async () => {
    let release!: (r: Response) => void;
    const { client, advance } = setup(({ url }) =>
      url.includes("brand@8") || url.includes("brand%408")
        ? Response.json(theme)
        : url.includes("themes")
          ? new Promise<Response>((r) => (release = r))
          : json(doc("/v", "hi", { theme: "brand@7" })),
    );
    const v = client.openView("/v", host());
    const loading = v.load();
    await flush();
    expect(v.getSnapshot().status).toBe("loading");
    await advance(2000);
    await loading;
    expect(v.getSnapshot()).toMatchObject({ status: "ready", theme: null });
    release(Response.json(theme));
    await flush();
    expect(v.theme?.id).toBe("brand@7");
    await v.applyBatch([{ op: "theme", theme: "brand@8" }], "event");
    await flush();
    expect(v.theme?.id).toBe("brand@8");
    await v.applyBatch([{ op: "theme", theme: null }], "event");
    expect(v.theme).toBeNull();
  });

  it("reports theme_failed, does not cache the failure, and uses the client default theme", async () => {
    let fail = true;
    const { client, diagnostics } = setup(
      ({ url }) => (url.includes("themes") ? (fail ? new Response("{}", { status: 404 }) : Response.json(theme)) : json(doc("/v"))),
      {
        theme: "base",
      },
    );
    const v = client.openView("/v", host());
    await v.load();
    await flush();
    expect(diagnostics.map((d) => d.code)).toContain("theme_failed");
    expect(v.theme).toBeNull();
    fail = false;
    expect(await client.themes.load("base")).toEqual(theme);
  });

  it("persists themes", async () => {
    const persistence = memoryPersistence();
    const a = setup(({ url }) => (url.includes("themes") ? Response.json(theme) : json(doc("/v", "hi", { theme: "t1" }))), { persistence });
    await a.client.openView("/v", host()).load();
    await a.client.persister;
    await flush();
    const b = setup(() => Promise.reject(new TypeError("offline")), { persistence });
    expect(await b.client.themes.load("t1")).toEqual(theme);
  });

  it("checkFontUrls keeps allowed files and reports url_blocked", () => {
    const seen: string[] = [];
    const fonts = checkFontUrls(
      {
        fonts: {
          a: { family: "A", files: { "400": "https://ok.test/a", "700": "https://bad.test/a" } },
          b: { family: "B", files: { "400": "https://bad.test/b" } },
        },
      },
      (u) => u.startsWith("https://ok."),
      (d) => seen.push(d.code),
    );
    expect(fonts).toEqual({ a: { family: "A", files: { "400": "https://ok.test/a" } } });
    expect(seen).toEqual(["url_blocked", "url_blocked"]);
  });
});
