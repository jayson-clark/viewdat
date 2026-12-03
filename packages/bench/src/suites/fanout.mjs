// Stream tier: 5,000 subscribers on one channel in one variant, one publish to delivery, 20 times.
// Delivery means the last subscriber received the batch. Latency is measured from just before the publish
// request is sent until each subscriber's client sees the message (one machine, one clock).
//
// Options: `gzip` has every subscriber ask for a gzip stream, as browsers and React Native do (streaming §2.6).
// `perUser` also subscribes each one to its own channel and, before every broadcast, publishes one distinct
// message to each of those channels: every connection's compression history is its own, so per-user messages
// can't share compression, and each broadcast reaches connections whose histories all differ.
import { Pool } from "../pool.mjs";
import { cpuSeconds, sleep, summarize, waitForPorts } from "../lib.mjs";
import { startServer, SDKS } from "../servers.mjs";

export const BUDGET = { subscribers: 5000, p99Ms: 250 };

export async function fanout(sdk, { n = BUDGET.subscribers, rounds = 20, threads = 4, gzip = false, perUser = false, log = console.log } = {}) {
  await waitForPorts();
  const server = await startServer(sdk);
  const pool = new Pool(threads);
  const gap = perUser ? 1000 : 400; // per-user rounds render n sections
  try {
    const channels = (id) => (perUser ? ["bench/fan", `bench/user-${id}`] : ["bench/fan"]);
    await pool.init(Array.from({ length: n }, (_, id) => ({ id, port: server.port, channels: channels(id), record: true, gzip })));
    const c = await pool.connect();
    log(`  ${SDKS[sdk].short}${gzip ? " (gzip)" : ""}${perUser ? " (per-user)" : ""}: ${c.ok}/${n} subscribers connected`);
    await sleep(1000);
    // Warm-up rounds (JIT, first render), then the measured ones, `gap` ms apart so rounds don't overlap.
    for (let i = 0; i < 3; i++) {
      if (perUser) {
        await server.publish("bench/user-", -1 - i, n);
        await sleep(gap);
      }
      await server.publish("bench/fan", -1 - i);
      await sleep(gap);
    }
    const before = (await server.stats()).stream;
    const wire0 = sumWire((await pool.collect()).results);
    const cpu0 = cpuSeconds(server.pid);
    const sent = new Map(); // "channelIndex:seq" -> time just before the publish request
    for (let r = 0; r < rounds; r++) {
      if (perUser) {
        const t0 = performance.timeOrigin + performance.now();
        await server.publish("bench/user-", r, n);
        sent.set(`user:${r}`, t0); // per-user seqs differ by channel: latency is from the round's start
        await sleep(gap);
      }
      const t0 = performance.timeOrigin + performance.now();
      const { seq } = await server.publish("bench/fan", r);
      sent.set(`0:${seq}`, t0);
      await sleep(gap);
    }
    await sleep(500);
    const cpu = cpuSeconds(server.pid) - cpu0;
    const after = (await server.stats()).stream;
    const { results } = await pool.collect();
    const perSubscriber = [];
    const perUserMs = [];
    const perPublish = new Map(); // seq -> [first, last] arrival latency
    let received = 0;
    let userReceived = 0;
    for (const r of results) {
      let userRound = 0;
      for (let i = 0; i < r.arrivals.length; i += 3) {
        const [ch, seq, at] = [r.arrivals[i], r.arrivals[i + 1], r.arrivals[i + 2]];
        if (ch === 1) {
          // The client's own channel: its k-th message after the warm-up is round k.
          const t0 = sent.get(`user:${userRound - 4}`);
          userRound++;
          if (t0 !== undefined && at > t0) {
            userReceived++;
            perUserMs.push(at - t0);
          }
          continue;
        }
        const t0 = sent.get(`0:${seq}`);
        if (t0 === undefined) continue;
        received++;
        const ms = at - t0;
        perSubscriber.push(ms);
        const p = perPublish.get(seq) ?? [Infinity, 0];
        p[0] = Math.min(p[0], ms);
        p[1] = Math.max(p[1], ms);
        perPublish.set(seq, p);
      }
    }
    const deliveries = received + userReceived;
    const last = summarize([...perPublish.values()].map((p) => p[1]));
    const sub = summarize(perSubscriber);
    const rendersPerPublish = (after.renders - before.renders) / rounds - (perUser ? n : 0);
    return {
      sdk,
      n,
      gzip,
      perUser,
      connected: c.ok,
      rounds,
      expectedDeliveries: c.ok * rounds,
      deliveries: received,
      perSubscriber: sub,
      lastSubscriber: last,
      rendersPerPublish,
      ...(perUser && { userDeliveries: userReceived, perUserMessage: summarize(perUserMs) }),
      // Server CPU (user + system) over the measured rounds, per message delivered, and bytes on the wire per delivery.
      cpuUsPerDelivery: (cpu * 1e6) / deliveries,
      wireBytesPerDelivery: (sumWire(results) - wire0) / deliveries,
      pass: { p99: sub.p99 < BUDGET.p99Ms && c.ok === n && received === c.ok * rounds },
    };
  } finally {
    await pool.close().catch(() => {});
    await server.stop();
  }
}

const sumWire = (results) => results.reduce((a, r) => a + r.wireBytes, 0);
