import type { StreamFetch } from "@viewdat/client";
import { fetchTextStream } from "@viewdat/client/internal";

// Declared here so no Node or bundler typings are needed; Metro resolves the literal call below.
declare const require: (id: string) => unknown;

/**
 * Expo's `fetch` (`expo/fetch`, Expo SDK 52+) when the app has it, else undefined. It streams
 * response bodies, which React Native's own `fetch` does not.
 *
 * The `require` is guarded by `try`/`catch` on purpose: Metro treats a `require` in a `try`
 * block as an optional dependency, so a bare React Native app without `expo` still bundles, and
 * the call just throws here at runtime (also under Node ESM, where there is no `require`).
 */
export function expoFetch(): typeof fetch | undefined {
  try {
    const m = require("expo/fetch") as { fetch?: typeof fetch } | undefined;
    return typeof m?.fetch === "function" ? m.fetch : undefined;
  } catch {
    return undefined;
  }
}

/** A `StreamFetch` over Expo's streaming `fetch`, or undefined without it. */
export function expoFetchStream(fetchImpl: typeof fetch | undefined = expoFetch()): StreamFetch | undefined {
  return fetchImpl && fetchTextStream(fetchImpl);
}
