// Timing helpers for the encoding study. `decodeBench` is self-contained (no imports, no Node APIs), so the
// same source runs in Node, in Node with --jitless, and, stringified, in headless Chrome.

/** Median time of `fn` in microseconds: calibrated so each of `reps` samples runs for about `minMs`. */
export function timeIt(fn, minMs = 120, reps = 7) {
  fn();
  fn();
  let n = 1;
  for (;;) {
    const t = performance.now();
    for (let i = 0; i < n; i++) fn();
    const d = performance.now() - t;
    if (d >= minMs / 4) {
      n = Math.max(1, Math.ceil((n * minMs) / d));
      break;
    }
    n *= 2;
  }
  const samples = [];
  for (let r = 0; r < reps; r++) {
    const t = performance.now();
    for (let i = 0; i < n; i++) fn();
    samples.push(((performance.now() - t) / n) * 1000);
  }
  samples.sort((a, b) => a - b);
  return samples[Math.floor(samples.length / 2)];
}

/**
 * Decodes one payload every way and returns median microseconds per decode.
 * `p` = { text, json, cbor, msgpack } with the three encodings as Uint8Arrays (and the JSON text).
 * `lib` = { cbor: { decode }, msgpack: { unpack } }. Results are the same object tree every time (checked by the caller).
 */
export function decodeBench(p, lib, minMs, reps) {
  const td = new TextDecoder();
  let sink = 0;
  const keep = (v) => {
    sink += v && typeof v === "object" ? 1 : 0;
    return v;
  };
  const out = {
    "JSON.parse(string)": timeIt(() => keep(JSON.parse(p.text)), minMs, reps),
    "JSON bytes→string→parse": timeIt(() => keep(JSON.parse(td.decode(p.json))), minMs, reps),
    CBOR: timeIt(() => keep(lib.cbor.decode(p.cbor)), minMs, reps),
    MessagePack: timeIt(() => keep(lib.msgpack.unpack(p.msgpack)), minMs, reps),
  };
  out.sink = sink;
  return out;
}
