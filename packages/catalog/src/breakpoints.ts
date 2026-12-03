/*
 * Breakpoint maps (catalog-format §2), zod-free: exported from `@viewdat/catalog/runtime` for clients and component
 * libraries. A map is `{ base, <breakpoint>?: ... }`; a level applies from its breakpoint up until a wider level
 * sets another value.
 */

/** Whether a prop value is a breakpoint map (an object with `base`) rather than a plain value. */
export function isBreakpointMap(v: unknown): v is { base: unknown; readonly [breakpoint: string]: unknown } {
  return typeof v === "object" && v !== null && !Array.isArray(v) && "base" in v;
}

/**
 * The value of a breakpoint map at a level: `level` is an index into `["base", ...order]` (0 is `base`).
 * A plain value is returned as it is.
 */
export function valueAtLevel<T>(
  value: T | { base: T; readonly [breakpoint: string]: T | undefined } | undefined,
  order: readonly string[],
  level: number,
): T | undefined {
  if (!isBreakpointMap(value)) return value as T | undefined;
  for (let i = Math.min(level, order.length); i > 0; i--) {
    const v = value[order[i - 1]!];
    if (v !== undefined) return v as T;
  }
  return value.base as T;
}

/** The level of a breakpoint name: its position in `order` plus one (`base` is 0); 0 for no or an unknown breakpoint. */
export function levelOf(order: readonly string[], breakpoint: string | undefined): number {
  return breakpoint === undefined ? 0 : order.indexOf(breakpoint) + 1;
}

/** The levels above `base` (ascending) at which a value has its own entry; empty for a plain value. */
export function levelsIn(value: unknown, order: readonly string[]): number[] {
  if (!isBreakpointMap(value)) return [];
  const out: number[] = [];
  for (let i = 0; i < order.length; i++) if (value[order[i]!] !== undefined) out.push(i + 1);
  return out;
}

/**
 * Checks a client's breakpoint widths against the catalog's order: every name is a catalog breakpoint and
 * the widths increase in the catalog's order (protocol §4.4). Returns the problems (empty: fine).
 */
export function breakpointWidthErrors(order: readonly string[], widths: Readonly<Record<string, number>>): string[] {
  const out: string[] = [];
  let prev: [string, number] | undefined;
  for (const name of Object.keys(widths)) if (!order.includes(name)) out.push(`"${name}" is not a breakpoint of the catalog (${order.join(", ") || "none"})`);
  for (const name of order) {
    const w = widths[name];
    if (w === undefined) continue;
    if (typeof w !== "number" || !Number.isFinite(w)) out.push(`the width of "${name}" must be a number`);
    else if (prev && w <= prev[1]) out.push(`"${name}" (${w}px) must be wider than "${prev[0]}" (${prev[1]}px): widths increase in the catalog's order`);
    else prev = [name, w];
  }
  return out;
}
