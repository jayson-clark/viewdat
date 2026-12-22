import { describe, expect, it, vi } from "vitest";
import type { Document } from "@viewdat/protocol";
import type { ClientEvent, ClientOptions, ViewHost, StreamingResponse, Transport } from "@viewdat/client";
import { createRuntime } from "@viewdat/client/internal";
import { SseParser } from "../src/stream/sse.js";
import { channelsParam, lastEventId } from "../src/stream/channels.js";

const catalogJson = {
  name: "shop",
  version: 14,
  minProtocol: "1.0",
  components: {
    Stack: { since: 1, props: { type: "object" }, children: true },
    Text: { since: 1, props: { type: "object" } },
    TextField: { since: 1, props: { type: "object" }, bindable: ["value"] },
  },
};

const host = (): ViewHost => ({ navigate: () => {}, back: () => {}, openUrl: () => {}, hasAppAction: () => false, runAppAction: () => {} });

const flush = async () => {
  for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r));
};

function clock() {
  let t = 0;
  const timers: { at: number; ms: number; fn: () => void }[] = [];
  return {
    timers,
    scheduler: {
      setTimeout: (fn: () => void, ms: number) => {
        const timer = { at: t + ms, ms, fn };
        timers.push(timer);
        return timer;
      },
      clearTimeout: (h: unknown) => {
        const i = timers.indexOf(h as never);
        if (i >= 0) timers.splice(i, 1);
      },
    },
    /** Delays of pending timers, without zero-delay flushes and the silence watchdog. */
    pending: () => timers.filter((x) => x.ms > 0 && x.ms !== 45_000).map((x) => x.ms),
    async advance(ms: number) {
      const end = t + ms;
      for (;;) {
        await flush();
        const due = timers.filter((x) => x.at <= end).sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        timers.splice(timers.indexOf(due), 1);
        t = Math.max(t, due.at);
        due.fn();
      }
      t = end;
      await flush();
    },
  };
}

/** A text body the test writes to; aborting the request ends it with an AbortError. */
function pipe(signal: AbortSignal) {
  const q: string[] = [];
  let wake: (() => void) | null = null;
  let done = false;
  let err: Error | null = null;
  const poke = () => {
    const w = wake;
    wake = null;
    w?.();
  };
  signal.addEventListener("abort", () => {
    err = Object.assign(new Error("aborted"), { name: "AbortError" });
    poke();
  });
  const body = (async function* () {
    for (;;) {
      if (q.length) {
        yield q.shift()!;
        continue;
      }
      if (err) throw err;
      if (done) return;
      await new Promise<void>((r) => (wake = r));
    }
  })();
  return {
    body,
    push: (s: string) => {
      q.push(s);
      poke();
    },
    end: () => {
      done = true;
      poke();
    },
  };
}

const page = (path: string, channels: string[], ids: string[] = ["status"]): Document => ({
  viewdat: "1.0",
  path,
  root: { type: "Stack", id: "root", children: ids.map((id) => ({ type: "Text", id, props: { text: "-" } })) },
  channels,
});

type Stream = ReturnType<typeof pipe> & { path: string; headers: Record<string, string>; signal: AbortSignal };

function env(docs: Record<string, Document>, options: Partial<ClientOptions> = {}) {
  const c = clock();
  const rnd = { value: 0.5 };
  const streams: Stream[] = [];
  const loads: string[] = [];
  const hooks: { open?: (n: number) => Partial<StreamingResponse> | Error | undefined } = {};
  const transport: Transport = {
    async loadDocument(path) {
      loads.push(path);
      return { kind: "document", document: structuredClone(docs[path]!), url: path };
    },
    async sendEvent() {
      return { ok: true, ops: [] };
    },
    async openStream(path, { headers, signal }) {
      const p = pipe(signal);
      const s: Stream = { ...p, path, headers, signal };
      streams.push(s);
      const custom = hooks.open?.(streams.length - 1);
      if (custom instanceof Error) throw custom;
      return { status: 200, headers: new Headers({ "Content-Type": "text/event-stream" }), url: path, body: p.body, ...custom };
    },
  };
  const diags: { code: string; message: string }[] = [];
  const events: ClientEvent[] = [];
  const client = createRuntime({
    baseUrl: "https://api.test",
    catalog: catalogJson,
    platform: "web",
    transport,
    scheduler: c.scheduler,
    random: () => rnd.value,
    streaming: { channels: true },
    onDiagnostic: (d) => diags.push(d),
    ...options,
  });
  client.observe((ev) => events.push(ev));
  /** Batches applied from channels, in order. */
  const channelOps = {
    get paths() {
      return events.flatMap((ev) => (ev.type === "ops" && ev.source === "channel" ? [ev.path] : []));
    },
  };
  const open = async (path: string, visible = true) => {
    await vi.waitFor(() => expect(client.obs).not.toBeNull()); // the observation chunk
    const s = client.openView(path, host());
    if (!visible) s.setVisible(false);
    await s.load();
    await c.advance(0);
    return s;
  };
  const hello = (s: Stream, extra: Record<string, unknown> = {}, retry = 1000) => s.push(`retry: ${retry}\n\ndata: ${JSON.stringify(extra)}\n\n`);
  const send = (s: Stream, msg: unknown) => s.push(`data: ${JSON.stringify(msg)}\n\n`);
  return { client, clock: c, rnd, streams, loads, hooks, diags, events, channelOps, open, hello, send };
}

