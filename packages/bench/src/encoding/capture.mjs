// Captures the study's payloads from the real example app (examples/server), in process, in production mode.
// Run through tsx (the example is TypeScript): TSX_TSCONFIG_PATH=examples/server/tsconfig.json node --import tsx src/encoding/capture.mjs payloads.json
// Writes one JSON object: { name: { kind, note, json } }, where `json` is the exact wire text.
import { writeFileSync } from "node:fs";

process.env.NODE_ENV = "production";
const { app } = await import("../../../../examples/server/src/app.tsx");
const { catalog } = await import("@example/catalog");
const { components, createApp, ops, server, state } = await import("@viewdat/server");

const H = {
  "Viewdat-Protocol": "1.0",
  "Viewdat-Catalog": "shop@3",
  "Viewdat-Platform": "web",
  "Viewdat-Locale": "en-US",
  "Viewdat-Timezone": "UTC",
  Accept: "application/vnd.viewdat+json",
  "Accept-Encoding": "identity",
};
const get = async (path) => (await app.fetch(new Request(`http://h${path}`, { headers: H }))).text();
const post = async (path, body) =>
  (
    await app.fetch(new Request(`http://h${path}`, { method: "POST", headers: { ...H, "Content-Type": "application/json" }, body: JSON.stringify(body) }))
  ).text();
const out = {};

out["cart view"] = { kind: "document", note: "GET /cart (3 items, form, buttons)", json: await get("/cart") };
out["feed view"] = { kind: "document", note: "GET /feed (20 posts)", json: await get("/feed") };

// 2,001 nodes, the document of the SDK and client budgets: a List of 666 rows, each ListItem + Text + Button.
const { Stack, Text, Button, List, ListItem } = components(catalog);
const rows = [];
for (let i = 0; i < 666; i++) {
  rows.push(
    ListItem({
      id: `row-${i}`,
      title: `Item ${i}`,
      subtitle: `$${(i * 1.25).toFixed(2)}`,
      children: [
        Text({ text: `Description of item ${i}`, variant: "body", tone: i % 7 === 0 ? "info" : "neutral", lines: 2 }),
        Button({
          id: `remove-${i}`,
          label: "Remove",
          busy: state(`removing-${i}`),
          onPress: server("cart.remove", { args: { sku: `SKU-${i}` }, pending: `removing-${i}`, concurrency: "drop", concurrencyKey: `remove-${i}` }),
        }),
      ],
    }),
  );
}
const big = createApp({ catalog, mode: "production", logger: { warn() {}, error() {} } });
big.view("/big", {
  render: () => ({
    root: Stack({ id: "root", gap: "md", children: [Text({ id: "title", text: "Cart", variant: "title" }), List({ id: "list", children: rows })] }),
  }),
  events: {
    bulk: () => Array.from({ length: 1000 }, (_, i) => ops.update(`row-${i}`, { props: { subtitle: `$${(i * 1.5).toFixed(2)}`, title: `Item ${i} (sale)` } })),
  },
});
out["2,000-node document"] = {
  kind: "document",
  note: "666 rows of ListItem + Text + Button (2,001 nodes), as in the SDK budget",
  json: await (await big.fetch(new Request("http://h/big", { headers: H }))).text(),
};

// Event responses (op batches) from the example's own events.
await get("/feed");
out["event: setLike"] = {
  kind: "ops",
  note: "POST post.setLike: one update op",
  json: await post("/feed", { event: "post.setLike", args: { id: 5 }, state: { "liked-5": true } }),
};
out["event: feed.more"] = { kind: "ops", note: "POST feed.more: 20 posts inserted", json: await post("/feed", { event: "feed.more", args: { page: 1 } }) };
out["event: cart.remove"] = {
  kind: "ops",
  note: "POST cart.remove: remove, replace total and badge, toast",
  json: await post("/cart", { event: "cart.remove", args: { sku: "mug" } }),
};

