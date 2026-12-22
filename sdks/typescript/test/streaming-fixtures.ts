/**
 * Runners for the `progressive` and `stream` conformance fixtures
 * (spec/conformance/README.md). They return what the SDK produced, in the
 * shape of the fixture's `expect`, so the test can compare and report.
 */
import { createApp, defer, type Logger, type Source, type Dimension } from "@viewdat/server";
import type { ChannelBackend } from "../src/channel-backend.js";
import { MemoryBackend } from "../src/memory-backend.js";
import { jcs } from "../src/jcs.js";
import { shop } from "./shop.js";

const quiet: Logger = { warn: () => {}, error: () => {} };
/**
 * Lets in-process work run to quiescence: several macrotask turns, each draining every microtask
 * (promise chains, stream reads). Event-driven: no wall-clock wait, so it holds under load.
 */
const settle = async (turns = 8) => {
  for (let i = 0; i < turns; i++) await new Promise((r) => setImmediate(r));
};

/** The defer timeout the runner configures; `timeout` parts never finish. */
export const RUNNER_DEFER_TIMEOUT = 150;

type Json = any;

function stubSections(
  app: ReturnType<typeof createApp<typeof shop, any>>,
  sections: Record<string, { output?: Json; error?: string; varies?: Dimension[] }> | undefined,
  convert: (s: Json) => Source,
) {
  for (const [name, s] of Object.entries(sections ?? {})) {
    app.section(name, {
      ...(s.varies ? { varies: s.varies } : {}),
      render: (ctx) => {
        if (s.error) throw new Error(`stub ${s.error}`);
        return convert(substitute(s.output, { user: String(ctx.user ?? ""), locale: ctx.client.locale ?? "" }));
      },
    });
  }
}

/** Replaces `{user}` and `{locale}` in string prop values with the render context's (stream fixtures). */
function substitute(v: Json, vars: Record<string, string>): Json {
  if (typeof v === "string") return v.replace(/\{(user|locale)\}/g, (_, k: string) => vars[k]!);
  if (Array.isArray(v)) return v.map((x) => substitute(x, vars));
  if (v === null || typeof v !== "object") return v;
  const out: Record<string, Json> = {};
  for (const k in v) out[k] = substitute(v[k], vars);
  return out;
}

// ── progressive ─────────────────────────────────────────────────────────────

interface Gates {
  release(order: number): void;
  settled(order: number): Promise<void>;
  orders: number[];
}

function makeGates(open: boolean): Gates & { wait(order: number): Promise<void>; done(order: number): void } {
  const waits = new Map<number, { p: Promise<void>; r: () => void }>();
  const dones = new Map<number, { p: Promise<void>; r: () => void }>();
  const slot = (m: typeof waits, k: number) => {
    let e = m.get(k);
    if (!e) {
      let r!: () => void;
      const p = new Promise<void>((res) => (r = res));
      m.set(k, (e = { p, r }));
    }
    return e;
  };
  return {
    orders: [],
    wait: (k) => (open ? Promise.resolve() : slot(waits, k).p),
    release: (k) => slot(waits, k).r(),
    done: (k) => slot(dones, k).r(),
    settled: (k) => slot(dones, k).p,
  };
}

/** Turns the fixture's JSON (with defer markers) into SDK source values. */
function converter(gates: ReturnType<typeof makeGates>) {
  const convert = (v: Json): Json => {
    if (Array.isArray(v)) return v.map(convert);
    if (v === null || typeof v !== "object") return v;
    if (typeof v.defer === "string" && !("type" in v)) {
      const r = v.render;
      // A timeout part never finishes: it fails when the defer timeout passes, after the ordered parts.
      const order: number | undefined = r.timeout ? undefined : v.order;
      if (order !== undefined) gates.orders.push(order);
      const render = async () => {
        try {
          if (r.timeout) return await new Promise<never>(() => {});
          if (order !== undefined) await gates.wait(order);
          if (r.error) throw new Error(`stub defer ${v.defer} failed`);
          return convert(r.node);
        } finally {
          if (order !== undefined) gates.done(order);
        }
      };
      return defer(v.defer, convert(v.placeholder), render, v.fallback !== undefined ? { fallback: convert(v.fallback) } : undefined);
    }
    const out: Record<string, Json> = {};
    for (const k in v) out[k] = k === "props" || k === "on" || k === "params" ? v[k] : convert(v[k]);
    return out;
  };
  return convert;
}

