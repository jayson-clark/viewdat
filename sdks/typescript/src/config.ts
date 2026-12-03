import { ViewdatError } from "./errors.js";
import type { Mode } from "./encode.js";

/**
 * The mode when the app's `mode` option is absent: `VIEWDAT_MODE`
 * (`development` | `production`, surrounding whitespace trimmed; empty means
 * unset; anything else throws), else development when `NODE_ENV` is exactly
 * "development", else production. Returns the mode and where it came from.
 */
export function resolveMode(env: Record<string, string | undefined> | undefined): { mode: Mode; source: string } {
  const raw = env?.VIEWDAT_MODE;
  const m = raw?.trim();
  if (m) {
    if (m === "development" || m === "production") return { mode: m, source: "VIEWDAT_MODE" };
    throw new Error(`VIEWDAT_MODE must be "development" or "production", got ${JSON.stringify(raw)}`);
  }
  if (env?.NODE_ENV === "development") return { mode: "development", source: "NODE_ENV=development" };
  return { mode: "production", source: "the default; set VIEWDAT_MODE=development for development" };
}

export const processEnv = (): Record<string, string | undefined> | undefined =>
  (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;

/**
 * The user's identity (protocol §14): the `identity` option, else `user.id`,
 * else `user.sub`, else a string or integer user itself; an empty string is
 * not an identity, and integers must be safe. No user (no `auth`
 * hook, or one that returns null/undefined) is anonymous: `""`. Anything else
 * is a configuration error, answered `500 internal` in every mode. It is
 * resolved lazily, by the caller, only where something needs it.
 */
export function identityOf<U>(user: U, identity: ((user: U) => string) | undefined): string {
  if (user === undefined || user === null) return "";
  if (identity) {
    const v = identity(user);
    if (typeof v !== "string" || v === "") throw configError(`the identity option returned ${v === "" ? "an empty string" : typeof v}, not a non-empty string`);
    return v;
  }
  const key = (v: unknown) =>
    typeof v === "string" ? v || undefined : typeof v === "number" && Number.isSafeInteger(v) ? String(v) : typeof v === "bigint" ? String(v) : undefined;
  if (typeof user === "object") {
    const u = user as { id?: unknown; sub?: unknown };
    const k = key(u.id) ?? key(u.sub);
    if (k !== undefined) return k;
  } else {
    const k = key(user);
    if (k !== undefined) return k;
  }
  throw configError("the user from `auth` has no string or integer `id` or `sub` and isn't a string or integer itself");
}

function configError(what: string): ViewdatError {
  return new ViewdatError("internal", {
    status: 500,
    message: `configuration error: ${what}. Pass createApp({ identity: (user) => string }) to say which stable key identifies a user (stream admission, the \`user\` variant, and version ETags use it)`,
  });
}