describe("SSE parser", () => {
  const run = (chunks: string[]) => {
    const data: string[] = [];
    const retry: number[] = [];
    const p = new SseParser({ onData: (d) => data.push(d), onRetry: (ms) => retry.push(ms) });
    for (const c of chunks) p.push(c);
    return { data, retry };
  };

  it("handles LF, CRLF, and CR line ends split across chunks", () => {
    expect(run(["data: a\n\n", "data: b\r", "\n\r\ndata: c\r\rdata: d\n", "\n"]).data).toEqual(["a", "b", "c", "d"]);
    expect(run(["da", "ta:", " x", "\r", "\n", "\r", "\n"]).data).toEqual(["x"]);
  });

  it("ignores comments, event and id fields, and unknown fields; joins multi-line data", () => {
    const r = run([": ping\n\n", "event: x\nid: 7\nfoo: bar\ndata: 1\ndata:2\n\n", ":\n"]);
    expect(r.data).toEqual(["1\n2"]);
  });

  it("reports numeric retry fields only, strips a BOM, and discards an unterminated event", () => {
    const r = run(["﻿retry: 2500\nretry: soon\n\n", 'data: {"a":1}\n\n', "data: half"]);
    expect(r.retry).toEqual([2500]);
    expect(r.data).toEqual(['{"a":1}']);
  });

  it("treats a field without a colon as an empty value and keeps colons inside values", () => {
    expect(run(["data\n\n", "data: a:b\n\n"]).data).toEqual(["", "a:b"]);
  });
});

describe("channel names on the wire", () => {
  it("percent-encodes each name on its own", () => {
    expect(channelsParam(["order/881", "a,b", "ü x", "c:d"])).toBe("order%2F881,a%2Cb,%C3%BC%20x,c%3Ad");
    expect(
      lastEventId([
        ["a:b/c", 4],
        ["x,y", 7],
      ]),
    ).toBe("a%3Ab%2Fc:4,x%2Cy:7");
  });
});

