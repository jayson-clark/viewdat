// Stream tier: the restart storm (streaming §2.5, Appendix A).
//
// Three TypeScript stream instances share one Redis (RedisBackend) behind a round-robin TCP proxy. N clients
// connect with their full channel list (any instance can hold any client, because Redis shares the state). A publisher on a fourth instance (the request tier) publishes at a steady rate. One
// stream instance is killed with SIGKILL under load and started again. The clients reconnect with
// Last-Event-ID, jittered backoff and staggered recovery refreshes, exactly as the spec says.
import { createClient } from "redis";
import { randomBytes } from "node:crypto";
import { fixed, freePort, now, onCleanup, pkgDir, sleep, startProcess, stopProcess, summarize, waitForPorts } from "../lib.mjs";
import { Pool } from "../pool.mjs";
import { startServer } from "../servers.mjs";
import { join } from "node:path";

export const REDIS_URL = process.env.VIEWDAT_BENCH_REDIS ?? "redis://127.0.0.1:6390";
const GROUPS = 10;

export async function storm({ clients = 3000, rate = 10, maxReplay, label, warmSeconds = 5, afterSeconds = 25, threads = 4, log = console.log } = {}) {
  await waitForPorts();
  const prefix = `rbench-${randomBytes(6).toString("hex")}`;
  const redis = createClient({ url: REDIS_URL });
  redis.on("error", () => {}); // a stalled socket under load reconnects by itself; the final cleanup retries
  await redis.connect();
  // Only keys under this run's random prefix, never FLUSHALL. Also runs when the harness is interrupted.
  let cleaned = false;
  const cleanRedis = async () => {
    if (cleaned) return;
    cleaned = true;
    const client = redis.isOpen ? redis : createClient({ url: REDIS_URL });
    if (!client.isOpen) await client.connect();
    const keys = [];
    for await (const batch of client.scanIterator({ MATCH: `${prefix}:*`, COUNT: 1000 })) keys.push(...(Array.isArray(batch) ? batch : [batch]));
    for (let i = 0; i < keys.length; i += 500) await client.del(keys.slice(i, i + 500));
    await client.quit();
  };
  const unregister = onCleanup(cleanRedis);
  const instances = [];
  let proxy;
  let pool;
  let publishing = false;
  let publisherLoop;
  try {
    // Three stream instances (fixed ports, so a restarted one comes back where the proxy expects it) and a publisher.
    const ports = [await freePort(), await freePort(), await freePort()];
    for (const port of ports) instances.push(await startServer("ts", { port, redisUrl: REDIS_URL, prefix, maxReplay }));
    const publisher = await startServer("ts", { redisUrl: REDIS_URL, prefix });
    const proxyPorts = Array.from({ length: Math.ceil(clients / 6000) }, () => null);
    for (let i = 0; i < proxyPorts.length; i++) proxyPorts[i] = await freePort();
    proxy = await startProcess({
      name: "proxy",
      cmd: process.execPath,
      args: [join(pkgDir, "src/proxy.mjs")],
      env: { LISTEN: proxyPorts.join(","), BACKENDS: ports.join(",") },
    });
    log(`  ${instances.length} instances on ${ports.join(",")}, proxy on ${proxyPorts.join(",")}, redis prefix ${prefix}`);

    pool = new Pool(threads);
    await pool.init(
      Array.from({ length: clients }, (_, id) => ({
        id,
        port: proxyPorts[id % proxyPorts.length],
        channels: ["bench/all", `bench/g${id % GROUPS}`],
        locale: id % 2 ? "de" : "en",
      })),
    );
    const c = await pool.connect();
    await sleep(2000); // the last initial messages
    const subscribed = (await pool.collect()).results.filter((r) => r.baseline.length === 2).length;
    log(`  ${c.ok}/${clients} connected, ${subscribed} subscribed (${fixed(c.t1 - c.t0, 0)} ms)`);
    const before = await Promise.all(instances.map((i) => i.stats()));
    const distribution = before.map((s) => s.stream.connections);
    log(`  connections per instance: ${distribution.join(", ")}`);
    await pool.enableReconnect();

    // The publisher: one batch per channel per period, a steady rate, through the publisher instance (-> Redis -> every stream instance).
    const published = new Map(); // channel -> seqs
    let publishErrors = 0;
    let publishedTotal = 0;
    publishing = true;
    const everyAll = 1000 / rate;
    publisherLoop = (async () => {
      let n = 0;
      let tick = performance.now();
      while (publishing) {
        const ch = n % 10 === 9 ? `bench/g${(n / 10) | 0 ? ((n / 10) | 0) % GROUPS : 0}` : "bench/all"; // 9 of 10 batches to the shared channel, 1 to a group channel
        try {
          const { seq } = await publisher.publish(ch, n);
          let a = published.get(ch);
          if (!a) published.set(ch, (a = []));
          a.push(seq);
          publishedTotal++;
        } catch {
          publishErrors++;
        }
        n++;
        tick += everyAll;
        await sleep(Math.max(0, tick - performance.now()));
      }
    })();
    await sleep(warmSeconds * 1000);

    // Kill one instance under load, and start a replacement on the same port.
    const victim = instances[1];
    const victimStats = (await victim.stats()).stream;
    const tKill = now();
    victim.child.kill("SIGKILL");
    const killedAt = tKill;
    const replacementStart = startServer("ts", { port: victim.port, redisUrl: REDIS_URL, prefix, maxReplay });
    const replacement = await replacementStart;
    const tUp = now();
    instances[1] = replacement;
    log(`  killed an instance holding ${victimStats.connections} connections; replacement ready after ${fixed(tUp - tKill, 0)} ms`);
    await sleep(afterSeconds * 1000);
    publishing = false;
    await publisherLoop;
    await sleep(3000); // the last batches reach everyone
    const after = await Promise.all(instances.map((i) => i.stats()));
    const open = await pool.open();
    const { results } = await pool.collect();

    // ── Analysis ──
    const reconnectMs = [];
    const failedAttempts = [];
    const outcomes = { current: 0, replay: 0, gap: 0 };
    let droppedClients = 0;
    let stillDown = 0;
    const refreshes = [];
    const refreshedClients = new Set();
    for (const r of results) {
      if (r.outage) stillDown++;
      if (r.drops.length) droppedClients++;
      for (const d of r.drops) {
        reconnectMs.push(d.helloAt - d.dropAt);
        failedAttempts.push(d.failedAttempts);
        for (const k of Object.keys(outcomes)) outcomes[k] += d.outcomes[k];
      }
      for (const f of r.refreshes) {
        refreshes.push(f);
        refreshedClients.add(r.id);
      }
    }
    const dropTimes = results.flatMap((r) => r.drops.map((d) => d.dropAt - killedAt));
    const refreshOffsets = refreshes.map((f) => f.at - killedAt);
    const spread = (xs, bucketMs) => {
      const b = new Map();
      for (const x of xs) b.set(Math.floor(x / bucketMs), (b.get(Math.floor(x / bucketMs)) ?? 0) + 1);
      return b;
    };
    const buckets = spread(refreshOffsets, 250);
    const peak = Math.max(0, ...buckets.values());

    // Loss and duplication: every published batch after the client's baseline must have been applied, or covered by a
    // recovery refresh (a gap), exactly once.
    let lostWithin = 0;
    let lostRecovered = 0;
    let dupApplied = 0;
    let dupDelivered = 0;
    let cleanClients = 0;
    let recoveredClients = 0;
    for (const r of results) {
      dupDelivered += r.dupDelivered;
      const initial = new Map(r.initial);
      const applied = new Map(r.applied);
      const hadGap = r.gaps.length > 0;
      hadGap ? recoveredClients++ : cleanClients++;
      let lost = 0;
      for (const list of applied.values()) for (let i = 1; i < list.length; i++) if (list[i] <= list[i - 1]) dupApplied++;
      for (const [ch, seqs] of published) {
        const base = initial.get(ch);
        if (base === undefined) continue;
        const have = new Set(applied.get(ch) ?? []);
        const covered = r.gaps.filter((g) => g.channel === ch);
        for (const s of seqs) {
          if (s <= base) continue;
          if (have.has(s) || covered.some((g) => s > g.from && s <= g.to)) continue;
          lost++;
        }
      }
      if (hadGap) lostRecovered += lost;
      else lostWithin += lost;
    }

    const sum = (f) => after.reduce((a, s) => a + f(s.stream), 0) - before.reduce((a, s, i) => a + (i === 1 ? 0 : f(s.stream)), 0);
    const server = {
      reconnects: sum((s) => s.reconnects),
      replayHits: sum((s) => s.replayHits),
      replayMisses: sum((s) => s.replayMisses),
      renders: sum((s) => s.renders),
      refused: sum((s) => s.refused),
    };
    const result = {
      label,
      clients,
      connectedAtStart: c.ok,
      subscribedAtStart: subscribed,
      maxReplay: maxReplay ?? 1000,
      recoveryWindowMs: results.find((r) => r.refreshes.length)?.recoveryWindow ?? 3000,
      publishRate: `${rate}/s on bench/all (90%), the rest on ${GROUPS} group channels`,
      published: publishedTotal,
      publishErrors,
      distributionBefore: distribution,
      killedConnections: victimStats.connections,
      replacementReadyMs: tUp - tKill,
      droppedClients,
      reconnected: reconnectMs.length,
      stillDown,
      openAtEnd: open,
      reconnectMs: summarize(reconnectMs),
      failedAttempts: summarize(failedAttempts),
      dropSpreadMs: summarize(dropTimes),
      outcomes,
      server,
      refresh: {
        clients: refreshedClients.size,
        count: refreshes.length,
        delayMs: summarize(refreshes.map((f) => f.delay)),
        latencyMs: summarize(refreshes.map((f) => f.ms).filter(Number.isFinite)),
        failed: refreshes.filter((f) => f.status !== 200).length,
        offsetFromKillMs: summarize(refreshOffsets),
        peakPer250ms: peak,
        buckets250ms: [...buckets].sort((a, b) => a[0] - b[0]).map(([k, v]) => [k * 250, v]),
      },
      integrity: { cleanClients, recoveredClients, lostWithin, lostRecovered, dupApplied, dupDelivered },
    };
    result.pass = {
      allReconnected: c.ok === clients && subscribed === clients && stillDown === 0 && open === clients,
      noRecoveryWithinBuffer: maxReplay ? null : refreshes.length === 0 && outcomes.gap === 0,
      refreshesWithinWindow: refreshes.every((f) => f.delay <= result.recoveryWindowMs),
      noLoss: lostWithin === 0 && lostRecovered === 0,
      noDup: dupApplied === 0 && dupDelivered === 0,
    };
    return result;
  } finally {
    publishing = false;
    await pool?.close().catch(() => {});
    if (proxy) await stopProcess(proxy);
    await Promise.all(instances.map((i) => i.stop()));
    await cleanRedis();
    unregister();
  }
}
