/** @jsxImportSource @viewdat/server */
import { describe, expect, it } from "vitest";
import { createBrotliDecompress, createGunzip, constants as zc } from "node:zlib";
import { components, createApp, defer, ops, section, server } from "@viewdat/server";
import { testClient } from "@viewdat/server/testing";
import { logs, sleep } from "./helpers.js";
import { shop } from "./shop.js";

const { Stack, Text, Button, Carousel } = components(shop);
const NDJSON = "application/vnd.viewdat+ndjson";
const ACCEPT = `${NDJSON}, application/vnd.viewdat+json;q=0.9`;

/** A promise you resolve or reject from outside. */
function gate<T = void>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((a, b) => ((resolve = a), (reject = b)));
  return { promise, resolve, reject };
}

/** Reads an NDJSON response line by line as it arrives. */
async function* lines(res: Response): AsyncGenerator<unknown> {
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let at: number;
    while ((at = buf.indexOf("\n")) >= 0) {
      yield JSON.parse(buf.slice(0, at));
      buf = buf.slice(at + 1);
    }
  }
  expect(buf).toBe("");
}

function makeApp(mode: "development" | "production" = "development", extra: { deferTimeout?: number } = {}) {
  const { lines: log, logger } = logs();
  const app = createApp({ catalog: shop, mode, logger, ...extra });
  return { app, log };
}

