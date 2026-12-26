import { afterEach, describe, expect, it, vi } from "vitest";
import type { Document, Op } from "@viewdat/protocol";
import type { StreamLine } from "@viewdat/client";
import { createRuntime, ndjsonLines, PROGRESSIVE_ACCEPT, type RuntimeOptions } from "@viewdat/client/internal";
import { catalog, flush, host } from "./fixtures.js";

const withSkeletons = {
  ...catalog,
  components: {
    ...catalog.components,
    Skeleton: { since: 1, props: { type: "object" } },
    Grid: { since: 1, props: { type: "object" }, children: true },
  },
};

const NDJSON = "application/vnd.viewdat+ndjson";

const first = (extra: Partial<Document> = {}): Document => ({
  viewdat: "1.0",
  path: "/home",
  root: {
    type: "Stack",
    id: "root",
    children: [
      { type: "TextField", id: "q", props: { value: { $state: "q" } } },
      { type: "Text", id: "hdr", props: { text: "Hi" } },
      { type: "Skeleton", id: "recs" },
      { type: "Skeleton", id: "deals" },
    ],
  },
  state: { q: "" },
  deferred: ["recs", "deals"],
  ...extra,
});

const line = (v: unknown) => `${JSON.stringify(v)}\n`;
const replace = (id: string, type = "Grid"): { ops: Op[] } => ({ ops: [{ op: "replace", id, node: { type, id } }] });

/** A response whose body the test writes to; aborting the request errors the body. */
function streamed(headers: Record<string, string> = { "Content-Type": NDJSON }, status = 200) {
  let ctl!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start: (c) => void (ctl = c) });
  const enc = new TextEncoder();
  let closed = false;
  return {
    response: new Response(body, { status, headers }),
    push: (s: string | Uint8Array) => !closed && ctl.enqueue(typeof s === "string" ? enc.encode(s) : s),
    end: () => {
      if (!closed) ctl.close();
      closed = true;
    },
    error: (e: Error) => {
      if (!closed) ctl.error(e);
      closed = true;
    },
  };
}

type Streamed = ReturnType<typeof streamed>;

function env(responses: (Streamed | Response)[], options: Partial<RuntimeOptions> = {}) {
  const calls: { url: string; headers: Record<string, string> }[] = [];
  const queue = [...responses];
  const fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), headers: init?.headers as Record<string, string> });
    const next = queue.shift();
    if (!next) throw new Error("no more responses");
    if (next instanceof Response) return next;
    init?.signal?.addEventListener("abort", () => {
      const e = new Error("aborted");
      e.name = "AbortError";
      next.error(e);
    });
    return next.response;
  }) as unknown as typeof globalThis.fetch;
  const diags: { code: string; message: string }[] = [];
  const opsSeen: { ops: readonly Op[]; source: string }[] = [];
  const incomplete: { path: string; deferred: readonly string[] }[] = [];
  const client = createRuntime({
    baseUrl: "https://api.test",
    catalog: withSkeletons,
    platform: "web",
    fetch,
    streaming: { progressive: true },
    onDiagnostic: (d) => diags.push(d),
    onIncomplete: (i) => incomplete.push(i),
    ...options,
  });
  client.observe((e) => e.type === "ops" && opsSeen.push({ ops: e.ops, source: e.source }));
  const view = client.openView("/home", host());
  return { client, view, calls, diags, opsSeen, incomplete };
}

async function collect(chunks: string[], max = 1024): Promise<StreamLine[]> {
  const out: StreamLine[] = [];
  for await (const l of ndjsonLines(
    (async function* () {
      yield* chunks;
    })(),
    max,
  ))
    out.push(l);
  return out;
}

