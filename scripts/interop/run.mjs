#!/usr/bin/env node
// Cross-SDK Redis interop (spec/streaming.md A.8): the TypeScript, Python and Rust SDKs, one server each, on one
// Redis and one random key prefix, serving the same tiny app (ts-app.mjs, py_app.py, sdks/rust/examples/interop.rs):
// auth = the Authorization header, channel `room/:id`, section `greeting` (varies locale; counts its renders),
// view `/` with a sealed button (its payload is serialized differently by each SDK, so documents are compared
// with each seal opened), sealed event `item.buy`, and two test routes, `GET /_interop/renders` and
// `POST /_interop/publish?channel=&n=`. For every ordered pair (A, B) it checks that what A publishes reaches B,
// that B replays it, that a channel added by reconnecting to B loses nothing, and that B opens A's seals.
//
//   pnpm test:interop        needs `pnpm build`, uv, cargo, and REDIS_URL (default redis://127.0.0.1:6379)
import { spawn, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import { createClient } from "redis";
import { open as openSeal, seal } from "../seal.mjs";

const root = fileURLToPath(new URL("../..", import.meta.url));
const here = (f) => join(root, "scripts/interop", f);
const redisUrl = process.env.REDIS_URL || "redis://127.0.0.1:6379";
const prefix = `interop-${randomBytes(6).toString("hex")}`;
const secret = randomBytes(32).toString("base64url");
const tmp = mkdtempSync(join(tmpdir(), "viewdat-interop-"));
const catalog = join(tmp, "catalog.json");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const CAFE = "/caf%C3%A9"; // routed as /café (protocol §7.3.1)
const rand = () => randomBytes(4).toString("hex");
const freePort = () =>
  new Promise((r) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => r(port));
    });
  });

// ── The servers ─────────────────────────────────────────────────────────────

const rustBin = join(process.env.CARGO_TARGET_DIR || join(root, "sdks/rust/target"), "debug/examples/interop");
const specs = {
  typescript: { cmd: "node", args: [here("ts-app.mjs")], cwd: root },
  python: { cmd: "uv", args: ["run", "--frozen", "python", here("py_app.py")], cwd: join(root, "sdks/python") },
  rust: { cmd: rustBin, args: [], cwd: root },
};
const children = [];

async function start(name) {
  const port = await freePort();
  const env = { ...process.env, PORT: String(port), REDIS_URL: redisUrl, PREFIX: prefix, SECRET: secret, CATALOG: catalog };
  const child = spawn(specs[name].cmd, specs[name].args, { cwd: specs[name].cwd, env, stdio: ["ignore", "inherit", "inherit"] });
  children.push(child);
  let exited = false;
  child.on("exit", () => (exited = true));
  child.on("error", (e) => (console.error(`${name}: ${e.message}`), (exited = true))); // not installed: the others still get stopped
  const url = `http://127.0.0.1:${port}`;
  for (const end = Date.now() + 120_000; ; await sleep(100)) {
    assert(!exited, `${name}: the server exited`);
    if (
      await fetch(`${url}/_interop/renders`).then(
        (r) => r.ok,
        () => false,
      )
    )
      break;
    assert(Date.now() < end, `${name}: the server didn't start`);
  }
  return { name, url, renders: async () => (await (await fetch(`${url}/_interop/renders`)).json()).renders };
}

// ── HTTP helpers ────────────────────────────────────────────────────────────