function progressiveApp(fx: Json, open: boolean) {
  const gates = makeGates(open);
  const convert = converter(gates);
  const app = createApp({ catalog: shop, mode: fx.mode ?? "production", logger: quiet, deferTimeout: RUNNER_DEFER_TIMEOUT });
  stubSections(app, fx.sections, convert);
  const source = fx.source;
  app.view(new URL(source.path ?? "/", "http://x").pathname as `/${string}`, () => {
    const { viewdat: _r, ...doc } = source;
    return convert(doc);
  });
  return { app, gates, path: source.path ?? "/" };
}

/** Runs a `progressive` fixture: the NDJSON run and the plain JSON run. */
export async function runProgressive(fx: Json): Promise<{ progressive: Json; plain: Json }> {
  // NDJSON: release parts one by one in `order`, letting each one's line out before the next.
  const p = progressiveApp(fx, false);
  const res = await p.app.fetch(
    new Request(`http://x${p.path}`, { headers: { Accept: "application/vnd.viewdat+ndjson, application/vnd.viewdat+json;q=0.9" } }),
  );
  let progressive: Json;
  if (res.status !== 200) progressive = { error: (await res.json()).error.code };
  else if (!res.headers.get("content-type")!.includes("ndjson")) {
    await res.text();
    progressive = { plain: true };
  } else {
    const reader = res.body!.getReader();
    let text = "";
    let ended = false;
    const pump = (async () => {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        text += new TextDecoder().decode(value);
      }
      ended = true;
    })();
    for (const k of [...p.gates.orders].sort((a, b) => a - b)) {
      p.gates.release(k);
      await p.gates.settled(k);
      await settle(); // its line is written before the next part is released
    }
    await pump;
    void ended;
    progressive = {
      lines: text
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l)),
    };
  }
  // Plain JSON: everything awaited inline.
  const q = progressiveApp(fx, true);
  const plainRes = await q.app.fetch(new Request(`http://x${q.path}`, { headers: { Accept: "application/vnd.viewdat+json" } }));
  const body = await plainRes.json();
  const plain = plainRes.status === 200 ? { document: body } : { error: body.error.code };
  return { progressive, plain };
}

// ── stream ──────────────────────────────────────────────────────────────────

/**
 * Every channel a stream fixture touches (history, connections, steps), including the ones named in raw
 * `Last-Event-ID` pairs, which are listed with the raw pair's channel text decoded.
 */
function fixtureChannels(fx: Json): Set<string> {
  const out = new Set<string>();
  const decode = (t: string) => {
    try {
      return decodeURIComponent(t);
    } catch {
      return undefined;
    }
  };
  const conn = (c: Json) => {
    for (const raw of String(c?.channels ?? "").split(",")) if (raw && decode(raw) !== undefined) out.add(decode(raw)!);
    for (const raw of String(c?.lastEventId ?? "").split(",")) {
      const item = raw.trim();
      const at = item.lastIndexOf(":");
      if (at > 0 && /^\d{1,15}$/.test(item.slice(at + 1)) && decode(item.slice(0, at)) !== undefined) out.add(decode(item.slice(0, at))!);
    }
  };
  conn(fx.connect);
  for (const o of fx.others ?? []) conn(o);
  for (const h of fx.history ?? []) out.add(h.channel);
  for (const st of fx.steps ?? []) {
    if (st.publish) out.add(st.publish.channel);
  }
  return out;
}

/**
 * Runs a `stream` fixture; returns the initial messages and each step's result, in the fixture's shapes.
 *
 * With `relative`, the backend isn't the in-memory one: its seqs don't start at 1 (a Redis channel starts at the
 * server's time in ms, streaming A.3), so the runner reads each channel's first baseline, adds it to the
 * fixture's `Last-Event-ID` seqs, and compares every message after replacing its `seq` with the offset from
 * that baseline (A.8).
 */
