// Runtime smoke test: the built SDK through app.fetch alone (no node:http), for Bun and Deno.
//   npx bun sdks/typescript/test/runtimes/smoke.mjs
//   npx deno run --allow-env --allow-read sdks/typescript/test/runtimes/smoke.mjs
// It also runs under Node (`node sdks/typescript/test/runtimes/smoke.mjs`), which the test suite does.
import { z } from "zod";
import { component, defineCatalog } from "@viewdat/catalog";
import { createApp, node, ops } from "../../dist/index.js";

const catalog = defineCatalog({ name: "smoke", version: 1, components: { Text: component({ since: 1, props: z.object({ text: z.string() }) }) } });
const app = createApp({ catalog, mode: "production", logger: { warn() {}, error() {} } });
app.view("/", () => ({ root: node("Text", { id: "t", props: { text: "x".repeat(3000) } }) }));
app.event("smoke.go", () => [ops.remove("t")]);
app.channel("*", () => true);

const fail = (m) => {
  throw new Error(`smoke: ${m}`);
};
const h = { Accept: "application/vnd.viewdat+json", "Viewdat-Protocol": "1.0" };

// A document, compressed, with an ETag and a 304.
const res = await app.fetch(new Request("http://x/", { headers: { ...h, "Accept-Encoding": "gzip" } }));
if (res.status !== 200 || res.headers.get("content-encoding") !== "gzip") fail(`document ${res.status} ${res.headers.get("content-encoding")}`);
const etag = res.headers.get("etag");
if (!/^"[\w-]{22}"$/.test(etag ?? "")) fail(`etag ${etag}`);
const again = await app.fetch(new Request("http://x/", { headers: { ...h, "If-None-Match": etag } }));
if (again.status !== 304) fail(`304: ${again.status}`);

// An event.
const ev = await app.fetch(new Request("http://x/", { method: "POST", headers: { ...h, "Content-Type": "application/json" }, body: '{"event":"smoke.go"}' }));
if (JSON.stringify(await ev.json()) !== '{"ops":[{"op":"remove","id":"t"}]}') fail("event");

// A gzip stream: hello, baseline, then a published batch.
const ac = new AbortController();
const s = await app.fetch(
  new Request("http://x/_viewdat/stream?channels=c", { headers: { Accept: "text/event-stream", "Accept-Encoding": "gzip" }, signal: ac.signal }),
);
if (s.headers.get("content-encoding") !== "gzip") fail("stream encoding");
const text = s.body.pipeThrough(new DecompressionStream("gzip")).pipeThrough(new TextDecoderStream()).getReader();
let got = "";
const until = async (needle) => {
  while (!got.includes(needle)) {
    const { done, value } = await text.read();
    if (done) fail(`stream ended before ${needle}`);
    got += value;
  }
};
await until(`"seq":0`);
await app.publish("c", [ops.remove("t")]);
await until(`"seq":1`);
ac.abort();
app.drainStreams();
console.log(`smoke ok (${globalThis.Bun ? `bun ${Bun.version}` : globalThis.Deno ? `deno ${Deno.version.deno}` : `node ${process.version}`})`);