describe("channel connection", () => {
  it("opens one connection on the first subscription, with the standard headers and percent-encoded channels", async () => {
    const e = env({ "/a": page("/a", ["order/1", "a,b"]) });
    await e.client.channels!.ready;
    expect(e.client.channels!.getSnapshot().state).toBe("idle");
    await e.open("/a");
    expect(e.streams).toHaveLength(1);
    expect(e.streams[0]!.path).toBe("/_viewdat/stream?channels=order%2F1,a%2Cb");
    expect(e.streams[0]!.headers).toEqual({ Accept: "text/event-stream" });
    expect(e.client.channels!.getSnapshot().state).toBe("connecting");
    e.hello(e.streams[0]!, { recoveryWindow: 2000 });
    await flush();
    expect(e.client.channels!.getSnapshot()).toEqual({ state: "open", channels: ["order/1", "a,b"] });
  });

  it("applies a channel batch to every subscribed view, tolerating missing targets, and ignores duplicates", async () => {
    const e = env({ "/a": page("/a", ["order/1"]), "/b": page("/b", ["order/1", "chat/x"], ["status", "msgs"]) });
    await e.client.channels!.ready;
    const a = await e.open("/a");
    let s = e.streams[0]!;
    e.hello(s);
    e.send(s, { channel: "order/1", seq: 0, ops: [] });
    await flush();
    const b = await e.open("/b");
    await e.clock.advance(0);
    // The new channel replaces the connection (§2.2.1), keeping the baseline of the old one.
    expect(e.streams).toHaveLength(2);
    expect(e.streams[0]!.signal.aborted).toBe(true);
    expect(e.streams[1]!.path).toBe("/_viewdat/stream?channels=order%2F1,chat%2Fx");
    expect(e.streams[1]!.headers["Last-Event-ID"]).toBe("order%2F1:0");
    s = e.streams[1]!;
    e.hello(s);

    e.send(s, { channel: "order/1", seq: 1, ops: [{ op: "update", id: "status", props: { text: "shipped" } }] });
    e.send(s, { channel: "order/1", seq: 1, ops: [{ op: "update", id: "status", props: { text: "dup" } }] });
    e.send(s, {
      channel: "chat/x",
      seq: 1,
      ops: [
        { op: "update", id: "msgs", props: { text: "hi" } },
        { op: "update", id: "nope", props: {} },
      ],
    });
    await flush();
    expect(a.getSnapshot().store!.getNode("status")!.props).toEqual({ text: "shipped" });
    expect(b.getSnapshot().store!.getNode("status")!.props).toEqual({ text: "shipped" });
    expect(b.getSnapshot().store!.getNode("msgs")!.props).toEqual({ text: "hi" });
    expect(e.channelOps.paths).toEqual(["/a", "/b", "/b"]);
    expect(e.loads).toEqual(["/a", "/b"]); // no recovery refresh
  });

  it("on a gap, staggers recovery refreshes over recoveryWindow, merges them, and marks hidden views stale", async () => {
    const e = env({ "/a": page("/a", ["order/1"]), "/b": page("/b", ["order/1"]) });
    await e.client.channels!.ready;
    const a = await e.open("/a");
    const b = await e.open("/b", false);
    const s = e.streams[0]!;
    e.hello(s, { recoveryWindow: 2000 });
    e.send(s, { channel: "order/1", seq: 1, ops: [] });
    await flush();
    e.send(s, { channel: "order/1", seq: 3, ops: [{ op: "update", id: "status", props: { text: "skipped" } }] });
    e.send(s, { channel: "order/1", seq: 5, ops: [] });
    await flush();
    expect(a.getSnapshot().store!.getNode("status")!.props).toEqual({ text: "-" }); // the gap batch isn't applied
    expect(b.getSnapshot().stale).toBe(true);
    expect(e.clock.pending()).toContain(1000); // random 0.5 × 2000, one timer for two gaps
    expect(e.clock.pending().filter((ms) => ms === 1000)).toHaveLength(1);
    expect(e.loads).toEqual(["/a", "/b"]);
    await e.clock.advance(1000);
    expect(e.loads).toEqual(["/a", "/b", "/a"]);
    b.setVisible(true);
    await flush();
    expect(e.loads).toEqual(["/a", "/b", "/a", "/b"]);
    // Recoveries are reported to observers only, not as console diagnostics.
    expect(e.diags.filter((d) => d.code === "recovery_refresh")).toEqual([]);
    expect(e.events.filter((ev) => ev.type === "diagnostic" && ev.code === "recovery_refresh").map((ev) => (ev as { message: string }).message)).toContain(
      "recovery refresh (channel_gap order/1)",
    );
  });

  it("reconnects with Last-Event-ID built from the highest seq per channel, and ignores replayed duplicates", async () => {
    const e = env({ "/a": page("/a", ["a:b/c", "x,y"]) });
    await e.client.channels!.ready;
    const a = await e.open("/a");
    const s = e.streams[0]!;
    e.hello(s);
    e.send(s, { channel: "a:b/c", seq: 4, ops: [] });
    e.send(s, { channel: "x,y", seq: 6, ops: [] });
    e.send(s, { channel: "x,y", seq: 7, ops: [{ op: "update", id: "status", props: { text: "7" } }] });
    s.end();
    await flush();
    expect(e.client.channels!.getSnapshot().state).toBe("reconnecting");
    expect(e.clock.pending()).toEqual([500]);
    await e.clock.advance(500);
    const s2 = e.streams[1]!;
    expect(s2.headers["Last-Event-ID"]).toBe("a%3Ab%2Fc:4,x%2Cy:7");
    e.hello(s2);
    e.send(s2, { channel: "x,y", seq: 7, ops: [{ op: "update", id: "status", props: { text: "dup" } }] });
    e.send(s2, { channel: "x,y", seq: 8, ops: [{ op: "update", id: "status", props: { text: "8" } }] });
    await flush();
    expect(a.getSnapshot().store!.getNode("status")!.props).toEqual({ text: "8" });
    expect(e.loads).toEqual(["/a"]);
  });

  it("reports forbidden channels and drops them, also on reconnect", async () => {
    const e = env({ "/a": page("/a", ["order/1", "chat/secret"]) });
    await e.client.channels!.ready;
    await e.open("/a");
    const s = e.streams[0]!;
    e.hello(s);
    e.send(s, { channel: "order/1", seq: 0, ops: [] });
    e.send(s, { channel: "chat/secret", error: { code: "forbidden" } });
    await flush();
    expect(e.diags.find((d) => d.code === "channel_forbidden")!.message).toContain("chat/secret");
    expect(e.client.channels!.getSnapshot().channels).toEqual(["order/1"]);
    s.end();
    await e.clock.advance(1000);
    expect(e.streams[1]!.path).toBe("/_viewdat/stream?channels=order%2F1");
  });

  it("replaces the connection once for changes made together, carrying the full set and the baselines", async () => {
    const e = env({ "/a": page("/a", ["a"]), "/b": page("/b", ["b"]), "/c": page("/c", ["c"]) });
    await e.client.channels!.ready;
    await e.open("/a");
    const s = e.streams[0]!;
    // /b subscribes while the connection is still waiting for its hello: it is replaced, not changed.
    await e.open("/b");
    await e.clock.advance(0);
    expect(e.streams).toHaveLength(2);
    expect(s.signal.aborted).toBe(true);
    expect(e.streams[1]!.path).toBe("/_viewdat/stream?channels=a,b");
    e.hello(e.streams[1]!);
    await flush();
    // Two views loading together, plus subscribe ops: one new connection.
    const c1 = e.client.openView("/c", host());
    const c2 = e.client.openView("/c", host());
    await Promise.all([c1.load(), c2.load()]);
    await c1.applyBatch(
      [
        { op: "subscribe", channel: "d" },
        { op: "subscribe", channel: "e" },
      ],
      "local",
    );
    await e.clock.advance(0);
    expect(e.streams).toHaveLength(3);
    expect(e.streams[2]!.path).toBe("/_viewdat/stream?channels=a,d,b,e,c");
  });

  it("a reconnect for additions uses no backoff and doesn't reset it", async () => {
    const e = env({ "/a": page("/a", ["a"]), "/b": page("/b", ["b"]) });
    e.rnd.value = 1;
    await e.client.channels!.ready;
    await e.open("/a");
    e.hello(e.streams[0]!, {}, 1000);
    await flush();
    e.streams[0]!.end(); // one failed attempt: the next delay is 2 s
    await flush();
    expect(e.clock.pending()).toEqual([1000]);
    await e.clock.advance(1000);
    e.hello(e.streams[1]!, {}, 1000);
    await flush();
    await e.open("/b"); // an addition: reconnects at once
    await e.clock.advance(0);
    expect(e.streams).toHaveLength(3);
    expect(e.clock.pending()).toEqual([]); // no backoff wait
    e.hello(e.streams[2]!, {}, 1000);
    await flush();
    expect(e.clock.pending()).toEqual([60_000]); // the stable timer only
    e.streams[2]!.end();
    await flush();
    expect(e.clock.pending()).toEqual([2000]); // the failure count survived the addition
  });

  it("releasing channels changes nothing on the wire, and messages for released channels are ignored", async () => {
    const e = env({ "/a": page("/a", ["a", "b"]) });
    await e.client.channels!.ready;
    const a = await e.open("/a");
    const s = e.streams[0]!;
    e.hello(s);
    e.send(s, { channel: "a", seq: 0, ops: [] });
    e.send(s, { channel: "b", seq: 0, ops: [] });
    await flush();
    await a.applyBatch([{ op: "unsubscribe", channel: "b" }], "local");
    await e.clock.advance(0);
    expect(e.streams).toHaveLength(1);
    expect(e.client.channels!.getSnapshot().channels).toEqual(["a", "b"]); // still held, lingering
    e.send(s, { channel: "b", seq: 1, ops: [{ op: "update", id: "status", props: { text: "x" } }] });
    await flush();
    expect(e.channelOps.paths).toEqual([]);
    expect(a.getSnapshot().store!.getNode("status")!.props).toEqual({ text: "-" });
    // Re-subscribed during the linger: the baseline didn't move, so the next message is a gap.
    await a.applyBatch([{ op: "subscribe", channel: "b" }], "local");
    await e.clock.advance(0);
    expect(e.streams).toHaveLength(1);
    e.send(s, { channel: "b", seq: 3, ops: [] });
    await flush();
    expect(e.diags.map((d) => d.code)).not.toContain("channel_error");
    expect(e.events.some((ev) => ev.type === "diagnostic" && ev.code === "recovery_refresh")).toBe(true);
  });

  it("a released channel is dropped at the next reconnect", async () => {
    const e = env({ "/a": page("/a", ["a", "b"]), "/c": page("/c", ["c"]) });
    await e.client.channels!.ready;
    const a = await e.open("/a");
    e.hello(e.streams[0]!);
    await flush();
    await a.applyBatch([{ op: "unsubscribe", channel: "b" }], "local");
    await e.open("/c");
    await e.clock.advance(0);
    expect(e.streams[1]!.path).toBe("/_viewdat/stream?channels=a,c");
  });

  it("lingers 30 s after the last release, then closes; a re-subscribe within it costs nothing", async () => {
    const e = env({ "/a": page("/a", ["a"]) });
    await e.client.channels!.ready;
    const a = await e.open("/a");
    const s = e.streams[0]!;
    e.hello(s);
    await flush();
    a.dispose();
    await e.clock.advance(20_000);
    const again = await e.open("/a"); // back within the linger time
    await e.clock.advance(20_000);
    expect(e.streams).toHaveLength(1);
    again.dispose();
    s.push(": ping\n\n");
    await e.clock.advance(29_999);
    expect(s.signal.aborted).toBe(false);
    await e.clock.advance(1);
    expect(s.signal.aborted).toBe(true);
    expect(e.client.channels!.getSnapshot().state).toBe("idle");
    // The next subscription opens it again.
    await e.open("/a");
    expect(e.streams).toHaveLength(2);
  });

  it("a 401 on connect halts until a new channel is wanted (a release changes nothing)", async () => {
    const onUnauthorized = vi.fn();
    const e = env({ "/a": page("/a", ["a"]), "/b": page("/b", ["b"]) }, { onUnauthorized });
    e.hooks.open = (n) => (n === 0 ? { status: 401 } : undefined);
    await e.client.channels!.ready;
    const a = await e.open("/a");
    expect(onUnauthorized).toHaveBeenCalledOnce();
    expect(e.client.channels!.getSnapshot().state).toBe("unauthorized");
    a.dispose();
    await e.clock.advance(120_000);
    expect(e.streams).toHaveLength(1);
    await e.open("/b");
    await e.clock.advance(0);
    expect(e.streams).toHaveLength(2);
    expect(e.streams[1]!.path).toBe("/_viewdat/stream?channels=b");
  });

  it("backs off with full jitter from retry:, doubling to a 30 s cap, and resets after 60 s open", async () => {
    const e = env({ "/a": page("/a", ["a"]) });
    e.rnd.value = 1; // the top of each jitter range
    await e.client.channels!.ready;
    await e.open("/a");
    e.hello(e.streams[0]!, {}, 1500);
    await flush();
    e.hooks.open = () => new Error("offline");
    e.streams[0]!.end();
    const delays: number[] = [];
    for (let i = 0; i < 7; i++) {
      await flush();
      delays.push(...e.clock.pending());
      await e.clock.advance(e.clock.pending()[0]!);
    }
    expect(delays).toEqual([1500, 3000, 6000, 12_000, 24_000, 30_000, 30_000]);
    e.hooks.open = undefined;
    await flush();
    await e.clock.advance(e.clock.pending()[0]!);
    const s = e.streams.at(-1)!;
    e.hello(s, {}, 1500);
    await e.clock.advance(30_000);
    s.push(": ping\n\n");
    await e.clock.advance(30_000);
    s.end();
    await flush();
    expect(e.clock.pending()).toEqual([1500]);
  });

  it("honors Retry-After on 429/503 connects", async () => {
    const e = env({ "/a": page("/a", ["a"]) });
    e.rnd.value = 0;
    e.hooks.open = (n) => (n === 0 ? { status: 503, headers: new Headers({ "Retry-After": "10" }) } : undefined);
    await e.client.channels!.ready;
    await e.open("/a");
    expect(e.clock.pending()).toEqual([10_000]);
    await e.clock.advance(10_000);
    expect(e.streams).toHaveLength(2);
  });

  it("stops on 404 (no streaming support) and ignores subscriptions", async () => {
    const e = env({ "/a": page("/a", ["a"]), "/b": page("/b", ["b"]) });
    e.hooks.open = () => ({ status: 404 });
    await e.client.channels!.ready;
    await e.open("/a");
    await e.open("/b");
    await e.clock.advance(60_000);
    expect(e.streams).toHaveLength(1);
    expect(e.client.channels!.getSnapshot().state).toBe("unsupported");
  });

  it("refreshAll refreshes views and reconnects the stream; the last release closes it", async () => {
    const e = env({ "/a": page("/a", ["a"]) });
    await e.client.channels!.ready;
    const release = e.client.retain();
    await e.open("/a");
    e.hello(e.streams[0]!);
    await flush();
    e.client.refreshAll("locale");
    await flush();
    expect(e.streams).toHaveLength(2);
    expect(e.streams[0]!.signal.aborted).toBe(true);
    expect(e.loads).toEqual(["/a", "/a"]);
    release();
    release();
    expect(e.streams[1]!.signal.aborted).toBe(true);
    expect(e.client.channels!.getSnapshot().state).toBe("idle");
  });

  it("is null when channels are off, and views attached before the code loads are handed over", async () => {
    const off = createRuntime({ baseUrl: "https://x", catalog: catalogJson, platform: "web", transport: {} as Transport });
    expect(off.channels).toBeNull();
    const e = env({ "/a": page("/a", ["a"]) });
    const s = e.client.openView("/a", host());
    await s.load();
    await e.client.channels!.ready;
    await e.clock.advance(0);
    expect(e.streams).toHaveLength(1);
  });
});