describe("NDJSON line splitting", () => {
  it("joins lines split across chunks and splits several lines in one chunk", async () => {
    const lines = await collect(['{"a":', '1}\n{"b"', ':2}\n{"c":3}\n', '{"d":4}']);
    expect(lines).toEqual([
      { ok: true, value: { a: 1 } },
      { ok: true, value: { b: 2 } },
      { ok: true, value: { c: 3 } },
      { ok: true, value: { d: 4 } },
    ]);
  });

  it("accepts CRLF and skips blank lines", async () => {
    expect(await collect(['{"a":1}\r', "\n\r\n\n", '{"b":2}\r\n'])).toEqual([
      { ok: true, value: { a: 1 } },
      { ok: true, value: { b: 2 } },
    ]);
  });

  it("ends with an error on invalid JSON", async () => {
    const lines = await collect(['{"a":1}\n', "nope\n", '{"b":2}\n']);
    expect(lines).toHaveLength(2);
    expect(lines[1]).toMatchObject({ ok: false, message: expect.stringContaining("invalid JSON") });
  });

  it("applies the payload limit per line, including a line still waiting for its newline", async () => {
    const ok = await collect([`${JSON.stringify({ s: "x".repeat(50) })}\n`, `${JSON.stringify({ s: "y".repeat(50) })}\n`], 64);
    expect(ok.every((l) => l.ok)).toBe(true);
    const tooLong = await collect([`{"s":"${"x".repeat(100)}`], 64);
    expect(tooLong).toEqual([{ ok: false, code: "limit_exceeded", message: "line exceeds 64 bytes" }]);
    // Multi-byte characters count as bytes, not code units.
    const wide = await collect([`{"s":"${"é".repeat(30)}"}\n`], 64);
    expect(wide).toEqual([{ ok: false, code: "limit_exceeded", message: "line exceeds 64 bytes" }]);
  });
});

