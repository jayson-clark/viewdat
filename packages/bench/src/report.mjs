// Markdown tables for the report, and the budget summary printed at the end of a run.
import { fixed } from "./lib.mjs";
import { SDKS } from "./servers.mjs";

const f = (x, d = 1) => fixed(x, d);
const n0 = (x) => (Number.isFinite(x) ? Math.round(x).toLocaleString("en-US") : "n/a");
const mark = (ok) => (ok === null || ok === undefined ? "n/a" : ok ? "pass" : "FAIL");
const sdkName = (k) => SDKS[k]?.short ?? k;

export function connectionsTable(rs) {
  const rows = rs.map(
    (r) =>
      `| ${sdkName(r.sdk)} | ${n0(r.connected)} / ${n0(r.n)} | ${n0(r.connectsPerSecond)} /s | ${f(r.helloP50)} / ${f(r.helloP99)} | ${f(r.rssBaselineMB, 0)} → ${f(r.rssLoadedMB, 0)} MB | **${f(r.kbPerConnection)} KB** | ${r.probesDelivered} | ${r.serverConnectionsAfterClose} |`,
  );
  return [
    "| SDK | Connected | Connect rate | Hello p50 / p99 (ms) | Server RSS | RSS per connection | Publish probes delivered | Server connections after close |",
    "|---|---:|---:|---:|---:|---:|---:|---:|",
    ...rows,
  ].join("\n");
}

export function fanoutTable(rs) {
  const rows = rs.map(
    (r) =>
      `| ${sdkName(r.sdk)} | ${n0(r.connected)} | ${n0(r.deliveries)} / ${n0(r.expectedDeliveries)} | ${f(r.perSubscriber.p50)} / **${f(r.perSubscriber.p99)}** / ${f(r.perSubscriber.max)} | ${f(r.lastSubscriber.p50)} / ${f(r.lastSubscriber.p99)} / ${f(r.lastSubscriber.max)} | ${f(r.rendersPerPublish, 0)} |`,
  );
  return [
    "| SDK | Subscribers | Deliveries | Per subscriber p50 / p99 / max (ms) | Last subscriber per publish p50 / p99 / max (ms) | Renders per publish |",
    "|---|---:|---:|---:|---:|---:|",
    ...rows,
  ].join("\n");
}

/** The stream tier with gzip (`--suite gzip`): server CPU and wire bytes per delivery, and latency. */
export function gzipTable(R) {
  const rows = [];
  for (const [sdk, g] of Object.entries(R.gzip ?? {})) {
    const row = (label, r) =>
      rows.push(
        `| ${sdkName(sdk)} | ${label} | ${f(r.cpuUsPerDelivery, 1)} µs | ${f(r.wireBytesPerDelivery, 0)} B | ${f(r.perSubscriber.p50)} / **${f(r.perSubscriber.p99)}** | ${r.perUserMessage ? `${f(r.perUserMessage.p50)} / ${f(r.perUserMessage.p99)}` : "–"} |`,
      );
    if (g.plain) row("broadcast, uncompressed", g.plain);
    if (g.fanout) row("broadcast, gzip", g.fanout);
    if (g.perUserPlain) row("per-user + broadcast, uncompressed", g.perUserPlain);
    if (g.perUser) row("per-user + broadcast, gzip", g.perUser);
  }
  const mem = Object.entries(R.gzip ?? {})
    .filter(([, g]) => g.connections)
    .map(
      ([sdk, g]) =>
        `| ${sdkName(sdk)} | ${n0(g.connections.connected)} / ${n0(g.connections.n)} | **${f(g.connections.kbPerConnection)} KB** | ${g.connections.probesDelivered} |`,
    );
  return [
    `| SDK | Workload (${n0(Object.values(R.gzip ?? {})[0]?.fanout?.n ?? 0)} subscribers) | Server CPU per delivery | Wire bytes per delivery | Broadcast p50 / p99 (ms) | Per-user message p50 / p99 (ms) |`,
    "|---|---|---:|---:|---:|---:|",
    ...rows,
    "",
    "| SDK | Idle gzip connections | RSS per connection | Publish probes delivered |",
    "|---|---:|---:|---:|",
    ...mem,
  ].join("\n");
}

