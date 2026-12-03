// The interop app, TypeScript (contract: run.mjs). Env: PORT, REDIS_URL, PREFIX, SECRET.
import { createServer } from "node:http";
import { z } from "zod";
import { components, createApp, event, ops, server } from "@viewdat/server";
import { toNodeListener } from "@viewdat/server/node";
import { RedisBackend } from "@viewdat/server/redis";
import { catalog } from "./catalog.mjs";

const { Stack, Text, Button } = components(catalog);
let renders = 0;

const app = createApp({
  catalog,
  mode: "production",
  auth: (req) => ({ id: req.headers.get("authorization") ?? "anon" }),
  sealKeys: [{ kid: "k1", secret: process.env.SECRET }],
  stream: { backend: new RedisBackend({ url: process.env.REDIS_URL, prefix: process.env.PREFIX }) },
});

app.channel("room/:id", () => true);
app.section("greeting", { varies: ["locale"], render: () => (renders++, Text({ text: "hello" })) });
// The same sealed button on `/` and on a percent-encoded, non-ASCII route (`/caf%C3%A9`, routed as `/café`).
for (const path of ["/", "/café"]) {
  app.view(path, {
    render: () => ({
      root: Stack({ id: "root", children: [Button({ id: "buy", label: "Buy", onPress: server("item.buy", { args: { qty: 2, sku: "A" }, seal: true }) })] }),
    }),
    events: {
      "item.buy": event({
        args: z.object({ sku: z.string(), qty: z.number().int() }),
        sealed: true,
        handler: (_ctx, { sku }) => [ops.setState({ bought: sku })],
      }),
    },
  });
}

const viewdat = toNodeListener(app);
const http = createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  if (url.pathname === "/_interop/renders") return res.end(JSON.stringify({ renders }));
  if (url.pathname === "/_interop/publish") {
    const seq = await app.publish(url.searchParams.get("channel"), [
      ops.setState({ n: Number(url.searchParams.get("n")) }),
      ops.replace({ section: "greeting", id: "greeting" }),
    ]);
    return res.end(JSON.stringify({ seq }));
  }
  return viewdat(req, res);
});
http.listen(Number(process.env.PORT), "127.0.0.1");
process.on("SIGTERM", () => process.exit(0));
