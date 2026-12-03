import type { EnvKey, EnvRef, Json, Literal, StateRef } from "@viewdat/protocol";

/**
 * A state reference (protocol §4.1): `state("plan")`, `state("plan", { eq: "pro" })`,
 * `state("hidden", { not: true })`.
 */
export function state(key: string, opts?: { eq?: Json; not?: boolean }): StateRef {
  const ref: StateRef = { $state: key };
  if (opts?.eq !== undefined) ref.eq = opts.eq;
  if (opts?.not) ref.not = true;
  return ref;
}

/** Delivers `value` verbatim, with no reference resolution inside it (protocol §4.2). */
export function literal(value: Json): Literal {
  return { $literal: value };
}

/**
 * An environment reference (protocol §4.4): a fact about the client's device that only the client knows.
 * `env("breakpoint")`, `env("breakpoint", { eq: "md" })`, `env("colorScheme", { eq: "dark" })`,
 * `env("reducedMotion", { not: true })`. The key is `breakpoint`, `orientation`, `colorScheme`, or `reducedMotion`.
 * `min` (on `breakpoint` only, never with `eq`) is true from that breakpoint up, in the catalog's order:
 * `env("breakpoint", { min: "md" })`; `env("breakpoint", { min: "lg", not: true })` is "narrower than lg".
 */
export function env(key: EnvKey, opts?: { eq?: Json; not?: boolean; min?: string }): EnvRef {
  const ref: EnvRef = { $env: key };
  if (opts?.eq !== undefined) ref.eq = opts.eq;
  if (opts?.not) ref.not = true;
  if (opts?.min !== undefined) {
    if (key !== "breakpoint") throw new TypeError(`env: min is only for breakpoint, not ${key}`);
    if (opts.eq !== undefined) throw new TypeError("env: min and eq can't be combined");
    ref.min = opts.min;
  }
  return ref;
}