export function stormTable(r) {
  const o = r.outcomes;
  return [
    "| Measure | Value |",
    "|---|---:|",
    `| Clients / publish rate | ${n0(r.clients)} / ${r.publishRate} |`,
    `| Replay limit (\`maxReplay\`) / \`recoveryWindow\` | ${r.maxReplay} / ${n0(r.recoveryWindowMs)} ms |`,
    `| Connections per instance before the kill | ${r.distributionBefore.join(" / ")} |`,
    `| Connections on the killed instance | ${n0(r.killedConnections)} |`,
    `| Replacement instance ready after | ${n0(r.replacementReadyMs)} ms |`,
    `| Clients that dropped / reconnected / still down | ${n0(r.droppedClients)} / ${n0(r.reconnected)} / ${n0(r.stillDown)} |`,
    `| Drops observed within (after the kill) | ${f(r.dropSpreadMs.min, 0)}–${f(r.dropSpreadMs.max, 0)} ms |`,
    `| Time to reconnect p50 / p99 / max | ${f(r.reconnectMs.p50, 0)} / ${f(r.reconnectMs.p99, 0)} / ${f(r.reconnectMs.max, 0)} ms |`,
    `| Failed attempts per outage (max) | ${r.failedAttempts.max} |`,
    `| Channel resumes, client view: current / replayed / gap | ${n0(o.current)} / ${n0(o.replay)} / ${n0(o.gap)} |`,
    `| Channel resumes, server counters: replay hits / misses | ${n0(r.server.replayHits)} / ${n0(r.server.replayMisses)} |`,
    `| Recovery refreshes (clients) | ${n0(r.refresh.count)} (${n0(r.refresh.clients)}) |`,
    r.refresh.count
      ? `| Refresh delay after gap detection p50 / max | ${f(r.refresh.delayMs.p50, 0)} / ${f(r.refresh.delayMs.max, 0)} ms (window ${n0(r.recoveryWindowMs)} ms) |`
      : "| Refresh delay | none sent |",
    r.refresh.count
      ? `| Refresh time after the kill, first / last | ${f(r.refresh.offsetFromKillMs.min, 0)} / ${f(r.refresh.offsetFromKillMs.max, 0)} ms |`
      : "",
    r.refresh.count
      ? `| Busiest 250 ms bucket of refreshes | ${n0(r.refresh.peakPer250ms)} of ${n0(r.refresh.count)} (${f((100 * r.refresh.peakPer250ms) / r.refresh.count, 0)}%) |`
      : "",
    r.refresh.count
      ? `| Refresh request latency p50 / p99 / max | ${f(r.refresh.latencyMs.p50, 1)} / ${f(r.refresh.latencyMs.p99, 1)} / ${f(r.refresh.latencyMs.max, 1)} ms (${r.refresh.failed} failed) |`
      : "",
    `| Batches published (publish errors) | ${n0(r.published)} (${r.publishErrors}) |`,
    `| Clients without a gap: batches lost / duplicates applied / duplicates delivered | ${n0(r.integrity.cleanClients)} clients: ${r.integrity.lostWithin} / ${r.integrity.dupApplied} / ${r.integrity.dupDelivered} |`,
    `| Clients with a recovery refresh: batches neither applied nor covered | ${n0(r.integrity.recoveredClients)} clients: ${r.integrity.lostRecovered} |`,
  ]
    .filter(Boolean)
    .join("\n");
}

