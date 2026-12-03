// Decode timing in this Node process (run it plain, or with --jitless for an interpreter-only proxy for Hermes).
//   node [--jitless] src/encoding/decode-node.mjs <payloads.json>   -> JSON on stdout
// It uses the no-eval builds of cbor-x and msgpackr: those are the ones that run where `new Function` is unavailable
// or slow (browsers under CSP, React Native), so every environment in the study measures the same code.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pkgDir } from "../lib.mjs";
import { decodeBench } from "./measure.mjs";

const require = createRequire(import.meta.url);
const cbor = require(join(pkgDir, "node_modules/cbor-x/dist/index-no-eval.cjs"));
const msgpackr = require(join(pkgDir, "node_modules/msgpackr/dist/index-no-eval.cjs"));
const lib = { cbor: new cbor.Decoder({ useRecords: false }), msgpack: new msgpackr.Unpackr({ useRecords: false }) };
const enc = { cbor: new cbor.Encoder({ useRecords: false }), msgpack: new msgpackr.Packr({ useRecords: false }) };

const payloads = JSON.parse(readFileSync(process.argv[2], "utf8"));
const minMs = Number(process.env.MIN_MS ?? 120);
const reps = Number(process.env.REPS ?? 7);
const out = { jitless: process.execArgv.includes("--jitless"), node: process.version, results: {} };
for (const [name, { json }] of Object.entries(payloads)) {
  const value = JSON.parse(json);
  const p = {
    text: json,
    json: new TextEncoder().encode(json),
    cbor: Uint8Array.from(enc.cbor.encode(value)),
    msgpack: Uint8Array.from(enc.msgpack.pack(value)),
  };
  const same = (a) => JSON.stringify(a) === JSON.stringify(value);
  if (!same(lib.cbor.decode(p.cbor)) || !same(lib.msgpack.unpack(p.msgpack))) throw new Error(`${name}: a binary round trip changed the document`);
  out.results[name] = decodeBench(p, lib, minMs, reps);
}
process.stdout.write(JSON.stringify(out));
