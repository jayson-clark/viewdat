// Stream tier: 10,000 concurrent SSE connections against one server process.
// Reports RSS per idle connection, the connect rate, and that every connection is healthy.
import { Pool } from "../pool.mjs";
import { fixed, openFds, rssBytes, sleep, waitForPorts } from "../lib.mjs";
import { startServer, SDKS } from "../servers.mjs";

export const BUDGET = { connections: 10_000, kbPerConnection: 50 };

/** `gzip`: every connection asks for a gzip stream, as browsers and React Native do (streaming §2.6). */
export async function connections(sdk, { n = BUDGET.connections, threads = 4, gzip = false, log = console.log } = {}) {
  await waitForPorts();
  const server = await startServer(sdk);
  const pool = new Pool(threads);
  try {
    // Warm-up: one connection, one publish, then idle. The baseline is the process as it sits ready.
    const warm = new Pool(1);
    await warm.init([{ id: -1, port: server.port, channels: ["bench/warm"], gzip }]);
    await warm.connect(1);
    await server.publish("bench/warm", 0);
    await warm.close();
    await sleep(1500);
    const rss0 = rssBytes(server.pid);
    const fds0 = openFds(server.pid);

    // Each connection subscribes to its own channel (the shape that makes the server hold n channels too).
    await pool.init(Array.from({ length: n }, (_, id) => ({ id, port: server.port, channels: [`bench/idle-${id}`], gzip })));
    const c = await pool.connect();
    const seconds = (c.t1 - c.t0) / 1000;
    log(`  ${SDKS[sdk].short}: ${c.ok} connected, ${c.failed} failed in ${fixed(seconds, 2)} s`);
    await sleep(3000); // let buffers and the allocator settle
    const rss1 = rssBytes(server.pid);
    const stats = await server.stats();
    const s = stats.stream;
    // Health: still open at the client, the server counts them all, and a publish reaches a sample of them.
    const openAtClient = await pool.open();
    const probes = [0, Math.floor(n / 2), n - 1];
    const seqs = [];
    for (const i of probes) seqs.push((await server.publish(`bench/idle-${i}`, i)).seq);
    await sleep(500);
    const { results } = await pool.collect();
    const byId = new Map(results.map((r) => [r.id, r]));
    const delivered = probes.filter((i, k) => byId.get(i)?.applied.some(([, a]) => a.includes(seqs[k]))).length;
    const rss2 = rssBytes(server.pid);
    const fds1 = openFds(server.pid);
    const failures = new Map();
    for (const r of results) for (const f of r.failures) failures.set(f, (failures.get(f) ?? 0) + 1);
    const hello = c.helloMs.sort((a, b) => a - b);
    await pool.close();
    await sleep(1500);
    const after = (await server.stats()).stream;
    const kbPerConn = (rss1 - rss0) / n / 1024;
    return {
      sdk,
      n,
      gzip,
      connected: c.ok,
      failed: c.failed,
      portRetries: c.retries,
      failures: Object.fromEntries(failures),
      connectSeconds: seconds,
      connectsPerSecond: c.ok / seconds,
      helloP50: hello[Math.floor(hello.length * 0.5)],
      helloP99: hello[Math.floor(hello.length * 0.99)],
      rssBaselineMB: rss0 / 2 ** 20,
      rssLoadedMB: rss1 / 2 ** 20,
      rssAfterPublishMB: rss2 / 2 ** 20,
      kbPerConnection: kbPerConn,
      serverConnections: s.connections,
      serverChannels: s.channels,
      openAtClient,
      probesDelivered: `${delivered}/${probes.length}`,
      fdsDelta: fds1 - fds0,
      serverConnectionsAfterClose: after.connections,
      serverChannelsAfterClose: after.channels,
      pass: {
        connections: c.ok >= BUDGET.connections && s.connections === n && openAtClient === n && delivered === probes.length,
        memory: kbPerConn < BUDGET.kbPerConnection,
      },
    };
  } finally {
    await pool.close().catch(() => {});
    await server.stop();
  }
}