describe("channel hardening", () => {
  it("SSE parser: a line without a newline, or an event's data, past maxBytes stops it with onError", () => {
    const errors: string[] = [];
    const data: string[] = [];
    const p = new SseParser({ maxBytes: 16, onData: (d) => data.push(d), onError: (m) => errors.push(m) });
    for (let i = 0; i < 10; i++) p.push("xx"); // a field line that never ends
    expect(errors).toEqual(["SSE line exceeds 16 bytes"]);
    p.push("\n\ndata: late\n\n");
    expect(data).toEqual([]); // ignored after the error
    const q = new SseParser({ maxBytes: 16, onData: (d) => data.push(d), onError: (m) => errors.push(m) });
    q.push("data: 12345678\ndata: 12345678\n\n");
    expect(errors.at(-1)).toBe("SSE event exceeds 16 bytes");
  });

  it("SSE parser is linear in the stream however it is chunked", () => {
    const data: string[] = [];
    const p = new SseParser({ maxBytes: 2 * 1024 * 1024, onData: (d) => data.push(d) });
    const t = performance.now();
    p.push("data: ");
    for (let i = 0; i < 20_000; i++) p.push("x".repeat(50)); // one 1 MB line in 50-byte chunks
    p.push("\n\n");
    expect(data[0]!.length).toBe(1_000_000);
    expect(performance.now() - t).toBeLessThan(1500);
  });

  it("drops a connection whose stream passes the payload limit without a newline, and reconnects", async () => {
    const e = env({ "/a": page("/a", ["a"]) }, { limits: { payloadBytes: 1024 } });
    e.rnd.value = 0;
    await e.client.channels!.ready;
    await e.open("/a");
    e.hello(e.streams[0]!);
    await flush();
    for (let i = 0; i < 30; i++) e.streams[0]!.push("x".repeat(50));
    await flush();
    expect(e.streams[0]!.signal.aborted).toBe(true);
    expect(e.diags.map((d) => d.code)).toContain("limit_exceeded");
    await e.clock.advance(1000);
    expect(e.streams).toHaveLength(2);
  });

  it("clamps retry: 0 to 250 ms", async () => {
    const e = env({ "/a": page("/a", ["a"]) });
    e.rnd.value = 1;
    await e.client.channels!.ready;
    await e.open("/a");
    e.hello(e.streams[0]!, {}, 0);
    await flush();
    e.streams[0]!.end();
    await flush();
    expect(e.clock.pending()).toEqual([250]);
  });

  it("caps Retry-After at 30 s", async () => {
    const e = env({ "/a": page("/a", ["a"]) });
    e.rnd.value = 0;
    e.hooks.open = (n) => (n === 0 ? { status: 429, headers: new Headers({ "Retry-After": "86400" }) } : undefined);
    await e.client.channels!.ready;
    await e.open("/a");
    expect(e.clock.pending()).toEqual([30_000]);
  });

  it("drops a channel whose name a URL can't hold, and keeps the others", async () => {
    const e = env({ "/a": page("/a", ["acme/\ud83d", "mine"]) });
    await e.client.channels!.ready;
    await e.open("/a");
    expect(e.streams.map((s) => s.path)).toEqual(["/_viewdat/stream?channels=mine"]);
    expect(e.diags.filter((d) => d.code === "channel_error")).toHaveLength(1);
  });

  it("alternates between the channels documents list and the ones ops added", async () => {
    const e = env({ "/a": page("/a", ["a"]), "/b": page("/b", ["b"]) });
    await e.client.channels!.ready;
    const a = await e.open("/a");
    await a.applyBatch(
      Array.from({ length: 3 }, (_, i) => ({ op: "subscribe" as const, channel: `x${i}` })),
      "event",
    );
    await e.clock.advance(0);
    await e.open("/b");
    expect(e.streams.at(-1)!.path).toBe("/_viewdat/stream?channels=a,x0,b,x1,x2");
  });

  it("lets views, and the first parts of names that ops added, take turns", async () => {
    const e = env({ "/a": page("/a", ["acme/1", "acme/2", "acme/3"]), "/b": page("/b", ["b1", "acme/2", "b2"]) });
    await e.client.channels!.ready;
    const a = await e.open("/a");
    const b = await e.open("/b");
    const add = (channel: string) => ({ op: "subscribe" as const, channel });
    await a.applyBatch(["acme/x", "acme/y", "acme/z"].map(add), "event");
    await b.applyBatch(["order/1", "order/2"].map(add), "event");
    await e.clock.advance(0);
    const asked = e.streams.at(-1)!.path.split("=")[1]!.split(",").map(decodeURIComponent);
    expect(asked).toEqual(["acme/1", "acme/x", "b1", "order/1", "acme/2", "acme/y", "acme/3", "order/2", "b2", "acme/z"]);
  });

  it("first asks without Last-Event-ID when a request is too long, and refreshes what missed a batch", async () => {
    const e = env({ "/a": page("/a", ["a", "b"]) });
    e.rnd.value = 0;
    await e.client.channels!.ready;
    await e.open("/a");
    e.hello(e.streams[0]!);
    e.send(e.streams[0]!, { channel: "a", seq: 4, ops: [] });
    await flush();
    e.hooks.open = (n) => (n === 1 ? { status: 431 } : undefined);
    e.streams[0]!.end();
    await flush();
    await e.clock.advance(1000);
    await e.clock.advance(1000);
    expect(e.streams.map((s) => s.path.split("=")[1])).toEqual(["a,b", "a,b", "a,b"]);
    expect(e.streams.map((s) => s.headers["Last-Event-ID"])).toEqual([undefined, "a:4", undefined]);
    // One batch was missed meanwhile: its `seq` alone would look like the next message.
    const loads = e.loads.length;
    e.hello(e.streams[2]!);
    e.send(e.streams[2]!, { channel: "a", seq: 5, ops: [], age: 0 });
    await flush();
    await e.clock.advance(10_000);
    expect(e.loads.length).toBe(loads + 1);
  });

  it("asks for half as many channels when they are too long for a request, never the same ones forever", async () => {
    const e = env({ "/a": page("/a", ["a", "b", "c", "d", "e"]) });
    e.hooks.open = (n) => (n < 2 ? { status: n ? 414 : 431 } : undefined);
    await e.client.channels!.ready;
    await e.open("/a");
    await e.clock.advance(1000);
    await e.clock.advance(2000);
    expect(e.streams.map((s) => s.path.split("=")[1])).toEqual(["a,b,c,d,e", "a,b", "a"]);
    e.hello(e.streams[2]!);
    await flush();
    expect(e.client.channels!.getSnapshot()).toEqual({ state: "open", channels: ["a"] });
    // Not even one fits: it stops asking.
    const none = env({ "/a": page("/a", ["a"]) });
    none.hooks.open = () => ({ status: 431 });
    await none.client.channels!.ready;
    await none.open("/a");
    await none.clock.advance(60_000);
    expect(none.streams).toHaveLength(1);
  });

  it("a late error for a channel released meanwhile doesn't block subscribing to it again", async () => {
    const e = env({ "/a": page("/a", ["a", "b"]), "/b": page("/b", ["b"]) });
    await e.client.channels!.ready;
    const a = await e.open("/a");
    const s = e.streams[0]!;
    e.hello(s);
    await flush();
    await a.applyBatch([{ op: "unsubscribe", channel: "b" }], "local");
    await e.clock.advance(30_000);
    e.send(s, { channel: "b", error: { code: "forbidden" } }); // arrives after the release
    await flush();
    await e.open("/b");
    await e.clock.advance(0);
    expect(e.streams.at(-1)!.path).toBe("/_viewdat/stream?channels=a,b");
  });

  it("close() cancels a queued subscription flush, so it can't reopen the connection", async () => {
    const e = env({ "/a": page("/a", ["a"]) });
    await e.client.channels!.ready;
    const s = e.client.openView("/a", host());
    await s.load(); // queues a flush (zero-delay timer)
    e.client.channels!.close();
    await e.clock.advance(0);
    expect(e.streams).toHaveLength(0);
    expect(e.client.channels!.getSnapshot().state).toBe("idle");
  });
});

