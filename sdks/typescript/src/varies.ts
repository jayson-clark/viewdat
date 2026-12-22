/** What output may vary on (`varies`, http.md §7): the dimensions, the headers behind them, and the development check. */
import { ViewdatError } from "./errors.js";
import type { ClientInfo } from "./client.js";

/** Context dimensions a section's (or view's) output may depend on (sections §2, http.md §7). */
export type Dimension = "locale" | "timezone" | "catalog" | "platform" | "user";

/** Every context dimension, in canonical order. */
export const ALL_DIMENSIONS: readonly Dimension[] = ["locale", "timezone", "platform", "catalog", "user"];

/** The request header behind each `varies` dimension (`user` has none: it is `Authorization`/cookies, covered by `private`). */
export const VARY_HEADER: Record<Exclude<Dimension, "user">, string> = {
  locale: "Viewdat-Locale",
  timezone: "Viewdat-Timezone",
  platform: "Viewdat-Platform",
  catalog: "Viewdat-Catalog",
};

/** The dimension behind each request header (lower-case), for reading the `Vary` of a platform's answer. */
export const HEADER_DIMENSION: ReadonlyMap<string, Dimension> = new Map<string, Dimension>([
  ...Object.entries(VARY_HEADER).map(([d, h]): [string, Dimension] => [h.toLowerCase(), d as Dimension]),
  ["authorization", "user"],
  ["cookie", "user"],
]);

// ── The development check ───────────────────────────────────────────────────

/** The `ctx.client` members that read a dimension (`supports` reads the client's catalog version). */
const CLIENT_DIMENSIONS: Record<string, Dimension> = { locale: "locale", timezone: "timezone", platform: "platform", catalog: "catalog", supports: "catalog" };

/** Where a guarded context keeps the context it wraps. */
const UNGUARDED: unique symbol = Symbol("viewdat.unguarded");

/**
 * The context a development guard wraps, or `ctx` itself: for SDK code that reads dimensions on the app's behalf and
 * declares what its output varies on some other way (a remote section adds the platform's `Vary`, sections §8.1).
 */
export const unguarded = <C>(ctx: C): C => (ctx as { [UNGUARDED]?: C })[UNGUARDED] ?? ctx;

/**
 * `ctx` with reads of `ctx.user` and of the dimension members of `ctx.client` checked against `declared`, so a cached or
 * shared response can't silently depend on something its cache key leaves out. Production never calls this. The result
 * inherits everything else from `ctx`. Without `declared` (no `varies`: everything is declared) it is `ctx` itself.
 */
export function guardContext<C extends { user: unknown; client: ClientInfo<any> }>(ctx: C, declared: readonly Dimension[] | undefined, what: string): C {
  if (!declared) return ctx;
  const need = (dimension: Dimension, read: string): void => {
    if (declared.includes(dimension)) return;
    throw new ViewdatError("undeclared_varies", {
      status: 500,
      message: `${what} read ${read}, which varies on "${dimension}", but it declares varies: [${declared.join(", ")}]. Add "${dimension}" to its varies, or stop reading it`,
    });
  };
  const client = new Proxy(ctx.client, {
    get(target, key) {
      const dimension = typeof key === "string" ? CLIENT_DIMENSIONS[key] : undefined;
      if (dimension) need(dimension, `ctx.client.${String(key)}`);
      return Reflect.get(target, key, target);
    },
  });
  return Object.create(ctx, {
    user: {
      enumerable: true,
      get() {
        need("user", "ctx.user");
        return ctx.user;
      },
    },
    client: { enumerable: true, value: client },
    [UNGUARDED]: { value: ctx },
  }) as C;
}