const JSON_HEADERS = { "Content-Type": "application/json", "Viewdat-Protocol": "1.0" };
const post = async (url, body, headers) => {
  const res = await fetch(url, { method: "POST", headers: { ...JSON_HEADERS, ...headers }, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
};
const publish = async (s, channel, n) => (await (await fetch(`${s.url}/_interop/publish?channel=${channel}&n=${n}`, { method: "POST" })).json()).seq;
const document = async (s, path = "/") =>
  (await fetch(`${s.url}${path}`, { headers: { Accept: "application/vnd.viewdat+json", "Viewdat-Protocol": "1.0" } })).text();

/** An SSE client: `lines` are the raw `data:` lines, `messages` the parsed ones; the first is the hello. */
async function connect(s, channels, headers = {}) {
  const ac = new AbortController();
  const q = channels.map(encodeURIComponent).join(",");
  const res = await fetch(`${s.url}/_viewdat/stream?channels=${q}`, {
    signal: ac.signal,
    headers: { Accept: "text/event-stream", Authorization: "u1", "Viewdat-Locale": "en", ...headers },
  });
  assert.equal(res.status, 200, `${s.name}: the stream request`);
  const c = { lines: [], messages: [], close: () => ac.abort() };
  void (async () => {
    let buf = "";
    for await (const chunk of res.body.pipeThrough(new TextDecoderStream())) {
      buf += chunk;
      for (let i; (i = buf.indexOf("\n\n")) >= 0; buf = buf.slice(i + 2)) {
        for (const l of buf.slice(0, i).split("\n")) if (l.startsWith("data: ")) c.lines.push(l.slice(6)), c.messages.push(JSON.parse(l.slice(6)));
      }
    }
  })().catch(() => {});
  c.until = async (pred) => {
    for (const end = Date.now() + 10_000; !pred(c.messages); await sleep(5)) assert(Date.now() < end, `${s.name}: timed out; got ${c.lines.join(" | ")}`);
  };
  await c.until((m) => m.length > 0);
  c.at = (channel, seq) => c.lines[c.messages.findIndex((m) => m.channel === channel && m.seq === seq)];
  return c;
}
const got = (channel, seq) => (m) => m.some((x) => x.channel === channel && x.seq === seq);

// ── One ordered pair: what A publishes reaches B ────────────────────────────

async function pair(A, B, docs, cafe) {
  const ch = `room/${rand()}`;
  const ch2 = `room/${rand()}`;
  const open = [];
  try {
    // A client on each side, plus a second variant (another locale) on B.
    const [a, b, bde] = await Promise.all([connect(A, [ch]), connect(B, [ch]), connect(B, [ch], { "Viewdat-Locale": "de" })]);
    open.push(a, b, bde);
    await Promise.all([a, b, bde].map((c) => c.until((m) => m.length >= 2)));
    const base = a.messages[1].seq;
    assert.deepEqual([b.messages[1], bde.messages[1]], [a.messages[1], a.messages[1]], "baselines agree");

    // Same bytes, same seqs; the expansion is rendered once per variant (en, de) across the SDKs.
    const before = await Promise.all(Object.values(servers).map((s) => s.renders()));
    const seq1 = await publish(A, ch, 1);
    assert.equal(seq1, base + 1, "A's publish returns baseline + 1");
    await Promise.all([a, b, bde].map((c) => c.until(got(ch, seq1))));
    assert.equal(b.at(ch, seq1), a.at(ch, seq1), "B sends the bytes A sends");
    assert.equal(bde.at(ch, seq1), a.at(ch, seq1), "(the greeting doesn't depend on the locale)");
    const after = await Promise.all(Object.values(servers).map((s) => s.renders()));
    assert.equal(after.reduce((x, y) => x + y) - before.reduce((x, y) => x + y), 2, "one render per variant, tier-wide");

    // Replay: B serves from the log what A published.
    const seq2 = await publish(A, ch, 2);
    const seq3 = await publish(A, ch, 3);
    assert.deepEqual([seq2, seq3], [base + 2, base + 3], "seqs are consecutive");
    await a.until(got(ch, seq3));
    const r = await connect(B, [ch], { "Last-Event-ID": `${encodeURIComponent(ch)}:${seq1}` });
    open.push(r);
    await r.until(got(ch, seq3));
    assert.deepEqual(
      r.messages.slice(1).map((m) => m.seq),
      [seq2, seq3],
      "Last-Event-ID replays what was missed, in order",
    );
    assert.deepEqual(r.lines.slice(1), [a.at(ch, seq2), a.at(ch, seq3)], "the replay is the bytes that were sent live");

    // A subscription change is a reconnect (streaming §2.2.1): the client holding `ch` from A drops it and connects to
    // B with `ch` + `ch2`, its baseline for `ch` as Last-Event-ID. What was published while it was away is replayed
    // from the shared log, the new channel gets its baseline, and what A publishes next arrives live.
    const held = a.messages.filter((m) => m.channel === ch).at(-1).seq;
    a.close();
    const seq4 = await publish(A, ch, 4); // while the client is between connections
    const ch2Base = await publish(A, ch2, 0);
    const c = await connect(B, [ch, ch2], { "Last-Event-ID": `${encodeURIComponent(ch)}:${held}` });
    open.push(c);
    await c.until(got(ch, seq4));
    await c.until((m) => m.some((x) => x.channel === ch2));
    assert.deepEqual(
      c.messages.filter((m) => m.channel === ch).map((m) => m.seq),
      Array.from({ length: seq4 - held }, (_, i) => held + 1 + i),
      "the reconnect replays what the old connection missed on the old channel",
    );
    assert.equal(c.messages.find((m) => m.channel === ch2).seq, ch2Base, "the added channel starts at its baseline");
    const seq5 = await publish(A, ch2, 5);
    assert.equal(seq5, ch2Base + 1);
    await c.until(got(ch2, seq5));
    assert.equal(c.messages.filter((m) => m.channel === ch2 && m.seq === seq5).length, 1, "no duplicates");

    // Sealed args: A's document, posted to B's handler. Each SDK serializes the payload its own way, so the
    // documents agree once the seals are opened, and every SDK opens every other's.
    const keys = [{ kid: "k1", secret }];
    const opened = (doc) => JSON.stringify(JSON.parse(doc), (_k, v) => (v && typeof v.sealed === "string" ? { ...v, sealed: openSeal(keys, v.sealed) } : v));
    assert.equal(opened(docs[B.name]), opened(docs[A.name]), "the same document once the seals are opened");
    const act = JSON.parse(docs[A.name]).root.children[0].on.press;
    assert.match(act.sealed, /^k1\./);
    assert.equal(act.args, undefined, "sealed replaces args");
    assert.deepEqual(openSeal(keys, act.sealed), { kid: "k1", e: "item.buy", a: { qty: 2, sku: "A" }, p: "/" });
    const send = (body, headers = {}) => post(`${B.url}/`, { event: act.event, ...body }, headers);
    const verdict = (r) => [r.status, r.body.error?.code];
    assert.deepEqual(await send({ sealed: act.sealed }), { status: 200, body: { ops: [{ op: "setState", values: { bought: "A" } }] } }, "B opens A's seal");
    const [kid, payload, mac] = act.sealed.split(".");
    const flip = (t) => t.slice(0, -1) + (t.endsWith("A") ? "B" : "A");
    assert.deepEqual(verdict(await send({ sealed: `${kid}.${flip(payload)}.${mac}` })), [400, "invalid_seal"], "tampered payload");
    assert.deepEqual(verdict(await send({ sealed: `${kid}.${payload}.${flip(mac)}` })), [400, "invalid_seal"], "tampered mac");
    assert.deepEqual(verdict(await send({ sealed: `k9.${payload}.${mac}` })), [400, "invalid_seal"], "unknown kid");
    assert.deepEqual(verdict(await send({ args: { sku: "A", qty: 3 } })), [400, "invalid_seal"], "plain args");
    assert.deepEqual(
      verdict(await post(`${B.url}/`, { event: "item.buy", sealed: seal(keys[0], "item.other", { sku: "A", qty: 2 }, "/") }, {})),
      [400, "invalid_seal"],
      "another event",
    );
    assert.deepEqual(
      verdict(await post(`${B.url}/`, { event: "item.buy", sealed: seal(keys[0], "item.buy", { sku: "A", qty: 2 }, "/other") }, {})),
      [400, "invalid_seal"],
      "another path",
    );

    // A non-ASCII route: the seal binds the decoded path (/café), whichever SDK made it and whichever opens it.
    assert.equal(opened(cafe[B.name]), opened(cafe[A.name]), "the same document on /café once the seals are opened");
    const cact = JSON.parse(cafe[A.name]).root.children[0].on.press;
    assert.deepEqual(openSeal(keys, cact.sealed), { kid: "k1", e: "item.buy", a: { qty: 2, sku: "A" }, p: "/café" });
    const onCafe = (sealed, path = CAFE) => post(`${B.url}${path}`, { event: "item.buy", sealed }, {});
    assert.deepEqual(await onCafe(cact.sealed), { status: 200, body: { ops: [{ op: "setState", values: { bought: "A" } }] } }, "B opens A's /café seal");
    assert.equal((await onCafe(cact.sealed, `${CAFE}?ref=1`)).status, 200, "the query isn't part of the path");
    assert.deepEqual(verdict(await onCafe(act.sealed)), [400, "invalid_seal"], "the seal of / on /café");
    assert.deepEqual(
      verdict(await onCafe(seal(keys[0], "item.buy", { sku: "A", qty: 2 }, "/caf%C3%A9"))),
      [400, "invalid_seal"],
      "a seal over the encoded path",
    );
  } finally {
    for (const c of open) c.close();
  }
}

// ── Main ────────────────────────────────────────────────────────────────────

const servers = {};
// Stops the servers and removes this run's keys; also on Ctrl-C, so an interrupted run leaves nothing behind.
let cleaned;
const cleanup = () =>
  (cleaned ??= (async () => {
    for (const c of children) c.kill("SIGTERM");
    await sleep(300);
    for (const c of children) c.kill("SIGKILL");
    if (admin.isOpen) {
      for await (const keys of admin.scanIterator({ MATCH: `${prefix}:*`, COUNT: 500 })) if (keys.length) await admin.del(keys);
      await admin.quit();
    }
    rmSync(tmp, { recursive: true, force: true });
  })());
process.once("SIGINT", () => cleanup().finally(() => process.exit(130)));
const admin = createClient({ url: redisUrl });
let failed = 0;
try {
  await admin.connect();
  execFileSync("node", [join(root, "packages/cli/dist/bin.js"), "export", here("catalog.mjs"), "--out", catalog], { stdio: "inherit" });
  execFileSync("cargo", ["build", "--locked", "--example", "interop", "--features", "redis,axum"], { cwd: join(root, "sdks/rust"), stdio: "inherit" });
  for (const name of Object.keys(specs)) servers[name] = await start(name);
  const docs = Object.fromEntries(await Promise.all(Object.values(servers).map(async (s) => [s.name, await document(s)])));
  const cafe = Object.fromEntries(await Promise.all(Object.values(servers).map(async (s) => [s.name, await document(s, CAFE)])));
  for (const A of Object.values(servers)) {
    for (const B of Object.values(servers)) {
      if (A === B) continue;
      try {
        await pair(A, B, docs, cafe);
        console.log(`ok    ${A.name} -> ${B.name}`);
      } catch (e) {
        failed++;
        console.log(`FAIL  ${A.name} -> ${B.name}: ${e.message}`);
      }
    }
  }
} catch (e) {
  failed++;
  console.error(e);
} finally {
  await cleanup();
}
process.exit(failed ? 1 : 0);
