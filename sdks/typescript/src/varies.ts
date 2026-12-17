/**
 * The development check for `varies` (http.md §7): a render that reads a context dimension it didn't declare fails
 * loudly, so a cached or shared response can't silently depend on something its cache key leaves out. Production
 * never calls this, so it costs nothing there.
 */
import { ViewdatError } from "./errors.js";
import type { ClientInfo } from "./client.js";
import type { Dimension } from "./expand.js";

/** The `ctx.client` members that read a dimension (`supports` reads the client's catalog version). */
const CLIENT_DIMENSIONS: Record<string, Dimension> = { locale: "locale", timezone: "timezone", platform: "platform", catalog: "catalog", supports: "catalog" };

/**
 * `ctx` with reads of `ctx.user` and of the dimension members of `ctx.client` checked against `declared`. The result
 * inherits everything else from `ctx`. Without `declared` (no `varies`: everything is declared) it is `ctx` itself.
 */
/**
 * The unguarded context behind a guarded one, for SDK code that reads dimensions on the app's behalf and declares what
 * its output varies on some other way (a remote section adds the platform's `Vary`, sections §8.1).
 */
export const UNGUARDED: unique symbol = Symbol.for("viewdat.unguarded");

/** `ctx` itself, or the context a development guard wraps. */
export const unguarded = <C>(ctx: C): C => (ctx as { [UNGUARDED]?: C })[UNGUARDED] ?? ctx;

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
