import { bench, describe } from "vitest";
import { ViewStore } from "@viewdat/client/internal";
import { feedDocument, mixedBatch } from "./fixtures.js";

const doc = feedDocument(200);
const json = JSON.stringify(doc);
const batch100 = mixedBatch(100);
const batch1000 = mixedBatch(1000);

describe("client store", () => {
  bench("parse + load a 2,002-node document", () => {
    new ViewStore(JSON.parse(json));
  });
  bench(
    "apply a 100-op batch to a 2,000-node tree",
    () => {
      new ViewStore(doc).apply(batch100);
    },
    { setup: () => {} },
  );
  bench("apply a 1,000-op batch", () => {
    new ViewStore(doc).apply(batch1000);
  });
  const store = new ViewStore(doc);
  for (let i = 0; i < 2000; i++) store.subscribeState(`sel-${i % 200}`, () => {});
  let n = 0;
  bench("keystroke: writeState with 2,000 state subscribers", () => {
    store.writeState("q", `typed ${n++}`);
  });
});
