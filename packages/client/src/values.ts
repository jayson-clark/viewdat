import type { EnvRef, Json, StateRef, Value } from "@viewdat/protocol";

/**
 * Sets `obj[key] = value` as an own data property. Plain assignment of `__proto__`
 * (a legal JSON key) would replace the object's prototype instead.
 */
export function setKey<T>(obj: Record<string, T>, key: string, value: T): void {
  if (key === "__proto__") Object.defineProperty(obj, key, { value, enumerable: true, writable: true, configurable: true });
  else obj[key] = value;
}

/** Whether `v` is a JSON object (not null, not an array). */
export function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Whether `v` is a plain state reference, `{ $state }` and nothing else: what a bindable prop binds to (§5.1). */
export function isPlainRef(v: unknown): v is { $state: string } {
  return isObj(v) && typeof v.$state === "string" && Object.keys(v).length === 1;
}

/** Reads one state key; `undefined` means unset. */
export type StateReader = (key: string) => Json | undefined;

/**
 * The client's environment (§4.4): the facts `$env` references read. A key that is absent is a fact the client
 * can't determine, and resolves to `null`.
 */
export interface Env {
  /** A value of the catalog's `breakpoint` token group. */
  breakpoint?: string;
  orientation?: "portrait" | "landscape";
  colorScheme?: "light" | "dark";
  reducedMotion?: boolean;
}

/** The name of one environment fact (`breakpoint`, `orientation`, `colorScheme`, `reducedMotion`). */
export type EnvKey = keyof Env;

export const ENV_KEYS: readonly EnvKey[] = ["breakpoint", "orientation", "colorScheme", "reducedMotion"];

const NO_ENV: Env = {};
const NO_ORDER: readonly string[] = Object.freeze([]);

/** `false`, `null`, `0`, `""` (and unset) are falsy; everything else is truthy (§4.1). */
export function truthy(v: Json | undefined): boolean {
  return !(v === false || v === null || v === 0 || v === "" || v === undefined);
}

/** JSON structural equality: key order ignored, numbers by value. */
export function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  const aArr = Array.isArray(a);
  if (aArr !== Array.isArray(b)) return false;
  if (aArr) {
    const bb = b as unknown[];
    if (a.length !== bb.length) return false;
    for (let i = 0; i < a.length; i++) if (!deepEqual(a[i], bb[i])) return false;
    return true;
  }
  const ao = a as Record<string, unknown>;
  const bo = b as Record<string, unknown>;
  const ak = Object.keys(ao);
  if (ak.length !== Object.keys(bo).length) return false;
  for (const k of ak) {
    if (!Object.hasOwn(bo, k) || !deepEqual(ao[k], bo[k])) return false;
  }
  return true;
}

export function resolveStateRef(ref: StateRef, read: StateReader): Json {
  const raw = read(ref.$state);
  const v = raw === undefined ? null : raw;
  if ("eq" in ref) {
    const eq = deepEqual(v, ref.eq);
    return ref.not === true ? !eq : eq;
  }
  return ref.not === true ? !truthy(v) : v;
}

/**
 * Resolves an `$env` reference (§4.4): an unknown key or an unknown fact is `null`. `min` compares the current
 * breakpoint's position with its own in the catalog's order: `null` without a breakpoint or for a name the
 * catalog doesn't have, and for an invalid reference (`min` on another key, or with `eq`).
 */
export function resolveEnvRef(ref: EnvRef, env: Env, breakpoints: readonly string[] = NO_ORDER): Json {
  const raw = typeof ref.$env === "string" && ENV_KEYS.includes(ref.$env) ? env[ref.$env] : undefined;
  let v: Json = raw === undefined ? null : raw;
  if ("min" in ref) {
    if (ref.$env !== "breakpoint" || "eq" in ref) return null;
    const at = typeof v === "string" ? breakpoints.indexOf(v) : -1;
    const min = typeof ref.min === "string" ? breakpoints.indexOf(ref.min) : -1;
    v = at < 0 || min < 0 ? null : at >= min;
    return ref.not === true ? !truthy(v) : v;
  }
  if ("eq" in ref) {
    const eq = deepEqual(v, ref.eq);
    return ref.not === true ? !eq : eq;
  }
  return ref.not === true ? !truthy(v) : v;
}

/**
 * Resolves every reference in `value` to plain JSON (§4). `env` is the client's environment for `$env` references,
 * and `breakpoints` the catalog's breakpoint order (narrowest first), which `min` compares positions in.
 * Unchanged subtrees are returned by identity, so a value without
 * references costs a walk but no allocation.
 */
export function resolve(value: Value, read: StateReader, env: Env = NO_ENV, breakpoints: readonly string[] = NO_ORDER): Json {
  if (typeof value !== "object" || value === null) return value;
  if (Array.isArray(value)) {
    let out: Json[] | null = null;
    for (let i = 0; i < value.length; i++) {
      const r = resolve(value[i] as Value, read, env, breakpoints);
      if (out === null && r !== value[i]) out = value.slice(0, i) as Json[];
      if (out !== null) out.push(r);
    }
    return out ?? (value as Json[]);
  }
  if ("$state" in value) return resolveStateRef(value as StateRef, read);
  if ("$literal" in value) return (value as { $literal: Json }).$literal;
  if ("$env" in value) return resolveEnvRef(value as EnvRef, env, breakpoints);
  let out: Record<string, Json> | null = null;
  for (const k in value) {
    const v = (value as Record<string, Value>)[k] as Value;
    const r = resolve(v, read, env, breakpoints);
    if (out === null && r !== v) {
      out = {};
      for (const k2 in value) {
        if (k2 === k) break;
        setKey(out, k2, (value as Record<string, Json>)[k2] as Json);
      }
    }
    if (out !== null) setKey(out, k, r);
  }
  return out ?? (value as Record<string, Json>);
}

/**
 * Collects the state keys a value reads, into `into`, and the environment keys into `envInto` when given.
 * Does not descend into `$literal`.
 */
export function collectRefKeys(value: Value | undefined, into: Set<string>, envInto?: Set<EnvKey>): Set<string> {
  if (typeof value !== "object" || value === null) return into;
  if (Array.isArray(value)) {
    for (const v of value) collectRefKeys(v, into, envInto);
    return into;
  }
  if ("$state" in value) {
    into.add((value as StateRef).$state);
    return into;
  }
  if ("$literal" in value) return into;
  if ("$env" in value) {
    const key = (value as EnvRef).$env;
    if (envInto && ENV_KEYS.includes(key)) envInto.add(key);
    return into;
  }
  for (const k in value) collectRefKeys((value as Record<string, Value>)[k], into, envInto);
  return into;
}
