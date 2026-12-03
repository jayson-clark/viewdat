import { expect, test } from "vitest";
import { Encoder } from "../src/encode.js";
import { shop } from "../test/shop.js";
import { bigDocument, eventFixture, quiet } from "./fixtures.js";

// Reports timings for the server budgets in docs/guide/performance.md; budgets.budget.test.ts enforces them in CI.

const root = bigDocument();
const encode = (version: number, mode: "production" | "development") => () =>
  JSON.stringify(new Encoder({ catalog: shop, version, mode, logger: quiet }).document({ path: "/cart", root }));

test("encode + version-check a 2,000-node document", async ({ bench }) => {
  const names = {
    current: "production, client at the current catalog version",
    older: "production, older client (strips Text.lines and tone.info)",
    dev: "development (full Zod validation)",
    baseline: "baseline: JSON.stringify alone",
  } as const;
  const results = await bench.compare(
    bench(names.current, encode(15, "production")),
    bench(names.older, encode(6, "production")),
    bench(names.dev, encode(15, "development")),
    bench(names.baseline, () => JSON.stringify({ viewdat: "1.0", path: "/cart", root })),
  );
  for (const name of Object.values(names)) {
    const { latency } = results.get(name);
    console.log(`${name}: mean ${latency.mean.toFixed(3)} ms, p99 ${latency.p99?.toFixed(3)} ms`);
  }
});

test("per-event overhead: routing, args validation, encoding", async ({ bench }) => {
  const send = eventFixture();
  expect(await send()).toContain('"op":"remove"');
  const name = "POST /cart cart.remove through app.fetch";
  const { latency } = await bench(name, async () => void (await send())).run();
  console.log(`${name}: mean ${latency.mean.toFixed(3)} ms, p99 ${latency.p99?.toFixed(3)} ms`);
});