describe("progressive documents (NDJSON)", () => {
  it("answers plain JSON with a content-hash ETag when nothing is deferred", async () => {
    const { app } = makeApp();
    app.view("/home", () => ({
      root: (
        <Stack id="root">
          <Text id="hdr" text="Hi" />
        </Stack>
      ),
    }));
    const res = await app.fetch(new Request("http://x/home", { headers: { Accept: ACCEPT } }));
    expect(res.headers.get("content-type")).toBe("application/vnd.viewdat+json");
    expect(res.headers.get("etag")).toMatch(/^".+"$/);
    expect(await res.json()).toMatchObject({ root: { id: "root" } });
    expect(res.headers.get("vary")).toContain("Accept");
  });

  it("streams the document with pending, then one replace per part in completion order", async () => {
    const { app } = makeApp();
    const a = gate<void>();
    const b = gate<void>();
    app.view("/home", () => ({
      root: (
        <Stack id="root">
          <Text id="hdr" text="Hi" />
          {defer("recs", <Text text="Loading" />, async () => (await a.promise, (<Text text="Recs" />)))}
          {defer(
            "deals",
            <Text id="deals" text="Loading" />,
            async () => (
              await b.promise,
              (
                <Stack>
                  <Text text="Deals" />
                </Stack>
              )
            ),
          )}
        </Stack>
      ),
    }));
    const res = await app.fetch(new Request("http://x/home", { headers: { Accept: ACCEPT } }));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe(NDJSON);
    expect(res.headers.get("etag")).toBeNull();
    const it = lines(res);
    const first = (await it.next()).value;
    expect(first).toEqual({
      viewdat: "1.0",
      path: "/home",
      root: {
        type: "Stack",
        id: "root",
        children: [
          { type: "Text", id: "hdr", props: { text: "Hi" } },
          { type: "Text", id: "recs", props: { text: "Loading" } },
          { type: "Text", id: "deals", props: { text: "Loading" } },
        ],
      },
      deferred: ["recs", "deals"],
    });
    b.resolve(); // deals finishes first
    expect((await it.next()).value).toEqual({
      ops: [{ op: "replace", id: "deals", node: { type: "Stack", id: "deals", children: [{ type: "Text", props: { text: "Deals" } }] } }],
    });
    a.resolve();
    expect((await it.next()).value).toEqual({ ops: [{ op: "replace", id: "recs", node: { type: "Text", id: "recs", props: { text: "Recs" } } }] });
    expect((await it.next()).done).toBe(true);
  });

  it("keeps true completion order for parts that finish before the first line is written", async () => {
    const { app } = makeApp();
    // Event-driven ordering: b finishes, which releases a; a's finishing releases the slow section,
    // which then waits one macrotask turn so a's line has settled before the document is encoded.
    const aGate = gate<void>();
    const slowSection = gate<void>();
    app.section("slow", { render: async () => (await slowSection.promise, await new Promise((r) => setImmediate(r)), (<Text text="s" />)) });
    app.view("/", () => ({
      root: (
        <Stack id="root">
          {defer("a", <Text text="." />, async () => (await aGate.promise, slowSection.resolve(), (<Text text="A" />)))}
          {defer("b", <Text text="." />, () => (aGate.resolve(), (<Text text="B" />)))}
          {section("slow")}
        </Stack>
      ),
    }));
    const r = await testClient(app).progressive("/");
    expect((r.lines[0] as { deferred: string[] }).deferred).toEqual(["a", "b"]);
    expect(r.lines.slice(1).map((l) => (l as { ops: { id: string }[] }).ops[0]!.id)).toEqual(["b", "a"]);
  });

  it("lists pending ids in document order: children, then slots by name, then the fallback", async () => {
    const { app } = makeApp();
    const { List } = components(shop);
    app.view("/", () => ({
      root: (
        <List
          id="list"
          slots={{ header: defer("h", <Text text="." />, () => <Text text="H" />), empty: defer("e", <Text text="." />, () => <Text text="E" />) }}
        >
          {defer("c", <Text text="." />, () => (
            <Text text="C" />
          ))}
        </List>
      ),
    }));
    const r = await testClient(app).progressive("/");
    expect((r.lines[0] as { deferred: string[] }).deferred).toEqual(["c", "e", "h"]);
    expect(r.lines).toHaveLength(4);
  });

  it("replaces a failed part with its fallback, and leaves one without a fallback pending (logged)", async () => {
    const { app, log } = makeApp();
    app.view("/", () => ({
      root: (
        <Stack id="root">
          {defer(
            "a",
            <Text text="." />,
            () => {
              throw new Error("boom");
            },
            { fallback: <Text text="Couldn't load" /> },
          )}
          {defer("b", <Text text="." />, async () => {
            throw new Error("bang");
          })}
          {defer("c", <Text text="." />, () => (
            <Text text="C" />
          ))}
        </Stack>
      ),
    }));
    const r = await testClient(app).progressive("/");
    expect((r.lines[0] as { deferred: string[] }).deferred).toEqual(["a", "b", "c"]);
    const replaced = r.lines.slice(1) as { ops: { id: string; node: unknown }[] }[];
    expect(replaced).toHaveLength(2);
    expect(replaced.find((l) => l.ops[0]!.id === "a")!.ops[0]!.node).toEqual({ type: "Text", id: "a", props: { text: "Couldn't load" } });
    expect(log.some((l) => l.includes(`defer "b" threw: bang; the id stays deferred`))).toBe(true);
    expect(log.some((l) => l.includes(`defer "a" threw: boom; using its fallback`))).toBe(true);
  });

  it("times out a part after deferTimeout (per defer or app-wide) and aborts its signal", async () => {
    const { app, log } = makeApp("development", { deferTimeout: 20 });
    let aborted: unknown;
    app.view("/", () => ({
      root: (
        <Stack id="root">
          {defer(
            "slow",
            <Text text="." />,
            ({ signal }) => new Promise((_, rej) => signal.addEventListener("abort", () => ((aborted = signal.reason), rej(signal.reason)))),
            { fallback: <Text text="late" /> },
          )}
          {defer("slower", <Text text="." />, () => new Promise(() => {}), { timeout: 5 })}
        </Stack>
      ),
    }));
    const t = performance.now();
    const r = await testClient(app).progressive("/");
    expect(performance.now() - t).toBeLessThan(1000);
    expect(r.lines.slice(1)).toEqual([{ ops: [{ op: "replace", id: "slow", node: { type: "Text", id: "slow", props: { text: "late" } } }] }]);
    expect(String((aborted as Error).message)).toContain("timed out after 20 ms");
    expect(log.some((l) => l.includes(`defer "slower" timed out after 5 ms; the id stays deferred`))).toBe(true);
  });

  it("takes a timeout longer than a timer can be", async () => {
    const { app } = makeApp("development", { deferTimeout: 30 * 86_400_000 });
    app.view("/", () => ({ root: <Stack>{defer("a", <Text text="." />, async () => (await sleep(20), (<Text text="A" />)))}</Stack> }));
    const r = await testClient(app).progressive("/");
    expect(r.lines.slice(1)).toEqual([{ ops: [{ op: "replace", id: "a", node: { type: "Text", id: "a", props: { text: "A" } } }] }]);
  });

  it("awaits defers nested in a deferred render inline, expands its sections, and stamps the enclosing section id", async () => {
    const { app } = makeApp();
    app.section("recs", {
      render: () => (
        <Stack>
          {defer("inner", <Text text="." />, () => (
            <Stack>
              <Button label="More" onPress={server("recs.more")} />
              {defer("nested", <Text text="." />, () => (
                <Text text="N" />
              ))}
              {section("label")}
            </Stack>
          ))}
        </Stack>
      ),
    });
    app.section("label", { render: () => <Text text="L" /> });
    app.view("/", () => ({ root: <Stack id="root">{section("recs", undefined, { id: "home-recs" })}</Stack> }));
    const r = await testClient(app).progressive("/");
    expect((r.lines[0] as { deferred: string[] }).deferred).toEqual(["inner"]);
    expect(r.lines[1]).toEqual({
      ops: [
        {
          op: "replace",
          id: "inner",
          node: {
            type: "Stack",
            id: "inner",
            children: [
              { type: "Button", props: { label: "More" }, on: { press: { do: "server", event: "recs.more", sectionId: "home-recs" } } },
              { type: "Text", id: "nested", props: { text: "N" } },
              { type: "Text", props: { text: "L" } },
            ],
          },
        },
      ],
    });
  });

  it("gives the deferred node the placeholder's id, overriding another id with a development warning", async () => {
    const { app, log } = makeApp();
    app.view("/", () => ({
      root: (
        <Stack id="root">
          {defer("x", <Text text="." />, () => (
            <Text id="other" text="X" />
          ))}
        </Stack>
      ),
    }));
    const r = await testClient(app).progressive("/");
    expect((r.lines[1] as { ops: { node: { id: string } }[] }).ops[0]!.node.id).toBe("x");
    expect(log.some((l) => l.includes(`has the id "other", which was replaced`))).toBe(true);
    expect(() => defer("x", <Text id="y" text="." />, () => <Text text="" />)).toThrow(/another id/);
  });

  it("encodes each part for the requesting client's catalog", async () => {
    const { app, log } = makeApp("production");
    app.view("/", () => ({
      root: (
        <Stack id="root">
          {defer(
            "new",
            <Text text="." />,
            () => (
              <Carousel title="c" />
            ),
            { fallback: <Text text="old app" /> },
          )}
          {defer("lines", <Text text="." />, () => (
            <Text text="t" lines={2} />
          ))}
        </Stack>
      ),
    }));
    const r = await testClient(app).progressive("/", { client: { catalog: 6 } });
    const byId = Object.fromEntries((r.lines.slice(1) as { ops: { id: string; node: unknown }[] }[]).map((l) => [l.ops[0]!.id, l.ops[0]!.node]));
    expect(byId).toEqual({ new: { type: "Text", id: "new", props: { text: "old app" } }, lines: { type: "Text", id: "lines", props: { text: "t" } } });
    expect(log.some((l) => l.includes("lines"))).toBe(true);
  });

  it("drops a pending id whose placeholder isn't in the output and cancels its render", async () => {
    const { app } = makeApp("production");
    let signal: AbortSignal | undefined;
    app.view("/", () => ({
      root: (
        <Stack id="root">
          {defer("gone", section("missing"), ({ signal: s }) => ((signal = s), new Promise(() => {})))}
          {defer("kept", <Text text="." />, () => (
            <Text text="K" />
          ))}
        </Stack>
      ),
    }));
    const r = await testClient(app).progressive("/");
    expect((r.lines[0] as { deferred: string[] }).deferred).toEqual(["kept"]);
    expect(r.lines).toHaveLength(2);
    expect(signal?.aborted).toBe(true);
  });

  it("answers plain JSON when every placeholder was dropped", async () => {
    const { app } = makeApp("production");
    app.view("/", () => ({
      root: (
        <Stack id="root">
          {defer("gone", section("missing"), () => (
            <Text text="." />
          ))}
        </Stack>
      ),
    }));
    const r = await testClient(app).progressive("/");
    expect(r.contentType).toBe("application/vnd.viewdat+json");
    expect(r.lines).toEqual([{ viewdat: "1.0", path: "/", root: { type: "Stack", id: "root" } }]);
  });

  it("rejects two defers with one id", async () => {
    const { app } = makeApp("production");
    app.view("/", () => ({
      root: <Stack id="root">{[defer("a", <Text text="." />, () => <Text text="" />), defer("a", <Text text="." />, () => <Text text="" />)]}</Stack>,
    }));
    await expect(testClient(app).progressive("/")).rejects.toMatchObject({ code: "invalid_output" });
    const res = await app.fetch(new Request("http://x/", { headers: { Accept: ACCEPT } }));
    expect(res.status).toBe(500);
  });

  it("fails the whole response when the document itself fails, cancelling started parts", async () => {
    const { app } = makeApp("development");
    let signal: AbortSignal | undefined;
    app.view("/", () => ({
      root: (
        <Stack id="root">
          {defer("a", <Text text="." />, ({ signal: s }) => ((signal = s), new Promise(() => {})))}
          {section("missing")}
        </Stack>
      ),
    }));
    const res = await app.fetch(new Request("http://x/", { headers: { Accept: ACCEPT } }));
    expect(res.status).toBe(500);
    expect((await res.json()).error.code).toBe("unknown_section");
    expect(signal?.aborted).toBe(true);
  });

  it("sends an ETag only from a version function, and answers If-None-Match with 304 before rendering", async () => {
    const { app } = makeApp();
    let renders = 0;
    app.view("/v", {
      version: () => "v1",
      render: () => (
        renders++,
        {
          root: (
            <Stack id="root">
              {defer("a", <Text text="." />, () => (
                <Text text="A" />
              ))}
            </Stack>
          ),
        }
      ),
    });
    const res = await app.fetch(new Request("http://x/v", { headers: { Accept: ACCEPT } }));
    const etag = res.headers.get("etag")!;
    expect(etag).toMatch(/^".+"$/);
    expect(res.headers.get("content-type")).toBe(NDJSON);
    await res.text();
    const again = await app.fetch(new Request("http://x/v", { headers: { Accept: ACCEPT, "If-None-Match": etag } }));
    expect(again.status).toBe(304);
    expect(renders).toBe(1);
  });

  it("cancels deferred renders when the client goes away", async () => {
    const { app } = makeApp();
    const started = gate<AbortSignal>();
    app.view("/", () => ({
      root: <Stack id="root">{defer("a", <Text text="." />, ({ signal }) => (started.resolve(signal), new Promise(() => {})))}</Stack>,
    }));
    const ac = new AbortController();
    const res = await app.fetch(new Request("http://x/", { headers: { Accept: ACCEPT }, signal: ac.signal }));
    const reader = res.body!.getReader();
    await reader.read();
    const signal = await started.promise;
    ac.abort();
    await sleep();
    expect(signal.aborted).toBe(true);
  });

  for (const encoding of ["gzip", "br"] as const) {
    it(`compresses with ${encoding}, flushing after every line so each decodes on arrival`, async () => {
      const { app } = makeApp();
      const g = gate<void>();
      const big = Array.from({ length: 80 }, (_, i) => <Text id={`t${i}`} text={`Line ${i} of the header block`} />);
      app.view("/", () => ({
        root: (
          <Stack id="root">
            {big}
            {defer("a", <Text text="." />, async () => (await g.promise, (<Text text="A" />)))}
          </Stack>
        ),
      }));
      const res = await app.fetch(new Request("http://x/", { headers: { Accept: ACCEPT, "Accept-Encoding": encoding === "br" ? "br" : "gzip" } }));
      expect(res.headers.get("content-encoding")).toBe(encoding);
      const z = encoding === "gzip" ? createGunzip({ finishFlush: zc.Z_SYNC_FLUSH }) : createBrotliDecompress();
      let text = "";
      z.on("data", (c: Buffer) => (text += c.toString()));
      const reader = res.body!.getReader();
      const until = async (pred: () => boolean) => {
        while (!pred()) {
          const { done, value } = await reader.read();
          if (done) throw new Error("ended early");
          z.write(value);
          // Let the decompressor emit this chunk before reading another: the server sends nothing
          // more until the test releases the gate, so reading too early would block forever.
          for (let i = 0; i < 100 && !pred(); i++) await new Promise((r) => setTimeout(r, 5));
        }
      };
      await until(() => text.includes("\n"));
      expect(JSON.parse(text.split("\n")[0]!).deferred).toEqual(["a"]);
      g.resolve();
      await until(() => text.split("\n").length === 3);
      expect(JSON.parse(text.split("\n")[1]!).ops[0].id).toBe("a");
    });
  }
});