describe("progressive documents", () => {
  it("sends the NDJSON Accept, installs line 1 at once, and resolves deferred ids by replace", async () => {
    const s = streamed();
    const { client, view, calls, opsSeen, incomplete } = env([s], { streaming: { progressive: true, channels: true } });
    await vi.waitFor(() => expect(client.obs).not.toBeNull()); // the observation chunk
    s.push(line(first()));
    await view.load();
    expect(calls[0]!.headers).toMatchObject({ Accept: PROGRESSIVE_ACCEPT });
    expect(PROGRESSIVE_ACCEPT).toBe("application/vnd.viewdat+ndjson, application/vnd.viewdat+json;q=0.9");
    let snap = view.getSnapshot();
    expect(snap.status).toBe("ready");
    expect(snap.deferred).toEqual(["recs", "deals"]);
    expect(snap.incomplete).toBe(false);

    s.push(line(replace("recs")));
    await flush();
    snap = view.getSnapshot();
    expect(snap.store!.getNode("recs")!.type).toBe("Grid");
    expect(snap.deferred).toEqual(["deals"]);
    expect(opsSeen.at(-1)!.source).toBe("stream");

    s.push(line(replace("deals")));
    s.end();
    await flush();
    snap = view.getSnapshot();
    expect(snap.deferred).toEqual([]);
    expect(snap.incomplete).toBe(false);
    expect(incomplete).toEqual([]);
  });

  it("decodes lines split anywhere, including inside a multi-byte character", async () => {
    const s = streamed();
    const { view } = env([s]);
    const bytes = new TextEncoder().encode(line(first()) + line({ ops: [{ op: "update", id: "hdr", props: { text: "héllo" } }] }));
    const cut = bytes.indexOf(0xc3) + 1; // between the two bytes of "é"
    s.push(bytes.slice(0, 7));
    s.push(bytes.slice(7, cut));
    const loading = view.load();
    s.push(bytes.slice(cut));
    await loading;
    await flush();
    expect(view.getSnapshot().store!.getNode("hdr")!.props).toEqual({ text: "héllo" });
  });

  it("skips ops whose targets an event already removed, without a recovery refresh", async () => {
    const s = streamed();
    const { view, calls, diags } = env([s]);
    s.push(line(first()));
    await view.load();
    await view.applyBatch([{ op: "remove", id: "recs" }], "local");
    // The removed placeholder is dropped from deferred.
    expect(view.getSnapshot().deferred).toEqual(["deals"]);
    s.push(line(replace("recs")));
    s.push(
      line({
        ops: [
          { op: "update", id: "gone", props: { a: 1 } },
          { op: "update", id: "hdr", props: { text: "Yo" } },
        ],
      }),
    );
    await flush();
    expect(view.getSnapshot().store!.has("recs")).toBe(false);
    expect(view.getSnapshot().store!.getNode("hdr")!.props).toEqual({ text: "Yo" });
    expect(calls).toHaveLength(1);
    expect(diags.filter((d) => d.code === "invalid_batch")).toEqual([]);
  });

  it("marks the view incomplete when the stream ends with ids deferred, and retry refreshes", async () => {
    const s = streamed();
    const s2 = streamed();
    const { view, incomplete, diags, calls } = env([s, s2]);
    s.push(line(first()));
    await view.load();
    s.push(line(replace("recs")));
    s.end();
    await flush();
    const snap = view.getSnapshot();
    expect(snap.incomplete).toBe(true);
    expect(snap.deferred).toEqual(["deals"]);
    expect(incomplete).toEqual([{ path: "/home", deferred: ["deals"], retry: expect.any(Function) }]);
    expect(diags.map((d) => d.code)).toContain("progressive_incomplete");

    // Retry: a refresh that keeps bound input.
    snap.store!.writeState("q", "shoes");
    s2.push(line(first({ state: { q: "" }, deferred: ["deals"] })));
    (incomplete[0] as unknown as { retry(): void }).retry();
    await flush();
    expect(calls).toHaveLength(2);
    expect(view.getSnapshot().incomplete).toBe(false);
    expect(view.getSnapshot().deferred).toEqual(["deals"]);
    expect(view.getSnapshot().store!.getState("q")).toBe("shoes");
  });

  it("treats a broken connection or an invalid line as the end of the stream", async () => {
    const s = streamed();
    const { view, diags } = env([s]);
    s.push(line(first()));
    await view.load();
    s.error(new Error("connection reset"));
    await flush();
    expect(view.getSnapshot().incomplete).toBe(true);
    expect(diags.find((d) => d.code === "progressive_error")!.message).toContain("connection reset");

    const t = streamed();
    const e2 = env([t]);
    t.push(line(first()));
    await e2.view.load();
    t.push('{"not":"a batch"}\n');
    t.push(line(replace("recs")));
    await flush();
    expect(e2.view.getSnapshot().incomplete).toBe(true);
    expect(e2.view.getSnapshot().deferred).toEqual(["recs", "deals"]);
    expect(e2.diags.find((d) => d.code === "progressive_error")!.message).toContain("not a batch");
  });

  describe("a stream that goes silent", () => {
    afterEach(() => vi.useRealTimers());

    /** A view whose stream sent its first line, on a clock `wait` moves. */
    const started = async (timeout?: number) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const s = streamed();
      const e = env([s], timeout === undefined ? {} : { timeout });
      s.push(line(first()));
      await e.view.load();
      const wait = async (ms: number) => {
        await flush();
        vi.advanceTimersByTime(ms);
        await flush();
        return e.view.getSnapshot().incomplete;
      };
      return { ...e, s, wait };
    };

    it("ends as a broken one does, once nothing arrived for `timeout`", async () => {
      const { view, s, wait, incomplete, diags } = await started();
      expect(await wait(59_000)).toBe(false);
      s.push(line(replace("recs")));
      expect(await wait(59_000)).toBe(false); // counted from the last arrival
      s.push("\n"); // a blank line is one too
      expect(await wait(59_000)).toBe(false);
      expect(await wait(1000)).toBe(true);
      expect(view.getSnapshot().deferred).toEqual(["deals"]);
      expect(incomplete).toHaveLength(1);
      expect(diags.find((d) => d.code === "progressive_error")!.message).toContain("nothing received for 60 s");
      expect(vi.getTimerCount()).toBe(0);
    });

    it("outlasts the server's default defer timeout when `timeout` is shorter, and never ends with `timeout: 0`", async () => {
      const short = await started(5000);
      expect(await short.wait(44_000)).toBe(false);
      expect(await short.wait(1000)).toBe(true);
      const off = await started(0);
      expect(await off.wait(3_600_000)).toBe(false);
      off.view.dispose();
    });
  });

  it("cancels the stream on refresh; the refresh is progressive and keeps bound input on line 1", async () => {
    const s = streamed();
    const s2 = streamed();
    const { view, calls } = env([s, s2]);
    s.push(line(first()));
    await view.load();
    view.getSnapshot().store!.writeState("q", "typed");
    view.refresh({ kind: "recovery", cause: "test" });
    s2.push(line(first({ deferred: ["recs"], state: { q: "" } })));
    await flush();
    expect(calls[1]!.headers.Accept).toBe(PROGRESSIVE_ACCEPT);
    expect(calls[1]!.headers["If-None-Match"]).toBeUndefined();
    // The first stream's later lines are never applied.
    s.push(line(replace("recs", "Text")));
    await flush();
    const snap = view.getSnapshot();
    expect(snap.store!.getNode("recs")!.type).toBe("Skeleton");
    expect(snap.deferred).toEqual(["recs"]);
    expect(snap.store!.getState("q")).toBe("typed");
    expect(snap.incomplete).toBe(false);
    s2.push(line(replace("recs")));
    s2.end();
    await flush();
    expect(view.getSnapshot().store!.getNode("recs")!.type).toBe("Grid");
    expect(view.getSnapshot().deferred).toEqual([]);
  });

  it("an invalid stream batch triggers a recovery refresh, which cancels the stream", async () => {
    const s = streamed();
    const s2 = streamed();
    const { view, calls, diags } = env([s, s2]);
    s.push(line(first()));
    await view.load();
    s2.push(line(first({ deferred: undefined })));
    s.push(line({ ops: [{ op: "insert", parent: "root", nodes: [{ type: "Text", id: "hdr" }] }] }));
    await flush();
    expect(diags.map((d) => d.code)).toContain("invalid_batch");
    expect(calls).toHaveLength(2);
    expect(view.getSnapshot().deferred).toEqual([]);
  });

  it("parses a plain JSON response to a progressive request as one document, ignoring `deferred`", async () => {
    const res = new Response(JSON.stringify(first()), { headers: { "Content-Type": "application/vnd.viewdat+json", ETag: '"v1"' } });
    const { view } = env([res]);
    await view.load();
    expect(view.getSnapshot().status).toBe("ready");
    expect(view.getSnapshot().deferred).toEqual([]);
  });

  it("keeps overload retries and 401/426 handling", async () => {
    const t: { fn: () => void; ms: number }[] = [];
    const scheduler = { setTimeout: (fn: () => void, ms: number) => t.push({ fn, ms }), clearTimeout: () => {} };
    const s = streamed();
    const overloaded = new Response(JSON.stringify({ error: { code: "overloaded" } }), {
      status: 503,
      headers: { "Retry-After": "2", "Content-Type": "application/vnd.viewdat+json" },
    });
    const { view } = env([overloaded, s], { scheduler, random: () => 0 });
    s.push(line(first()));
    const loading = view.load();
    await flush();
    expect(t.map((x) => x.ms)).toEqual([2000]);
    t[0]!.fn();
    await loading;
    expect(view.getSnapshot().status).toBe("ready");

    const onUnauthorized = vi.fn();
    const onUpgradeRequired = vi.fn();
    const a = env([new Response("{}", { status: 401 })], { onUnauthorized });
    await a.view.load();
    expect(onUnauthorized).toHaveBeenCalledOnce();
    expect(a.view.getSnapshot().error!.kind).toBe("unauthorized");
    const b = env([new Response("{}", { status: 426 })], { onUpgradeRequired });
    await b.view.load();
    expect(onUpgradeRequired).toHaveBeenCalledOnce();
  });

  it("does not send the NDJSON Accept when progressive is off", async () => {
    const res = new Response(JSON.stringify(first()), { headers: { "Content-Type": "application/vnd.viewdat+json" } });
    const { view, calls } = env([res], { streaming: undefined });
    await view.load();
    expect(calls[0]!.headers.Accept).toBe("application/vnd.viewdat+json");
    expect(view.getSnapshot().deferred).toEqual([]);
  });
});