// A 1,000-op batch (the per-batch limit): one update per row. Synthetic, but shaped like the real ops.
out["1,000-op batch"] = {
  kind: "ops",
  note: "1,000 update ops (the per-batch limit), synthetic",
  json: await (
    await big.fetch(
      new Request("http://h/big", { method: "POST", headers: { ...H, "Content-Type": "application/json" }, body: JSON.stringify({ event: "bulk" }) }),
    )
  ).text(),
};

// Channel messages: what a stream connection writes as `data:` lines. Subscribe, then publish through the real cart events.
const ac = new AbortController();
const res = await app.fetch(
  new Request("http://h/_viewdat/stream?channels=cart%2Fdemo", { headers: { ...H, Accept: "text/event-stream" }, signal: ac.signal }),
);
const reader = res.body.getReader();
const dec = new TextDecoder();
let buf = "";
const frames = [];
const pump = (async () => {
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    buf += dec.decode(value);
    for (let i = buf.indexOf("\n\n"); i >= 0; i = buf.indexOf("\n\n")) {
      const block = buf.slice(0, i);
      buf = buf.slice(i + 2);
      for (const line of block.split("\n")) if (line.startsWith("data:")) frames.push(line.slice(5).trimStart());
    }
  }
})();
await new Promise((r) => setTimeout(r, 50));
await post("/cart", { event: "cart.remove", args: { sku: "tee" } });
await post("/cart", { event: "cart.applyPromo", state: { promo: "SAVE10" } });
await new Promise((r) => setTimeout(r, 100));
ac.abort();
await pump.catch(() => {});
const msgs = frames.filter((f) => f.includes('"ops"') && f.includes('"seq"') && !f.includes('"ops":[]'));
out["channel: cart message"] = { kind: "channel", note: "a cart batch as a subscriber receives it (3 replaced sections)", json: msgs.at(-1) };
out["channel: price update"] = {
  kind: "channel",
  note: "a one-op prop update",
  json: JSON.stringify({ channel: "shop/prices", seq: 1_796_000_000_123, ops: [{ op: "update", id: "price-mug", props: { cents: 1999 } }] }),
};
// A run of channel messages for the compressed-stream measurement: cart batches whose items, prices, and counts
// change from message to message, with a price update after every second one. Deterministic (seeded), so runs compare.
const first = JSON.parse(out["channel: cart message"].json);
let seed = 0x5eed;
const rand = (n) => {
  seed = (seed * 1103515245 + 12345) >>> 0;
  return (seed >>> 8) % n;
};
const products = [
  ["Atomic socks", "socks"],
  ["Quark tee", "tee"],
  ["Photon mug", "mug"],
  ["Lepton cap", "cap"],
  ["Boson tote", "tote"],
];
const money = () => `$${1 + rand(60)}.${String(rand(100)).padStart(2, "0")}`;
const stream = [];
for (let i = 0, seq = first.seq; stream.length < 200; i++) {
  const [name, sku] = products[rand(products.length)];
  const json = JSON.stringify({ ...first, seq: seq++ })
    .replaceAll("Atomic socks", name)
    .replaceAll("socks", sku)
    .replace(/\$\d+\.\d{2}/g, money)
    .replace(/"count":\d+/, `"count":${1 + rand(9)}`)
    .replace(/"text":"\(\d+\)"/, `"text":"(${1 + rand(9)})"`);
  stream.push(JSON.parse(json));
  if (i % 2 === 1)
    stream.push({
      channel: "shop/prices",
      seq: seq++,
      ops: [{ op: "update", id: `price-${products[rand(products.length)][1]}`, props: { cents: 500 + rand(5000) } }],
    });
}
out.__stream = { kind: "stream", note: "200 channel messages: varied cart batches and price updates", json: JSON.stringify(stream.slice(0, 200)) };
writeFileSync(process.argv[2], JSON.stringify(out));
process.exit(0);
