#!/usr/bin/env node
// The Viewdat real-socket benchmark suite: docs/guide/performance.md's budget table against server processes over TCP.
//
//   node packages/bench/src/run.mjs [--suite stream|gzip|request|storm|encoding|all] [--sdk ts,py,rs]
//                                   [--out FILE.json] [--markdown FILE.md] [--connections 10000] [--subscribers 5000]
//                                   [--from RESULTS.json] [--storm-clients 3000] [--storm-rate 10] [--storm-tight-replay 8, or 0 to skip it]
//
//   stream    10,000 idle connections (RSS per connection, connect rate) and 5,000-subscriber publish to delivery, per SDK
//   gzip      the stream tier with gzip, as browsers ask for it (streaming §2.6): 10,000 idle gzip connections, then
//             5,000 subscribers with gzip, with gzip and a per-user channel each, and uncompressed with a per-user channel
//   storm     three TS stream instances behind a proxy with Redis, one killed under load (TS only)
//   request   view load and event round trips against each SDK's example server (autocannon)
//   encoding  the wire encoding study (JSON + brotli/gzip vs CBOR and MessagePack)
//
// `--from RESULTS.json` runs nothing: it prints the budget table and writes `--markdown` from an earlier run's `--out` file.
//
// Needs: `pnpm install` and `pnpm build` at the repo root; for --sdk py, uv and `uv sync` in examples/server-python; for --sdk rs and
// the request tier, `cargo build --release` in examples/server-rust (the stream tier's Rust server builds itself); for storm, a Redis at
// VIEWDAT_BENCH_REDIS (default redis://127.0.0.1:6390). 10,000 connections need `ulimit -n` of 30,000 or more: the harness raises its own
// limit to 65,536 when the hard limit allows it.
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { machineInfo, stopAll } from "./lib.mjs";

// Re-run once under a raised file-descriptor limit (the servers and load generators inherit it).
if (!process.env.VIEWDAT_BENCH_REEXEC) {
  const soft = Number(execFileSync("sh", ["-c", "ulimit -n"], { encoding: "utf8" }).trim() || 0);
  if (soft < 65_536) {
    const r = spawnSync("sh", ["-c", 'ulimit -n 65536 2>/dev/null || ulimit -n "$(ulimit -Hn)"; exec "$0" "$@"', process.execPath, ...process.argv.slice(1)], {
      stdio: "inherit",
      env: { ...process.env, VIEWDAT_BENCH_REEXEC: "1" },
    });
    process.exit(r.status ?? 1);
  }
}

const args = Object.fromEntries(
  process.argv
    .slice(2)
    .flatMap((a, i, all) => (a.startsWith("--") ? [[a.slice(2), all[i + 1]?.startsWith("--") || all[i + 1] === undefined ? "true" : all[i + 1]]] : [])),
);
const suite = args.suite ?? "all";
const sdks = (args.sdk ?? "ts,py,rs").split(",");
const want = (s) => suite === "all" || suite === s;
const log = (...a) => console.log(...a);

const fdLimit = Number(execFileSync("sh", ["-c", "ulimit -n"], { encoding: "utf8" }).trim());
const connectionsN = Number(args.connections ?? 10_000);
if (!args.from && (want("stream") || want("storm")) && fdLimit < connectionsN * 2 + 1000) {
  console.error(
    `File-descriptor limit is ${fdLimit}; ${connectionsN} connections need about ${connectionsN * 2 + 1000}. Run \`ulimit -n 65536\` first (and check \`launchctl limit maxfiles\` on macOS).`,
  );
  process.exit(2);
}

const { SDKS, prepare } = await import("./servers.mjs");
const R = args.from
  ? JSON.parse(readFileSync(args.from, "utf8"))
  : {
      machine: machineInfo(),
      date: new Date().toISOString(),
      args: { suite, sdks, connections: connectionsN },
      connections: {},
      fanout: {},
      gzip: {},
      storm: [],
      request: [],
      skipped: {},
    };
if (!args.from) log(`machine: ${R.machine.cpu}, ${R.machine.cores} cores, ${R.machine.memGB} GB, ${R.machine.os}; node ${R.machine.node}; fd limit ${fdLimit}`);

