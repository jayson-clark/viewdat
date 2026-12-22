import { describe, expect, it } from "vitest";
import { z } from "zod";
import { defer, event, ops } from "@viewdat/server";
import { Rewriter } from "../src/remote/rewrite.js";
import { signBatch } from "../src/remote/signature.js";
import { sleep } from "./helpers.js";
import { KEY, get, hostWith, post, publishRequest } from "./remote-host.js";

describe("remote sections: ids, limits, and statuses", () => {
  const list = { type: "MenuList", id: "list" };
  const items = (n: number) => ({ root: { type: "MenuList", children: Array(n).fill({ type: "MenuItem" }) } });
  const answers: Record<string, unknown> = {
    "/list": { root: list },
    "/big": items(7000),
    "/huge": items(10_000),
    "/small": items(1),
    "/nested": { root: { type: "Page", id: "r", children: [list] } },
    "/plain": { root: { type: "Page", children: [list] } },
  };
  const part = (name: string, path = "/list") => ({ section: name, params: { path }, fallback: { type: "Page", id: `fb-${name}` } });

  function hostOf(children: unknown[], answer?: () => Response) {
    const { app, acme } = hostWith((req) => answer?.() ?? Response.json(answers[new URL(req.url).pathname]));
    const params = z.object({ path: z.string() });
    app.section("other", { params, render: (ctx, { path }) => acme.view(ctx, path) });
    app.section("twice", { params, render: async (ctx, { path }) => (await acme.view(ctx, path)) && acme.view(ctx, path) });
    app.section("fails", {
      params,
      render: async (ctx, { path }) => {
        await acme.view(ctx, path);
        throw new Error("no");
      },
    });
    app.section("wraps", { params, render: async (ctx, p) => ({ type: "Page", id: "w", children: [await ctx.section("menu", p)] }) });
    const direct = (ctx: any, name = "menu", path = "/list") => ctx.section(name, { path });
    app.view("/direct", { render: async (ctx) => ({ root: { type: "Page", children: [await direct(ctx), await direct(ctx, "other")] } }) });
    app.view("/deferred", {
      render: (ctx) => ({
        root: {
          type: "Page",
          children: [
            defer("d1", part("menu", "/nested") as never, () => part("other", "/nested") as never),
            defer("d2", { type: "Page" }, () => part("menu", "/nested") as never),
            defer("d3", { type: "Page", children: [] }, async () => ({ type: "Page", children: [await acme.view(ctx, "/nested")] }) as never),
          ],
        },
      }),
    });
    const nope = (child: unknown) => ({ type: "Nope", children: [child] });
    app.view("/dropped", {
      render: () => ({
        root: {
          type: "Page",
          children: [
            nope(defer("x1", { type: "Page" }, () => part("menu", "/nested") as never)) as never,
            defer("x2", { type: "Page" }, async () => {
              await sleep(20);
              return part("other", "/nested") as never;
            }),
          ],
        },
      }),
    });
    app.view("/unencodable", {
      render: () => ({
        root: {
          type: "Page",
          children: [defer("u", { type: "Page" }, () => nope(part("menu", "/nested")) as never, { fallback: part("other", "/nested") as never })],
        },
      }),
    });
    const page = (child: unknown) => ({ type: "Page", children: [child] }) as never;
    app.view("/home", {
      render: () => ({ root: { type: "Page", children: children as never } }),
      events: {
        again: event({
          handler: async (ctx) => [
            ops.replace("host", page(await direct(ctx))),
            ops.replace("host", page(await direct(ctx, "other"))),
            ops.remove("host"),
            ops.insert("page", await direct(ctx)),
          ],
        }),
        swapDefer: event({ handler: () => [ops.replace("host", defer("d", { type: "Page" }, () => ({ type: "Page" })) as never)] }),
        swapChild: event({ handler: () => [ops.replace("acme/list", part("menu", "/plain") as never)] }),
        swapChildDirectly: event({ handler: async (ctx) => [ops.replace("acme/list", await direct(ctx, "menu", "/plain"))] }),
        directly: event({
          handler: async (ctx) => [ops.insert("page", await direct(ctx)), ops.insert("page", await direct(ctx, "other")), ops.setState({ a: 1 })],
        }),
        swapDirectly: event({ handler: async (ctx) => [ops.replace("host", await direct(ctx))] }),
        swapNested: event({ handler: () => [ops.replace("acme/list", part("menu", "/nested") as never)] }),
        swapTwo: event({ handler: () => [ops.replace("a", part("menu") as never), ops.replace("b", part("other") as never)] }),
        swap: event({ handler: () => [ops.replace({ id: "host", ...part("menu") } as never)] }),
        swapPlain: event({ handler: () => [{ op: "replace", id: "host", node: part("menu") } as never] }),
        both: event({ handler: () => [ops.insert("page", [part("menu"), part("other")] as never)] }),
      },
    });
    return app;
  }
  const childIds = async (...children: unknown[]) => {
    const res = await hostOf(children).fetch(get("/home"));
    expect(res.status).toBe(200);
    return (await res.json()).root.children.map((c: any) => c.id ?? c.children.length);
  };
  const send = async (event: string) => (await hostOf([]).fetch(post({ event }))).json();

  it("counts the ids of what is shown, not of what was loaded", async () => {
    expect(await childIds(part("twice"))).toEqual(["acme/list"]);
    expect((await childIds(part("fails"), part("menu"))).sort()).toEqual(["acme/list", "fb-fails"]);
    expect(await childIds(part("wraps"))).toEqual(["w"]);
    // Shown inside another section, its ids are still taken.
    expect((await childIds(part("wraps"), part("menu"))).filter((i: string) => i.startsWith("fb-"))).toHaveLength(1);
  });

  it("gives what a section puts in place of a node that node's id", async () => {
    for (const e of ["swap", "swapPlain"]) expect((await send(e)).ops).toEqual([{ op: "replace", id: "host", node: { type: "MenuList", id: "host" } }]);
  });

  it("counts a replaced node's id as the one it is given", async () => {
    // Its own child has the id already.
    expect((await send("swapNested")).ops).toEqual([{ op: "replace", id: "acme/list", node: { type: "Page", id: "acme/list" } }]);
    // The only id of both is their root's, which they lose.
    expect((await send("swapTwo")).ops.map((o: any) => o.node)).toEqual(["a", "b"].map((id) => ({ type: "MenuList", id })));
    expect((await send("swapDirectly")).ops).toEqual([{ op: "replace", id: "host", node: { type: "MenuList", id: "host" } }]);
    // An output without an id gets it too.
    expect((await send("swapChild")).ops).toEqual([{ op: "replace", id: "acme/list", node: { type: "Page", id: "acme/list" } }]);
    const node = { type: "Page", id: "acme/list", children: [{ type: "MenuList" }] };
    expect((await send("swapChildDirectly")).ops).toEqual([{ op: "replace", id: "acme/list", node }]);
  });

  it("gives a deferred node put in place of another that node's id", async () => {
    expect((await send("swapDefer")).ops).toEqual([{ op: "replace", id: "host", node: { type: "Page", id: "host" } }]);
  });

  it("frees an id when a later op of the batch takes its node away", async () => {
    const { ops: sent } = await send("again");
    const shown = [sent[0].node.children[0], sent[1].node.children[0], sent[3].nodes[0]];
    expect(shown).toEqual(Array(3).fill({ type: "MenuList", id: "acme/list" }));
  });

  it("sends an id that a view or a handler repeats once, so the client takes the page", async () => {
    const page = await (await hostOf([]).fetch(get("/direct"))).json();
    expect(page.root.children).toEqual([{ type: "MenuList", id: "acme/list" }, { type: "MenuList" }]);
    const { ops: sent } = await send("directly");
    expect(sent.map((o: any) => o.nodes?.[0] ?? o.values)).toEqual([{ type: "MenuList", id: "acme/list" }, { type: "MenuList" }, { a: 1 }]);
  });

  const lines = async (path: string) => {
    const text = await (await hostOf([]).fetch(get(path, { Accept: "application/vnd.viewdat+ndjson" }))).text();
    return text
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
  };
  const nested = (id: string) => ({ type: "Page", id, children: [{ type: "MenuList", id: "acme/list" }] });
  const replaced = (node: { id: string }) => ({ ops: [{ op: "replace", id: node.id, node }] });

  it("lets a deferred part have its placeholder's ids, and no other part of the page's", async () => {
    const [page, ...parts] = await lines("/deferred");
    expect(page.root.children[0]).toEqual(nested("d1"));
    // The part after its own placeholder has the ids; the others don't: one shows its section's fallback, one stays as it is.
    expect(parts).toHaveLength(2);
    expect(parts).toEqual(expect.arrayContaining([replaced(nested("d1")), replaced({ type: "Page", id: "d2" } as never)]));
  });

  it("gives back the ids of a part that isn't shown", async () => {
    // Its placeholder is in a node this app version doesn't have.
    expect((await lines("/dropped")).slice(1)).toEqual([replaced(nested("x2"))]);
    // It is such a node itself, so its fallback is shown.
    expect((await lines("/unencodable")).slice(1)).toEqual([replaced(nested("u"))]);
  });

  it("keeps the ids of an event's sections apart", async () => {
    const [op] = (await send("both")).ops;
    expect(op.nodes.map((n: any) => n.id).filter((i: string) => i === "acme/list")).toHaveLength(1);
    expect(op.nodes).toHaveLength(2);
  });

  it("limits what the sections of a page come to together, and a view that is refused takes no room", async () => {
    expect((await childIds(part("menu", "/big"), part("other", "/big"))).sort()).toEqual([7000, expect.stringMatching(/^fb-/)]);
    expect(await childIds(part("menu", "/huge"), part("other", "/big"))).toEqual(["fb-menu", 7000]);
  });

  it("answers an event's error with a status that is about the event, never about the host", async () => {
    for (const [status, want] of [
      [400, 400],
      [404, 404],
      [409, 409],
      [422, 422],
      [429, 429],
      [503, 503],
      [403, 422],
      [426, 422],
      [418, 422],
      [500, 502],
      [504, 502],
      [599, 502],
    ]) {
      const app = hostOf([], () => Response.json({ error: { code: "menu.no", message: "No" }, ops: [{ op: "remove", id: "x" }] }, { status: status! }));
      const res = await app.fetch(post({ event: "acme/x", sectionId: "/list" }));
      expect(res.status, `${status}`).toBe(want);
      // Production never sends the message of a 5xx.
      const error = want! < 500 ? { code: "menu.no", message: "No" } : { code: "menu.no" };
      expect(await res.json()).toEqual({ error, ops: [{ op: "remove", id: "acme/x" }] });
    }
    // A status `Response` can't hold, as a custom `fetch` may give.
    const odd = hostOf(
      [],
      () =>
        new Proxy(Response.json({ error: { code: "menu.no" } }), {
          get: (r, k) => (k === "status" ? 999 : k === "ok" ? false : typeof (r as any)[k] === "function" ? (r as any)[k].bind(r) : (r as any)[k]),
        }),
    );
    expect((await odd.fetch(post({ event: "acme/x", sectionId: "/list" }))).status).toBe(502);
  });

  it("refuses output nested too deep to print, channels a stream can't name, and a batch with an odd path", async () => {
    const deep = `{"ops":[${"[".repeat(5000)}${"]".repeat(5000)}]}`;
    const res = await hostOf([], () => new Response(deep)).fetch(post({ event: "acme/x", sectionId: "/list" }));
    expect(res.status).toBe(502);
    const rw = new Rewriter("acme", "/");
    expect(() => rw.document({ root: null, channels: ["\ud83d"] })).toThrow(expect.objectContaining({ code: "remote_failed" }));
    for (const path of [5, null, ["/"]]) {
      const body = JSON.stringify({ channel: "c", ops: [], path });
      expect((await hostOf([]).fetch(publishRequest(body, await signBatch(body, KEY)))).status, `${path}`).toBe(400);
    }
  });
});
