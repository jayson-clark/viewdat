import { defineConfig } from "vitest/config";
import { fileURLToPath } from "node:url";

const pkgs = fileURLToPath(new URL("./packages/", import.meta.url));
const tsSdk = fileURLToPath(new URL("./sdks/typescript/src/", import.meta.url));

export default defineConfig({
  resolve: {
    alias: [
      // @viewdat/server lives in sdks/typescript, outside packages/
      { find: /^@viewdat\/server\/(.+)$/, replacement: `${tsSdk}$1` },
      { find: /^@viewdat\/server$/, replacement: `${tsSdk}index` },
      // @viewdat/<pkg>/<subpath> → packages/<pkg>/src/<subpath>.ts(x)
      { find: /^@viewdat\/([a-z-]+)\/(.+)$/, replacement: `${pkgs}$1/src/$2` },
      // @viewdat/<pkg> → packages/<pkg>/src/index.ts(x)
      { find: /^@viewdat\/([a-z-]+)$/, replacement: `${pkgs}$1/src/index` },
    ],
  },
  test: {
    include: ["{packages/*,sdks/typescript}/test/**/*.test.{ts,tsx}", "scripts/*.test.mjs"],
    benchmark: { include: ["{packages/*,sdks/typescript}/bench/**/*.bench.ts"] },
  },
});
