import { expect, it } from "vitest";
import { Encoder } from "../src/encode.js";
import { shop } from "../test/shop.js";
import { bigDocument, eventFixture, machineSlowdown, median, quiet, timeLimit } from "./fixtures.js";

// Results on the reference machine (M5 Pro, 2026-12-03), in ms: the regression baselines.
const BASELINE = { encode: { 15: 0.4, 6: 0.48 } as Record<number, number>, event: 0.02 };

const root = bigDocument();

async function slowdown(): Promise<number> {
  return machineSlowdown(root);
}

it("the benchmark document really has 2,000+ nodes", () => {
  const count = (n: { children?: unknown[]; slots?: Record<string, unknown[]>; fallback?: unknown }): number =>
    1 +
    ((n.children ?? []) as never[]).reduce((s: number, c) => s + count(c), 0) +
    Object.values(n.slots ?? {}).reduce((s: number, l) => s + (l as never[]).reduce((t: number, c) => t + count(c), 0), 0) +
    (n.fallback ? count(n.fallback as never) : 0);
  expect(count(JSON.parse(JSON.stringify(root)))).toBeGreaterThanOrEqual(2000);
});

it("encode and version-check a 2,000-node document < 2 ms", async () => {
  const s = await slowdown();
  for (const version of [15, 6]) {
    const budget = timeLimit(2, BASELINE.encode[version]!, s);
    const ms = await median(() => JSON.stringify(new Encoder({ catalog: shop, version, mode: "production", logger: quiet }).document({ path: "/cart", root })));
    console.log(`encode 2k nodes for shop@${version}: ${ms.toFixed(3)} ms (limit ${budget.toFixed(2)} ms)`);
    expect(ms).toBeLessThan(budget);
  }
});

it("per-event overhead (routing, args validation, encoding) < 0.25 ms", async () => {
  const budget = timeLimit(0.25, BASELINE.event, await slowdown());
  const send = eventFixture();
  const ms = await median(send, 500);
  console.log(`event round trip through app.fetch: ${ms.toFixed(3)} ms (limit ${budget.toFixed(3)} ms)`);
  expect(ms).toBeLessThan(budget);
});
