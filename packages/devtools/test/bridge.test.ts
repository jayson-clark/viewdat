import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { build } from "vite";
import { join } from "node:path";
import { connectDevtools } from "@viewdat/devtools/bridge";
import type { ViewdatClient } from "@viewdat/client";
import type { ClientEvent, Observable } from "../src/protocol.js";

// Type-level check: the real client is observable, and its events are the ones the bridge forwards.
export type Accepted = ViewdatClient extends Observable ? true : never;
export const accepted: Accepted = true;

class FakeSocket {
  static all: FakeSocket[] = [];
  sent: any[] = [];
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  closed = false;
  constructor(public url: string) {
    FakeSocket.all.push(this);
  }
  send(s: string) {
    this.sent.push(JSON.parse(s));
  }
  close() {
    this.closed = true;
  }
  open() {
    this.onopen?.();
  }
  drop() {
    this.onclose?.();
  }
}

function fakeClient() {
  let listener: ((e: ClientEvent) => void) | null = null;
  const client: Observable = {
    observe(l) {
      listener = l;
      return () => void (listener = null);
    },
    inspect: () => ({ views: [{ viewId: 1, path: "/", document: null, state: { a: 1 }, status: "ready" }] }),
  };
  return { client, emit: (e: ClientEvent) => listener?.(e), listening: () => listener !== null };
}

const ops = (n: number): ClientEvent => ({
  type: "ops",
  viewId: 1,
  path: "/",
  source: "event",
  ops: [{ op: "setState", values: { k: "x".repeat(n) } }],
  ok: true,
});

beforeEach(() => {
  vi.useFakeTimers();
  FakeSocket.all = [];
  vi.stubGlobal("WebSocket", FakeSocket);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("connectDevtools", () => {
  it("says hello, sends a snapshot, then forwards events", () => {
    const { client, emit } = fakeClient();
    connectDevtools(client, { name: "t", url: "ws://host:1/" });
    const ws = FakeSocket.all[0]!;
    expect(ws.url).toBe("ws://host:1/bridge");
    ws.open();
    expect(ws.sent[0]).toEqual({ v: 1, type: "hello", app: "t", platform: "web" });
    expect(ws.sent[1]).toMatchObject({ v: 1, type: "snapshot", inspect: { views: [{ path: "/" }] } });
    emit(ops(1));
    expect(ws.sent[2]).toMatchObject({ v: 1, type: "event", event: { type: "ops", ok: true } });
    // a change schedules one fresh snapshot
    emit(ops(1));
    vi.advanceTimersByTime(200);
    expect(ws.sent.filter((m) => m.type === "snapshot")).toHaveLength(2);
  });

  it("sends nothing while disconnected except a ring of the latest events, then reconnects with backoff", () => {
    const { client, emit } = fakeClient();
    connectDevtools(client, { ring: 3 });
    const first = FakeSocket.all[0]!;
    for (let i = 0; i < 5; i++) emit({ type: "diagnostic", code: `c${i}`, message: "m" });
    expect(first.sent).toEqual([]);
    first.drop();
    expect(FakeSocket.all).toHaveLength(1);
    vi.advanceTimersByTime(500);
    const second = FakeSocket.all[1]!;
    expect(second).toBeDefined();
    second.drop(); // a failed attempt backs off further
    vi.advanceTimersByTime(499);
    expect(FakeSocket.all).toHaveLength(2);
    vi.advanceTimersByTime(600);
    const third = FakeSocket.all[2]!;
    expect(third).toBeDefined();
    third.open();
    expect(third.sent.map((m) => m.type)).toEqual(["hello", "event", "event", "event", "snapshot"]);
    expect(third.sent.slice(1, 4).map((m) => m.event.code)).toEqual(["c2", "c3", "c4"]);
  });

  it("replaces an oversized event with a truncated marker", () => {
    const { client, emit } = fakeClient();
    connectDevtools(client, { maxBytes: 1000 });
    const ws = FakeSocket.all[0]!;
    ws.open();
    emit(ops(5000));
    const m = ws.sent.at(-1);
    expect(m).toMatchObject({ v: 1, type: "truncated", event: { type: "ops", source: "event", ok: true, path: "/" } });
    expect(m.bytes).toBeGreaterThan(5000);
    expect(JSON.stringify(m).length).toBeLessThan(1000);
  });

  it("survives unserializable diagnostics", () => {
    const { client, emit } = fakeClient();
    connectDevtools(client);
    const ws = FakeSocket.all[0]!;
    ws.open();
    const cyc: any = {};
    cyc.self = cyc;
    emit({ type: "diagnostic", code: "x", message: "m", detail: cyc });
    emit({ type: "diagnostic", code: "y", message: "m", detail: new Error("boom") });
    expect(ws.sent.at(-1).event.detail).toEqual({ name: "Error", message: "boom" });
  });

  it("disconnect stops observing, closes, and does not reconnect", () => {
    const { client, listening } = fakeClient();
    const disconnect = connectDevtools(client);
    const ws = FakeSocket.all[0]!;
    ws.open();
    disconnect();
    expect(listening()).toBe(false);
    expect(ws.closed).toBe(true);
    ws.drop();
    vi.advanceTimersByTime(60_000);
    expect(FakeSocket.all).toHaveLength(1);
  });

  it("is a no-op without a WebSocket", () => {
    vi.stubGlobal("WebSocket", undefined);
    const { client, listening } = fakeClient();
    connectDevtools(client)();
    expect(listening()).toBe(false);
  });
});

describe("production builds", () => {
  const bundle = async (env: string) => {
    const entry = join(import.meta.dirname, "../src/bridge.ts");
    const out = (await build({
      logLevel: "silent",
      configFile: false,
      define: { "process.env.NODE_ENV": JSON.stringify(env) },
      build: { write: false, minify: true, lib: { entry, formats: ["es"], fileName: "b" } },
    })) as any;
    return out[0].output[0].code as string;
  };
  it("drops the bridge when NODE_ENV is production, and keeps it in development", async () => {
    const prod = await bundle("production");
    expect(prod).not.toContain("WebSocket");
    expect(prod).not.toContain("hello");
    expect(prod).not.toContain("snapshot");
    expect(await bundle("development")).toContain("WebSocket");
  });
});