try {
  if (!args.from && want("stream")) {
    const { connections } = await import("./suites/connections.mjs");
    const { fanout } = await import("./suites/fanout.mjs");
    for (const sdk of sdks) {
      const why = await prepare(sdk);
      if (why) {
        R.skipped[sdk] = why;
        log(`skipping ${SDKS[sdk].short}: ${why}`);
        continue;
      }
      log(`\n== stream tier: ${SDKS[sdk].label}`);
      log(`-- ${connectionsN} concurrent connections`);
      R.connections[sdk] = await connections(sdk, { n: connectionsN, log });
      log(`-- ${args.subscribers ?? 5000} subscribers, one publish to delivery x20`);
      R.fanout[sdk] = await fanout(sdk, { n: Number(args.subscribers ?? 5000), log });
    }
  }
  if (!args.from && want("gzip")) {
    const { connections } = await import("./suites/connections.mjs");
    const { fanout } = await import("./suites/fanout.mjs");
    const n = Number(args.subscribers ?? 5000);
    for (const sdk of sdks) {
      const why = await prepare(sdk);
      if (why) {
        R.skipped[sdk] = why;
        continue;
      }
      log(`\n== stream tier with gzip: ${SDKS[sdk].label}`);
      const g = (R.gzip[sdk] = {});
      log(`-- ${connectionsN} concurrent gzip connections`);
      g.connections = await connections(sdk, { n: connectionsN, gzip: true, log });
      log(`-- ${n} subscribers: uncompressed, gzip, gzip with per-user channels, uncompressed with per-user channels`);
      g.plain = await fanout(sdk, { n, log });
      g.fanout = await fanout(sdk, { n, gzip: true, log });
      g.perUser = await fanout(sdk, { n, gzip: true, perUser: true, rounds: 10, log });
      g.perUserPlain = await fanout(sdk, { n, perUser: true, rounds: 10, log });
    }
  }
  if (!args.from && want("storm")) {
    const { storm } = await import("./suites/storm.mjs");
    const clients = Number(args["storm-clients"] ?? 3000);
    const rate = Number(args["storm-rate"] ?? 10);
    const tight = Number(args["storm-tight-replay"] ?? 8);
    log("\n== restart storm: 3 TS instances + Redis behind a round-robin proxy");
    log("-- default replay buffer (maxReplay 1000)");
    R.storm.push(await storm({ clients, rate, label: "replay buffer 1,000", log }));
    if (tight > 0) {
      log(`-- tight replay buffer (maxReplay ${tight}), to force gaps`);
      R.storm.push(await storm({ clients, rate, maxReplay: tight, label: `replay buffer ${tight}`, log }));
    }
  }
  if (!args.from && want("request")) {
    const { requestTier, REQUEST_SERVERS } = await import("./suites/request.mjs");
    log("\n== request tier: example servers, 64 connections");
    for (const key of REQUEST_SERVERS) {
      const base = key.startsWith("rs") ? "rs" : key;
      if (!sdks.includes(base)) continue;
      try {
        R.request.push(await requestTier(key, { log }));
      } catch (e) {
        R.skipped[`request ${key}`] = String(e.message ?? e);
        log(`skipping request tier ${key}: ${e.message}`);
      }
    }
  }
  if (!args.from && want("encoding")) {
    const { runEncodingStudy } = await import("./encoding/run.mjs");
    log("\n== encoding study");
    R.encoding = await runEncodingStudy({ log });
  }
} finally {
  await stopAll();
}

const rep = await import("./report.mjs");
log("\n== budgets (docs/guide/performance.md), measured over real sockets");
log(rep.budgetTable(R));
if (args.out && !args.from) writeFileSync(args.out, JSON.stringify(R, null, 1));
if (args.markdown) {
  const parts = [];
  if (Object.keys(R.connections).length)
    parts.push(
      "### Idle connections\n",
      rep.connectionsTable(Object.values(R.connections)),
      "\n### Publish to delivery\n",
      rep.fanoutTable(Object.values(R.fanout)),
    );
  if (Object.keys(R.gzip ?? {}).length) parts.push("\n### Stream tier with gzip\n", rep.gzipTable(R));
  for (const s of R.storm) parts.push(`\n### Restart storm: ${s.label}\n`, rep.stormTable(s));
  if (R.request.length) parts.push("\n### Request tier\n", rep.requestTables(R.request));
  if (R.encoding)
    parts.push(
      "\n### Encoding\n",
      rep.encodingSizeTable(R.encoding),
      "",
      rep.encodingDecodeTable(R.encoding.decode.node, "Node (V8, JIT)"),
      "",
      rep.encodingDecodeTable(R.encoding.decode.jitless, "Node --jitless"),
      "",
      rep.encodingDecodeTable(R.encoding.decode.chrome, "Chrome"),
      "",
      rep.encodingEncodeTable(R.encoding),
      "",
      rep.encodingStreamTable(R.encoding),
    );
  parts.push("\n### Budgets\n", rep.budgetTable(R));
  writeFileSync(args.markdown, parts.join("\n"));
}
// A missed budget fails the run (null means not measured).
const passes = [...Object.values(R.connections ?? {}), ...Object.values(R.fanout ?? {}), ...(R.storm ?? [])].flatMap((r) => Object.values(r.pass ?? {}));
process.exit(passes.includes(false) ? 1 : 0);