export function requestTables(rs) {
  const ids = rs[0].rows.map((r) => r.id);
  const col = (r, id) => r.rows.find((x) => x.id === id);
  const head = `| Scenario | ${rs.map((r) => (r.server === "rs1" ? "Rust ×1" : r.server === "rs" ? "Rust ×N" : sdkName(r.server))).join(" | ")} |`;
  const sep = `|---|${rs.map(() => "---:").join("|")}|`;
  const table = (title, cell) =>
    [`**${title}**`, "", head, sep, ...ids.map((id) => `| ${col(rs[0], id).label} | ${rs.map((r) => cell(col(r, id))).join(" | ")} |`)].join("\n");
  return [
    table("Throughput at 64 connections (req/s)", (c) => n0(c.rps)),
    table("Latency at 64 connections, p50 / p99 (ms)", (c) => `${c.p50} / ${c.p99}`),
    table("Round trip with one request in flight, p50 / p99 (ms)", (c) => `${f(c.c1p50, 2)} / ${f(c.c1p99, 2)}`),
    table("Server CPU per request (µs, from ps)", (c) => n0(c.cpuUsPerReq)),
    table("Response on the wire (bytes, `Accept-Encoding: br, gzip`)", (c) => `${n0(c.wireBytes)} (${n0(c.rawBytes)} raw)`),
  ].join("\n\n");
}

export function encodingSizeTable(d) {
  const rows = [];
  for (const [name, s] of Object.entries(d.sizes)) {
    const cell = (v) => `${n0(s[v].raw)} / ${n0(s[v].gzip)} / ${n0(s[v].br5)}`;
    const pct = (v, k) => `${f((100 * (s[v][k] - s.JSON[k])) / s.JSON[k], 0)}%`;
    rows.push(
      `| ${name} | ${cell("JSON")} | ${cell("CBOR")} (${pct("CBOR", "raw")} / ${pct("CBOR", "gzip")} / ${pct("CBOR", "br5")}) | ${cell("MessagePack")} (${pct("MessagePack", "raw")} / ${pct("MessagePack", "gzip")} / ${pct("MessagePack", "br5")}) |`,
    );
  }
  return ["| Payload | JSON raw / gzip / brotli | CBOR (change vs JSON) | MessagePack (change vs JSON) |", "|---|---:|---:|---:|", ...rows].join("\n");
}

export function encodingDecodeTable(env, title) {
  if (!env || env.skipped) return `${title}: skipped (${env?.skipped ?? "not run"})`;
  const rows = Object.entries(env.results).map(([name, r]) => {
    const j = r["JSON.parse(string)"];
    const ratio = (x) => `${f(x / j, 1)}×`;
    return `| ${name} | ${f(j, 1)} | ${f(r["JSON bytes→string→parse"], 1)} | ${f(r.CBOR, 1)} (${ratio(r.CBOR)}) | ${f(r.MessagePack, 1)} (${ratio(r.MessagePack)}) |`;
  });
  return [
    `**${title}** (µs per decode, median; ratio is vs \`JSON.parse(string)\`)`,
    "",
    "| Payload | `JSON.parse(string)` | JSON from bytes | CBOR | MessagePack |",
    "|---|---:|---:|---:|---:|",
    ...rows,
  ].join("\n");
}

export function encodingEncodeTable(d) {
  const rows = Object.entries(d.encode)
    .filter(([name]) => d.sizes[name].kind !== "document" || name !== "2,000-node document")
    .map(
      ([name, e]) => `| ${name} | ${f(e.JSON, 2)} | ${f(e.CBOR, 2)} (${f(e.CBOR / e.JSON, 1)}×) | ${f(e.MessagePack, 2)} (${f(e.MessagePack / e.JSON, 1)}×) |`,
    );
  return ["| Payload | `JSON.stringify` | CBOR encode | MessagePack encode |", "|---|---:|---:|---:|", ...rows].join("\n");
}

export function encodingStreamTable(d) {
  const base = d.streamBytes.JSON.gzipPerMessage;
  const rows = Object.entries(d.streamBytes).map(
    ([v, s]) => `| ${v} | ${f(s.rawPerMessage, 0)} | ${f(s.gzipPerMessage, 1)} (${f((100 * (s.gzipPerMessage - base)) / base, 0)}%) |`,
  );
  return [
    `Bytes per message over ${d.streamMessages} channel messages (varied cart batches and price updates) compressed as an SSE gzip body ([streaming §2.6](../../../spec/streaming.md#26-compression)): flushed per message, each against the last 4 KB sent:`,
    "",
    "| Encoding | Before gzip | After gzip (change vs JSON) |",
    "|---|---:|---:|",
    ...rows,
  ].join("\n");
}

