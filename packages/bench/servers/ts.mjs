// The TypeScript stream-tier bench server: one process, the real SDK over node:http.
//
//   PORT=8801 [REDIS_URL=redis://… PREFIX=… ] [MAX_REPLAY=1000] node --import tsx servers/ts.mjs
//
// It is the example server's shape (a `Text` section that varies on locale and time zone, as in the
// example's cart sections) with an open channel pattern, plus two bench-only routes under
// /__bench/ for the harness: POST publish and GET stats. Without REDIS_URL it uses the SDK's in-process
// MemoryBackend; with it, RedisBackend, so several instances share channels.
import { createServer } from "node:http";
import { catalog } from "@example/catalog";
import { components, createApp, ops } from "@viewdat/server";
import { toNodeListener } from "@viewdat/server/node";
import { RedisBackend } from "@viewdat/server/redis";
import { z } from "zod";

const { Screen, Text } = components(catalog);
const port = Number(process.env.PORT);
const backend = process.env.REDIS_URL ? new RedisBackend({ url: process.env.REDIS_URL, prefix: process.env.PREFIX }) : undefined;
const stream = { ...(backend && { backend }), ...(process.env.MAX_REPLAY && { maxReplay: Number(process.env.MAX_REPLAY) }) };

const app = createApp({ catalog, mode: "production", logger: { debug() {}, info() {}, warn: console.warn, error: console.error }, stream });
app.channel("bench/:id", () => true);
app.section("bench.status", {
  params: z.object({ n: z.number() }),
  varies: ["locale", "timezone"],
  render: (ctx, { n }) => Text({ text: `${ctx.client.locale}: shipped #${n}` }),
});
app.view("/", () => ({ root: Screen({ id: "root", title: "Bench", children: [Text({ text: "recovery refresh target" })] }) }));

const handler = toNodeListener(app);
const server = createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  if (url.pathname === "/__bench/publish" && req.method === "POST") {
    const channel = url.searchParams.get("channel");
    const n = Number(url.searchParams.get("n") ?? 0);
    const publish = (ch, n) => app.publish(ch, [ops.replace({ section: "bench.status", params: { n }, id: "status" })]);
    // With count: one publish to each of `${channel}0` … `${channel}${count - 1}`, each its own message (per-user channels).
    const count = url.searchParams.get("count");
    const seqs = count
      ? await Promise.all(Array.from({ length: Number(count) }, (_, i) => publish(`${channel}${i}`, n * 1_000_003 + i)))
      : [await publish(channel, n)];
    res.setHeader("content-type", "application/json").end(JSON.stringify({ seq: seqs[0] }));
  } else if (url.pathname === "/__bench/stats") {
    res.setHeader("content-type", "application/json").end(JSON.stringify({ rss: process.memoryUsage.rss(), stream: app.streamMetrics() }));
  } else handler(req, res);
});
// Many connections arrive at once: don't let the default listen backlog (511) drop SYNs.
server.listen(port, "127.0.0.1", 4096, () => console.log(`ready ${port}`));

const stop = () => {
  app.drainStreams();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
};
process.on("SIGTERM", stop);
process.on("SIGINT", stop);
