// The wire encoding study: JSON + brotli/gzip against CBOR and MessagePack.
//
//   node packages/bench/src/encoding/run.mjs [--out data.json]
//
// Payloads are captured from the example app (capture.mjs). For each: sizes (raw, gzip, brotli), decode time on
// Node, in Node without a JIT (an interpreter-only proxy for Hermes, which isn't available here), and in headless
// Chrome, then the server-side encode cost of a channel message, and the compressed size of a stream of them.
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { brotliCompressSync, brotliDecompressSync, constants, deflateRawSync, gunzipSync, gzipSync, inflateRawSync } from "node:zlib";
import { fixed, here, pkgDir } from "../lib.mjs";
import { browserDecode } from "./browser.mjs";
import { timeIt } from "./measure.mjs";

const require = createRequire(import.meta.url);
const cbor = require(join(pkgDir, "node_modules/cbor-x/dist/index-no-eval.cjs"));
const msgpackr = require(join(pkgDir, "node_modules/msgpackr/dist/index-no-eval.cjs"));
const cborEnc = new cbor.Encoder({ useRecords: false });
const mpEnc = new msgpackr.Packr({ useRecords: false });
const mpRecords = new msgpackr.Packr(); // msgpackr's default: the (non-standard) record extension

export const VARIANTS = ["JSON", "CBOR", "MessagePack"];
const brotli = (b, q) => brotliCompressSync(b, { params: { [constants.BROTLI_PARAM_QUALITY]: q, [constants.BROTLI_PARAM_SIZE_HINT]: b.length } });