describe("defer outside progressive responses", () => {
  it("inlines every part for plain JSON clients", async () => {
    const { app } = makeApp();
    app.view("/", () => ({
      root: (
        <Stack id="root">
          {defer("a", <Text text="." />, async () => (
            <Text text="A" />
          ))}
        </Stack>
      ),
    }));
    const r = await testClient(app).view("/");
    expect(r.document!.root).toEqual({ type: "Stack", id: "root", children: [{ type: "Text", id: "a", props: { text: "A" } }] });
    const res = await app.fetch(new Request("http://x/"));
    expect(res.headers.get("content-type")).toBe("application/vnd.viewdat+json");
    expect(res.headers.get("etag")).toBeTruthy();
  });

  it("treats a failed part like a failed section: fallback, else a 500 in development and removal in production", async () => {
    for (const mode of ["development", "production"] as const) {
      const { app } = makeApp(mode);
      app.view("/fb", () => ({
        root: (
          <Stack id="root">
            {defer(
              "a",
              <Text text="." />,
              () => {
                throw new Error("x");
              },
              { fallback: <Text text="F" /> },
            )}
          </Stack>
        ),
      }));
      app.view("/none", () => ({
        root: (
          <Stack id="root">
            {defer("a", <Text text="." />, () => {
              throw new Error("x");
            })}
            <Text text="rest" />
          </Stack>
        ),
      }));
      expect((await testClient(app).view("/fb")).document!.root!.children).toEqual([{ type: "Text", id: "a", props: { text: "F" } }]);
      if (mode === "development") await expect(testClient(app).view("/none")).rejects.toMatchObject({ code: "render_failed" });
      else expect((await testClient(app).view("/none")).document!.root!.children).toEqual([{ type: "Text", props: { text: "rest" } }]);
    }
  });

  it("awaits defers inline in event responses", async () => {
    const { app } = makeApp();
    app.event("x.go", () => [ops.replace(defer("a", <Text text="." />, async () => <Text text="A" />))]);
    expect(await testClient(app).event("/", "x.go")).toEqual([{ op: "replace", id: "a", node: { type: "Text", id: "a", props: { text: "A" } } }]);
  });

  it("defer() throws when the placeholder already has a different id", () => {
    expect(() => defer("a", <Text id="b" text="." />, () => <Text text="x" />)).toThrow(/placeholder has another id/);
    expect(() => defer("a", <Text id="a" text="." />, () => <Text text="x" />)).not.toThrow();
  });
});
