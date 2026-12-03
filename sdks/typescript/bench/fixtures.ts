import { z } from "zod";
import { components, createApp, event, ops, server, state, type Logger, type SourceNode } from "@viewdat/server";
import { shop } from "../test/shop.js";

const { Stack, Text, Button, List, ListItem } = components(shop);
export const quiet: Logger = { warn: () => {}, error: () => {} };

/** 2,001 nodes: a List of 666 rows, each a ListItem with a Text and a Button (666 × 3 + 3). */
export function bigDocument(): SourceNode {
  const rows: SourceNode[] = [];
  for (let i = 0; i < 666; i++) {
    rows.push(
      ListItem({
        id: `row-${i}`,
        title: `Item ${i}`,
        subtitle: `$${(i * 1.25).toFixed(2)}`,
        children: [
          Text({ text: `Description of item ${i}`, variant: "body", tone: i % 7 === 0 ? "info" : "neutral", lines: 2 }),
          Button({
            id: `remove-${i}`,
            label: "Remove",
            busy: state(`removing-${i}`),
            onPress: server("cart.remove", { args: { sku: `SKU-${i}` }, pending: `removing-${i}`, concurrency: "drop", concurrencyKey: `remove-${i}` }),
          }),
        ],
      }),
    );
  }
  return Stack({ id: "root", gap: "md", children: [Text({ id: "title", text: "Cart", variant: "title" }), List({ id: "list", children: rows })] });
}

/** An app with one typical event, and a function that posts it through app.fetch. */
export function eventFixture() {
  const app = createApp({ catalog: shop, mode: "production", logger: quiet });
  app.view("/cart", {
    render: () => ({ root: Text({ id: "t", text: "Cart" }) }),
    events: {
      "cart.remove": event({
        args: z.object({ sku: z.string() }),
        handler: (_ctx, { sku }) => [ops.remove(`item-${sku}`, { ifExists: true }), ops.replace(Text({ id: "cart-total", text: "$12.00", variant: "title" }))],
      }),
    },
  });
  const body = JSON.stringify({ event: "cart.remove", args: { sku: "A" } });
  const headers = { "Content-Type": "application/json", "Viewdat-Protocol": "1.0", "Viewdat-Catalog": "shop@12" };
  return async () => (await app.fetch(new Request("http://h/cart", { method: "POST", headers, body }))).text();
}

/** The median of `runs` timed calls of `fn`, in ms, after 20 warm-up calls. */
export async function median(fn: () => unknown, runs = 100): Promise<number> {
  for (let i = 0; i < 20; i++) await fn();
  const times: number[] = [];
  for (let i = 0; i < runs; i++) {
    const t = performance.now();
    await fn();
    times.push(performance.now() - t);
  }
  times.sort((a, b) => a - b);
  return times[Math.floor(times.length / 2)]!;
}

/**
 * The budgets are for the reference machine (Apple M-series), where JSON.stringify of the
 * benchmark document takes REFERENCE_STRINGIFY_MS. Shared CI runners are often 2-4x slower,
 * so budgets scale by this machine's stringify time (never below 1x). A real regression still
 * fails, because it slows the measured code relative to plain stringify.
 */
export const REFERENCE_STRINGIFY_MS = 0.19;
let cachedSlowdown: number | undefined;
export async function machineSlowdown(root: SourceNode = bigDocument()): Promise<number> {
  if (cachedSlowdown !== undefined) return cachedSlowdown;
  const ms = await median(() => JSON.stringify({ viewdat: "1.0", path: "/cart", root }));
  const f = Math.max(1, ms / REFERENCE_STRINGIFY_MS);
  console.log(`JSON.stringify baseline: ${ms.toFixed(3)} ms (machine slowdown ${f.toFixed(2)}x)`);
  return (cachedSlowdown = f);
}

/**
 * Each check has two limits: the published target (docs/guide/performance.md) and a regression
 * limit, a multiple of the result recorded on the reference machine. The tighter one applies, so
 * a slowdown fails long before it reaches a target with lots of headroom. Timings get 3x (they
 * vary up to ~2.5x run to run on a busy machine) and scale by the machine slowdown; memory gets 2x.
 */
export const TIME_REGRESSION = 3;
export const MEMORY_REGRESSION = 2;
export function timeLimit(target: number, baseline: number, slowdown: number): number {
  return Math.min(target, TIME_REGRESSION * baseline) * slowdown;
}
export function memoryLimit(target: number, baseline: number): number {
  return Math.min(target, MEMORY_REGRESSION * baseline);
}