describe("recovery refreshes", () => {
  it("the first is immediate, and ones that follow closely wait longer and longer", async () => {
    const e = env({ "/a": page("/a", []) });
    const a = await e.open("/a");
    const delays: number[][] = [];
    for (let i = 0; i < 6; i++) {
      a.recover("conflict");
      delays.push(e.clock.pending());
      await e.clock.advance(8000);
    }
    expect(delays).toEqual([[], [500], [1000], [2000], [4000], [4000]]); // random 0.5
    expect(e.loads).toHaveLength(7);
  });

  it("spreads the ones an invalid channel batch causes over recoveryWindow", async () => {
    const e = env({ "/a": page("/a", ["order/1"]) });
    await e.client.channels!.ready;
    await e.open("/a");
    e.hello(e.streams[0]!, { recoveryWindow: 6000 });
    e.send(e.streams[0]!, { channel: "order/1", seq: 0, ops: [] });
    e.send(e.streams[0]!, { channel: "order/1", seq: 1, ops: [{ op: "nope" }] });
    await flush();
    expect(e.clock.pending()).toContain(3000);
    expect(e.loads).toEqual(["/a"]);
  });
});

describe("a silent connection", () => {
  it("reconnects after 45 s without a byte, also while connecting; a ping is enough to keep it", async () => {
    const e = env({ "/a": page("/a", ["order/1"]) });
    await e.client.channels!.ready;
    await e.open("/a");
    const s = e.streams[0]!;
    e.hello(s);
    await e.clock.advance(40_000);
    s.push(": ping\n\n");
    await e.clock.advance(40_000);
    expect(s.signal.aborted).toBe(false);
    await e.clock.advance(10_000);
    expect(s.signal.aborted).toBe(true);
    expect(e.streams).toHaveLength(2);
    await e.clock.advance(50_000); // this one never says hello
    expect(e.streams[1]!.signal.aborted).toBe(true);
    expect(e.streams).toHaveLength(3);
  });
});

