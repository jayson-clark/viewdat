import { describe, expect, it } from "vitest";
import type { ClientEvent } from "@viewdat/client";
import { doc, host, json, observed, setup } from "./fixtures.js";

describe("observe and inspect", () => {
  it("reports views, ops, state, diagnostics and requests", async () => {
    const { client } = setup((c) => (c.method === "GET" ? json(doc("/a")) : json({ ops: [{ op: "update", id: "t", props: { text: "yo" } }] })));
    const events: ClientEvent[] = [];
    const off = client.observe((e) => events.push(e));
    await observed(client);
    const s = client.openView("/a", host());
    await s.load();
    s.getSnapshot().store!.writeState("n", 5);
    await s.dispatch({ do: "server", event: "go" });
    client.diagnostic({ code: "x", message: "m" }, "/a");

    const ofType = (t: string) => events.filter((e) => e.type === t);
    expect(ofType("view").map((e: any) => e.phase)).toEqual(["open", "ready"]);
    expect(ofType("request").map((e: any) => `${e.method}:${e.phase}`)).toEqual(["GET:start", "GET:end", "POST:start", "POST:end"]);
    expect((ofType("request")[1] as any).status).toBe(200);
    expect(ofType("ops").map((e: any) => [e.source, e.ok])).toContainEqual(["event", true]);
    expect(ofType("state").map((e: any) => e.keys)).toContainEqual(["n"]);
    expect(ofType("diagnostic")[0]).toMatchObject({ code: "x", path: "/a" });

    const snap = client.inspect();
    expect(snap.views).toHaveLength(1);
    expect(snap.views[0]).toMatchObject({ viewId: s.id, path: "/a", status: "ready" });
    expect(snap.views[0]!.state).toEqual({ n: 5 });
    expect(snap.views[0]!.document?.path).toBe("/a");

    off();
    const before = events.length;
    s.getSnapshot().store!.writeState("n", 9);
    s.dispose();
    expect(events).toHaveLength(before);
  });

  it("reports a rejected batch and the close phase", async () => {
    const { client } = setup((c) => (c.method === "GET" ? json(doc("/a")) : json({ ops: [{ op: "remove", id: "missing" }] })));
    const events: ClientEvent[] = [];
    client.observe((e) => events.push(e));
    await observed(client);
    const s = client.openView("/a", host());
    await s.load();
    await s.dispatch({ do: "server", event: "go" });
    const bad = events.find((e) => e.type === "ops" && !e.ok) as Extract<ClientEvent, { type: "ops" }>;
    expect(bad.error?.code).toBeTruthy();
    s.dispose();
    expect(events.at(-1)).toMatchObject({ type: "view", phase: "close" });
  });

  it("builds no events and attaches no hooks without a listener", async () => {
    const { client } = setup((c) => (c.method === "GET" ? json(doc("/a")) : json({ ops: [] })));
    const s = client.openView("/a", host());
    await s.load();
    expect(client.obs).toBeNull();
    expect(s.getSnapshot().store!.onState).toBeNull();
    s.getSnapshot().store!.writeState("n", 2);
    await s.dispatch({ do: "server", event: "go" });
    client.diagnostic({ code: "x", message: "m" });

    const off = client.observe(() => {});
    await observed(client);
    expect(client.obs).not.toBeNull();
    expect(s.getSnapshot().store!.onState).not.toBeNull();
    off();
    expect(client.obs).toBeNull();
    expect(s.getSnapshot().store!.onState).toBeNull();
  });

  it("a throwing observer does not break the client", async () => {
    const { client } = setup(() => json(doc("/a")));
    client.observe(() => {
      throw new Error("boom");
    });
    const s = client.openView("/a", host());
    await s.load();
    expect(s.getSnapshot().status).toBe("ready");
  });
});
