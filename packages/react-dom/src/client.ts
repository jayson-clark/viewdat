import { createClient as createCoreClient, type ClientOptions, type ViewdatClient } from "@viewdat/client";
import { isCatalog } from "@viewdat/catalog/runtime";

/** Options for the web `createClient`: the client options (`platform` defaults to `"web"`). */
export type WebClientOptions = ClientOptions;

declare const process: { env: { NODE_ENV?: string } };

const devBuild = (() => {
  try {
    return process.env.NODE_ENV !== "production";
  } catch {
    return false;
  }
})();

let warnedZod = false;

/** `createClient` with `platform: "web"`. */
export function createClient(options: WebClientOptions): ViewdatClient {
  if (devBuild && !warnedZod && isCatalog(options.catalog) && inBrowser()) {
    warnedZod = true;
    console.warn(
      "[viewdat] createClient got the TypeScript catalog, which brings zod into the browser bundle. " +
        "Pass catalog.json through catalogFromJson from @viewdat/catalog/runtime instead (client guide: Bundle size).",
    );
  }
  return createCoreClient({ ...options, platform: options.platform ?? "web" });
}

/** A real browser: not server rendering, and not jsdom in tests. */
function inBrowser(): boolean {
  const g = globalThis as { document?: unknown; navigator?: { userAgent?: string } };
  return g.document !== undefined && !/jsdom/i.test(g.navigator?.userAgent ?? "");
}