describe("updates a document may have missed (§2.2.1)", () => {
  const text = (v: { getSnapshot(): { store: { getNode(id: string): { props?: unknown } | undefined } | null } }) =>
    v.getSnapshot().store!.getNode("status")?.props;

  it("refreshes a view when its channel published after the document was requested", async () => {
    const docs = { "/a": page("/a", ["order/1"]) };
    const e = env(docs);
    await e.client.channels!.ready;
    const a = await e.open("/a");
    e.hello(e.streams[0]!);
    docs["/a"].root!.children![0] = { type: "Text", id: "status", props: { text: "shipped" } };
    e.send(e.streams[0]!, { channel: "order/1", seq: 7, ops: [], age: 0 });
    await flush();
    expect(e.loads).toEqual(["/a", "/a"]);
    expect(text(a)).toEqual({ text: "shipped" });
  });

  it("doesn't refresh when the last publish was earlier, or the channel has been quiet", async () => {
    const e = env({ "/a": page("/a", ["order/1", "order/2"]) });
    await e.client.channels!.ready;
    await e.open("/a");
    e.hello(e.streams[0]!);
    e.send(e.streams[0]!, { channel: "order/1", seq: 7, ops: [], age: 64_000 });
    e.send(e.streams[0]!, { channel: "order/2", seq: 3, ops: [] });
    await flush();
    expect(e.loads).toEqual(["/a"]);
  });

  it("refreshes a view that loaded while a channel another view holds published", async () => {
    const docs = { "/a": page("/a", ["order/1"]), "/b": page("/b", ["order/1"]) };
    const e = env(docs);
    await e.client.channels!.ready;
    await e.open("/a");
    const s = e.streams[0]!;
    e.hello(s);
    e.send(s, { channel: "order/1", seq: 1, ops: [], age: 64_000 });
    await flush();
    const load = e.client.transport.loadDocument;
    e.client.transport.loadDocument = async (path, o) => {
      const r = await load(path, o);
      e.client.transport.loadDocument = load;
      e.send(s, { channel: "order/1", seq: 2, ops: [{ op: "update", id: "status", props: { text: "shipped" } }] });
      await flush();
      return r;
    };
    await e.open("/b");
    await flush();
    expect(e.loads).toEqual(["/a", "/b", "/b"]);
  });

  it("keeps batches that arrive while a refresh is in flight, whether or not its document has them", async () => {
    const e = env({ "/a": page("/a", ["order/1"]) });
    await e.client.channels!.ready;
    const a = await e.open("/a");
    const s = e.streams[0]!;
    e.hello(s);
    e.send(s, { channel: "order/1", seq: 1, ops: [] });
    await flush();
    const load = e.client.transport.loadDocument;
    const row = { type: "Text", id: "row", props: { text: "new" } };
    for (const included of [false, true]) {
      e.client.transport.loadDocument = async (path, o) => {
        const r = await load(path, o);
        if (included && r.kind === "document") r.document.root!.children!.push(structuredClone(row));
        e.send(s, {
          channel: "order/1",
          seq: included ? 3 : 2,
          ops: [
            { op: "remove", id: "row" },
            { op: "insert", parent: "root", nodes: [row] },
            { op: "update", id: "status", props: { text: `shipped ${included}` } },
          ],
        });
        await flush();
        return r;
      };
      a.refresh({ kind: "explicit" });
      await flush();
      await flush();
      expect(text(a)).toEqual({ text: `shipped ${included}` });
      expect(
        a
          .getSnapshot()
          .store!.getRoot()!
          .children!.map((n) => n.id),
      ).toEqual(["status", "row"]);
    }
    expect(e.diags.filter((d) => d.code === "invalid_batch")).toEqual([]);
  });

  it("keeps a subscription, and refreshes again for inserted nodes without ids, from a batch during a refresh", async () => {
    const e = env({ "/a": page("/a", ["order/1"]) });
    await e.client.channels!.ready;
    const a = await e.open("/a");
    const load = e.client.transport.loadDocument;
    e.client.transport.loadDocument = async (path, o) => {
      const r = await load(path, o);
      e.client.transport.loadDocument = load;
      await a.applyBatch(
        [
          { op: "subscribe", channel: "chat/1" },
          { op: "insert", parent: "root", nodes: [{ type: "Text", props: { text: "x" } }] },
        ],
        "event",
      );
      return r;
    };
    a.refresh({ kind: "explicit" });
    await flush();
    expect(a.getSnapshot().store!.getSubscriptions()).toEqual(["order/1", "chat/1"]);
    expect(a.getSnapshot().store!.getRoot()!.children).toHaveLength(1); // not inserted twice
    expect(e.loads).toEqual(["/a", "/a"]);
    await e.clock.advance(3000);
    expect(e.loads).toEqual(["/a", "/a", "/a"]);
  });

  it("follows a lingering channel, so coming back to it isn't a gap", async () => {
    const e = env({ "/a": page("/a", ["order/1"]), "/b": page("/b", []) });
    await e.client.channels!.ready;
    const a = await e.open("/a");
    const s = e.streams[0]!;
    e.hello(s);
    e.send(s, { channel: "order/1", seq: 1, ops: [] });
    await flush();
    a.dispose();
    e.send(s, { channel: "order/1", seq: 2, ops: [] });
    e.send(s, { channel: "order/1", seq: 3, ops: [] });
    await flush();
    await new Promise((r) => setTimeout(r, 2)); // the document is requested after the last batch
    const again = await e.open("/a");
    e.send(s, { channel: "order/1", seq: 4, ops: [{ op: "update", id: "status", props: { text: "live" } }] });
    await flush();
    expect(text(again)).toEqual({ text: "live" });
    expect(e.loads).toEqual(["/a", "/a"]);
  });
});
