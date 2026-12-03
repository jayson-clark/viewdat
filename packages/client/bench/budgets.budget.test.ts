import { expect, it } from "vitest";
import { ViewStore } from "@viewdat/client/internal";
import { feedDocument, mixedBatch } from "./fixtures.js";

/**
 * Client budgets from docs/guide/performance.md, measured as the median of many runs.
 * The budgets target a mid-range Android phone, so on a desktop they have a lot of headroom.
 * Each check also has a regression limit: 3x the result recorded on the reference machine,
 * scaled by this machine's slowdown (JSON.stringify of the document against the reference,
 * never below 1x). The tighter of the two applies, so a real slowdown fails long before the
 * phone budget would.
 */
const REFERENCE_STRINGIFY_MS = 0.105;
// Results on the reference machine (M5 Pro, 2026-12-03), in ms.
const BASELINE = { load: 0.8, apply100: 0.05, apply1000: 0.4, keystroke: 0.00003 };
const TIME_REGRESSION = 3;
let cachedSlowdown: number | undefined;
function limit(target: number, baseline: number): number {
  if (cachedSlowdown === undefined) {
    const ms = median(() => void JSON.stringify(doc));
    cachedSlowdown = Math.max(1, ms / REFERENCE_STRINGIFY_MS);
    console.log(`JSON.stringify baseline: ${ms.toFixed(3)} ms (machine slowdown ${cachedSlowdown.toFixed(2)}x)`);
  }
  return Math.min(target, TIME_REGRESSION * baseline) * cachedSlowdown;
}
function median(fn: () => void, setup: () => void = () => {}, runs = 60): number {
  for (let i = 0; i < 10; i++) {
    setup();
    fn();
  }
  const times: number[] = [];
  for (let i = 0; i < runs; i++) {
    setup();
    const t = performance.now();
    fn();
    times.push(performance.now() - t);
  }
  times.sort((a, b) => a - b);
  return times[Math.floor(times.length / 2)]!;
}

const doc = feedDocument(200);
const json = JSON.stringify(doc);

it("parse and load a 2,000-node document < 30 ms", () => {
  const ms = median(() => void new ViewStore(JSON.parse(json)));
  console.log(`load 2k: ${ms.toFixed(3)} ms`);
  expect(ms).toBeLessThan(limit(30, BASELINE.load));
});

it("apply a 100-op batch to a 2,000-node tree < 2 ms", () => {
  const batch = mixedBatch(100);
  let store!: ViewStore;
  const ms = median(
    () => void store.apply(batch),
    () => (store = new ViewStore(doc)),
  );
  console.log(`apply 100: ${ms.toFixed(3)} ms`);
  expect(store.apply([]).ok).toBe(true);
  expect(ms).toBeLessThan(limit(2, BASELINE.apply100));
});

it("apply a 1,000-op batch < 16 ms", () => {
  const batch = mixedBatch(1000);
  let store!: ViewStore;
  const ms = median(
    () => {
      const r = store.apply(batch);
      if (!r.ok) throw new Error(r.error.message);
    },
    () => (store = new ViewStore(doc)),
    30,
  );
  console.log(`apply 1000: ${ms.toFixed(3)} ms`);
  expect(ms).toBeLessThan(limit(16, BASELINE.apply1000));
});

it("keystroke state write notifies only that key's readers, < 4 ms", () => {
  const store = new ViewStore(doc);
  let calls = 0;
  for (let i = 0; i < 200; i++) store.subscribeState(`sel-${i}`, () => calls++);
  let qCalls = 0;
  store.subscribeState("q", () => qCalls++);
  let n = 0;
  // Per write, timed over 1,000 writes per sample: one write is near the timer's resolution.
  const ms =
    median(
      () => {
        for (let i = 0; i < 1000; i++) store.writeState("q", `t${n++}`);
      },
      undefined,
      50,
    ) / 1000;
  console.log(`keystroke: ${(ms * 1000).toFixed(3)} µs per write`);
  expect(calls).toBe(0);
  expect(qCalls).toBeGreaterThan(0);
  expect(ms).toBeLessThan(limit(4, BASELINE.keystroke));
});

it("a batch copies each node at most once", () => {
  const store = new ViewStore(doc);
  const ops = Array.from({ length: 500 }, (_, i) => ({ op: "insert" as const, parent: "feed", nodes: [{ type: "Row", id: `n-${i}` }] }));
  const r = store.apply(ops);
  if (!r.ok) throw new Error(r.error.message);
  // feed and root are copied once each, however many inserts there are.
  expect(r.stats.copied).toBe(2);
});