export async function runEncodingStudy({ log = console.log, browser = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "viewdat-bench-enc-"));
  try {
    const capturedFile = join(dir, "captured.json");
    execFileSync(process.execPath, ["--import", "tsx", join(here, "encoding/capture.mjs"), capturedFile], {
      cwd: pkgDir,
      env: { ...process.env, TSX_TSCONFIG_PATH: join(pkgDir, "../../examples/server/tsconfig.json") },
      stdio: ["ignore", "ignore", "inherit"],
    });
    const captured = JSON.parse(readFileSync(capturedFile, "utf8"));
    const stream = captured.__stream;
    delete captured.__stream;
    const payloads = Object.fromEntries(Object.entries(captured).map(([k, v]) => [k, { kind: v.kind, note: v.note, json: v.json }]));
    const payloadFile = join(dir, "payloads.json");
    writeFileSync(payloadFile, JSON.stringify(payloads));

    // ── Sizes ──
    const encoded = {};
    const sizes = {};
    for (const [name, p] of Object.entries(payloads)) {
      const value = JSON.parse(p.json);
      const bytes = { JSON: Buffer.from(p.json, "utf8"), CBOR: Buffer.from(cborEnc.encode(value)), MessagePack: Buffer.from(mpEnc.pack(value)) };
      encoded[name] = { text: p.json, json: new Uint8Array(bytes.JSON), cbor: new Uint8Array(bytes.CBOR), msgpack: new Uint8Array(bytes.MessagePack) };
      sizes[name] = { kind: p.kind, note: p.note, msgpackrRecords: mpRecords.pack(value).length };
      for (const v of VARIANTS) {
        const b = bytes[v];
        sizes[name][v] = { raw: b.length, gzip: gzipSync(b).length, br5: brotli(b, 5).length, br11: brotli(b, 11).length };
      }
    }
    log(`  sizes: ${Object.keys(sizes).length} payloads`);

    // ── Decode: Node, Node without JIT, Chrome ──
    const decode = { node: null, jitless: null, chrome: null };
    const child = (flags) =>
      JSON.parse(
        execFileSync(process.execPath, [...flags, join(here, "encoding/decode-node.mjs"), payloadFile], {
          encoding: "utf8",
          maxBuffer: 1 << 28,
          env: { ...process.env, MIN_MS: flags.length ? "300" : "120" },
        }),
      );
    decode.node = child([]);
    log("  decode: node done");
    decode.jitless = child(["--jitless"]);
    log("  decode: node --jitless done");
    if (browser) {
      decode.chrome = await browserDecode(encoded);
      log(`  decode: chrome ${decode.chrome.skipped ? `skipped (${decode.chrome.skipped})` : `done (${decode.chrome.browser})`}`);
    }

    // ── Decompression (native, so a constant per byte, but it's part of what the client pays) ──
    const decompress = {};
    for (const name of Object.keys(payloads)) {
      decompress[name] = {};
      for (const [v, b] of [
        ["JSON", encoded[name].json],
        ["CBOR", encoded[name].cbor],
        ["MessagePack", encoded[name].msgpack],
      ]) {
        const gz = gzipSync(b);
        const br = brotli(b, 5);
        decompress[name][v] = { gzip: timeIt(() => gunzipSync(gz)), br: timeIt(() => brotliDecompressSync(br)) };
      }
    }

    // ── Server encode CPU: one channel message encoded once per variant (per locale, per publish) ──
    const encode = {};
    for (const name of Object.keys(payloads)) {
      const value = JSON.parse(payloads[name].json);
      encode[name] = {
        JSON: timeIt(() => JSON.stringify(value)),
        CBOR: timeIt(() => cborEnc.encode(value)),
        MessagePack: timeIt(() => mpEnc.pack(value)),
      };
    }

    // ── A stream: 200 channel messages compressed as an SSE connection's gzip body is (streaming §2.6): each message
    // sync-flushed, compressed against the last 4 KB sent (the SDKs' shared history; level 6, windowBits 13) ──
    const messages = JSON.parse(stream.json);
    const streamBytes = {};
    const SEGMENT = { level: 6, windowBits: 13, memLevel: 8, finishFlush: constants.Z_SYNC_FLUSH };
    for (const [v, enc] of [
      ["JSON", (m) => `data: ${JSON.stringify(m)}\n\n`],
      // SSE is a text protocol: a binary body has to be base64 on a data: line (a WebSocket could carry it raw).
      ["CBOR (base64 in SSE)", (m) => `data: ${Buffer.from(cborEnc.encode(m)).toString("base64")}\n\n`],
      ["MessagePack (base64 in SSE)", (m) => `data: ${Buffer.from(mpEnc.pack(m)).toString("base64")}\n\n`],
      ["CBOR (raw, e.g. WebSocket)", (m) => Buffer.from(cborEnc.encode(m))],
      ["MessagePack (raw, e.g. WebSocket)", (m) => Buffer.from(mpEnc.pack(m))],
    ]) {
      const segments = [];
      let history = Buffer.alloc(0);
      let rawLen = 0;
      for (const m of messages) {
        const chunk = Buffer.from(enc(m));
        rawLen += chunk.length;
        segments.push(deflateRawSync(chunk, history.length ? { ...SEGMENT, dictionary: history } : SEGMENT));
        history = Buffer.concat([history, chunk]).subarray(-4096);
      }
      const body = Buffer.concat(segments);
      // It must decode as one continuous stream, as the client's gzip decoder reads it.
      if (inflateRawSync(body, { finishFlush: constants.Z_SYNC_FLUSH }).length !== rawLen) throw new Error(`${v}: stream doesn't decode`);
      // Per message: the segments, plus the gzip header, final block, and trailer (20 bytes) spread over the stream.
      streamBytes[v] = { rawPerMessage: rawLen / messages.length, gzipPerMessage: (body.length + 20) / messages.length };
    }

    return { sizes, decode, decompress, encode, streamBytes, streamMessages: messages.length, versions: { cborX: cbor.version ?? "1.6.9", msgpackr: "2.1.4" } };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const out = process.argv[process.argv.indexOf("--out") + 1];
  const data = await runEncodingStudy();
  if (process.argv.includes("--out")) writeFileSync(out, JSON.stringify(data, null, 1));
  else console.log(JSON.stringify(data, null, 1).slice(0, 4000), `\n… (${fixed(JSON.stringify(data).length / 1024, 0)} KB; pass --out to save)`);
  process.exit(0);
}