/** The budget summary: one row per budget line, with the measured value and a verdict. */
export function budgetRows(R) {
  const rows = [];
  for (const r of Object.values(R.connections ?? {}))
    rows.push(["Idle connection memory < 50 KB", sdkName(r.sdk), `${f(r.kbPerConnection)} KB RSS per connection`, mark(r.pass.memory)]);
  for (const r of Object.values(R.connections ?? {}))
    rows.push([
      "Connections per process >= 10,000",
      sdkName(r.sdk),
      `${n0(r.connected)} healthy, ${n0(r.connectsPerSecond)} connects/s`,
      mark(r.pass.connections),
    ]);
  for (const r of Object.values(R.fanout ?? {}))
    rows.push([
      "Publish to delivery, 5,000 subscribers, p99 < 250 ms",
      sdkName(r.sdk),
      `p99 ${f(r.perSubscriber.p99)} ms (last subscriber max ${f(r.lastSubscriber.max)} ms)`,
      mark(r.pass.p99),
    ]);
  for (const r of R.storm ?? []) {
    rows.push([
      `Restart storm (${r.label}): every client connected, then reconnected after the kill`,
      "TS + Redis",
      `${n0(r.connectedAtStart)} / ${n0(r.clients)} connected, ${n0(r.reconnected)} of ${n0(r.droppedClients)} dropped clients back, ${n0(r.stillDown)} still down`,
      mark(r.pass.allReconnected),
    ]);
    rows.push([
      `Restart storm (${r.label}): recoveries spread within recoveryWindow`,
      "TS + Redis",
      r.refresh.count
        ? `${n0(r.refresh.count)} refreshes, the last ${f(r.refresh.delayMs.max, 0)} ms after gap detection (window ${n0(r.recoveryWindowMs)} ms)`
        : "no gaps, so no refreshes to spread",
      mark(r.pass.refreshesWithinWindow),
    ]);
    if (r.pass.noRecoveryWithinBuffer !== null)
      rows.push([
        `Restart storm (${r.label}): none for channels within the replay buffer`,
        "TS + Redis",
        `${n0(r.refresh.count)} refreshes, ${n0(r.outcomes.replay)} channel resumes replayed`,
        mark(r.pass.noRecoveryWithinBuffer),
      ]);
    rows.push([
      `Restart storm (${r.label}): no batch lost or duplicated`,
      "TS + Redis",
      `lost ${r.integrity.lostWithin + r.integrity.lostRecovered}, duplicated ${r.integrity.dupApplied + r.integrity.dupDelivered}`,
      mark(r.pass.noLoss && r.pass.noDup),
    ]);
  }
  for (const r of R.request ?? []) {
    const events = r.rows.filter((x) => x.kind === "event");
    const typical = events.filter((x) => x.id !== "more");
    rows.push([
      "Typical event response, compressed < 512 B",
      r.server === "rs1" ? "Rust ×1" : sdkName(r.server),
      typical.map((x) => `${x.id} ${n0(x.wireBytes)} B`).join(", "),
      mark(typical.every((x) => x.wireBytes < 512)),
    ]);
    const like = events.find((x) => x.id === "like");
    rows.push([
      "Per-event overhead < 0.25 ms (CPU per event incl. HTTP stack)",
      r.server === "rs1" ? "Rust ×1" : sdkName(r.server),
      `${f(like.cpuUsPerReq, 0)} µs CPU, ${f(like.c1p50, 2)} ms p50 round trip alone`,
      mark(like.cpuUsPerReq < 250),
    ]);
  }
  return rows;
}

export function budgetTable(R) {
  return ["| Budget | SDK | Measured | Result |", "|---|---|---|---|", ...budgetRows(R).map((r) => `| ${r.join(" | ")} |`)].join("\n");
}