export async function runStream(
  fx: Json,
  o: { backend?: ChannelBackend; relative?: boolean } = {},
): Promise<{ hello: Json; expect: Json[]; others: Json[]; steps: Json[] }> {
  const backend = o.backend ?? new MemoryBackend({ replay: { batches: fx.retain ?? 1000, ms: 0 } });
  const base = new Map<string, number>();
  if (o.relative) for (const ch of fixtureChannels(fx)) base.set(ch, await backend.seq(ch));
  /** The fixture's raw `Last-Event-ID` in the backend's absolute seqs. */
  const absolute = (header: string | undefined) =>
    header === undefined || !o.relative
      ? header
      : header
          .split(",")
          .map((raw) => {
            const item = raw.trim();
            const at = item.lastIndexOf(":");
            if (at <= 0 || !/^\d{1,15}$/.test(item.slice(at + 1))) return raw;
            try {
              const b = base.get(decodeURIComponent(item.slice(0, at)));
              return b === undefined ? raw : `${item.slice(0, at)}:${Number(item.slice(at + 1)) + b}`;
            } catch {
              return raw;
            }
          })
          .join(",");
  /** A received message with its seqs relative to the channel's baseline. */
  const relative = (message: Json): Json => {
    const { age: _age, ...m } = message; // the time since a channel's last publish varies by run
    if (!o.relative) return m;
    if (typeof m.channel === "string" && typeof m.seq === "number" && base.has(m.channel)) return { ...m, seq: m.seq - base.get(m.channel)! };
    if (m.channels && typeof m.channels === "object") {
      const channels: Json = {};
      for (const [ch, v] of Object.entries<Json>(m.channels))
        channels[ch] = typeof v?.seq === "number" && base.has(ch) ? { ...v, seq: v.seq - base.get(ch)! } : v;
      return { ...m, channels };
    }
    return m;
  };
  // `limits` names stream options: maxChannelsPerConnection, maxReplay, ...
  const app = createApp({
    catalog: shop,
    mode: fx.mode ?? "production",
    logger: quiet,
    ...(fx.anonymous ? {} : { auth: (req: Request) => req.headers.get("authorization") ?? "anonymous" }),
    stream: { backend, ...fx.limits },
  });
  const allowed = new Set<string>(fx.authorized ?? []);
  app.channel("*", (_ctx, params) => allowed.has(params["*"]));
  stubSections(app, fx.sections, (s) => s);
  for (const h of fx.history ?? []) await app.publish(h.channel, h.ops);

  /** Opens a connection and collects its messages. */
  const open = async (c: { channels?: string; lastEventId?: string; user?: string; locale?: string } | undefined) => {
    const headers: Record<string, string> = { Accept: "text/event-stream", Authorization: c?.user ?? "u1" };
    if (c?.lastEventId !== undefined) headers["Last-Event-ID"] = absolute(c.lastEventId)!;
    if (c?.locale !== undefined) headers["Viewdat-Locale"] = c.locale;
    const q = c?.channels !== undefined ? `?channels=${c.channels}` : "";
    const ac = new AbortController();
    const res = await app.fetch(new Request(`http://x/_viewdat/stream${q}`, { headers, signal: ac.signal }));
    if (res.status !== 200) {
      // A refused connection: its status, error code, and Retry-After (when sent).
      const refusal: Json = { status: res.status, error: (await res.json()).error.code };
      const retryAfter = res.headers.get("retry-after");
      if (retryAfter !== null) refusal.retryAfter = retryAfter;
      return { ac, refusal, take: async () => [] as Json[] };
    }
    const reader = res.body!.getReader();
    const messages: Json[] = [];
    let arrived: (() => void) | undefined;
    let buf = "";
    void (async () => {
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += new TextDecoder().decode(value);
          let at: number;
          while ((at = buf.indexOf("\n\n")) >= 0) {
            for (const line of buf.slice(0, at).split("\n")) if (line.startsWith("data: ")) messages.push(relative(JSON.parse(line.slice(6))));
            buf = buf.slice(at + 2);
          }
          arrived?.();
        }
      } catch {
        /* closed */
      }
      arrived?.();
    })();
    const take = async (n: number) => {
      // Wait for the expected messages as they arrive (a safety timeout only for a broken run), then
      // let the server settle so a message that shouldn't be there is caught.
      const timeout = Date.now() + 5000;
      while (messages.length < n && Date.now() < timeout) {
        await new Promise<void>((r) => {
          const t = setTimeout(r, 100);
          arrived = () => (clearTimeout(t), r());
        });
      }
      arrived = undefined;
      await settle();
      return messages.splice(0);
    };
    return { ac, refusal: undefined as Json, take };
  };
  const main = await open(fx.connect);
  const [hello, ...initial] = await main.take((fx.expect?.length ?? 0) + 1);
  const conns = [main];
  const others: Json[] = [];
  for (const o of fx.others ?? []) {
    const c = await open(o);
    conns.push(c);
    const { expect: want, ...rest } = o;
    if (Array.isArray(want)) {
      const [, ...init] = await c.take(want.length + 1);
      others.push({ ...rest, expect: init });
    } else others.push({ ...rest, expect: c.refusal });
  }
  const steps: Json[] = [];
  for (const step of fx.steps ?? []) {
    if (step.publish) {
      steps.push({ publish: step.publish });
      await app.publish(step.publish.channel, step.publish.ops);
    } else if (step.messages) {
      const from: number = step.from ?? 0;
      steps.push(from ? { messages: await conns[from]!.take(step.messages.length), from } : { messages: await main.take(step.messages.length) });
    }
  }
  for (const c of conns) c.ac.abort();
  return { hello, expect: initial, others, steps };
}

export const same = (a: Json, b: Json) => jcs(a) === jcs(b);
