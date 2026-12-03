import { defineConfig } from "vitest/config";
import base from "./vitest.config.js";

/** Performance budgets (docs/guide/performance.md). Run alone: `pnpm bench:budgets`. */
export default defineConfig({
  ...base,
  test: { include: ["{packages/*,sdks/typescript}/bench/**/*.budget.test.ts"], fileParallelism: false },
});
