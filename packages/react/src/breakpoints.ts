import type { BoolOrRef, Json, Value } from "@viewdat/protocol";
import { breakpointWidthErrors } from "@viewdat/catalog/internal";
import { resolve, truthy } from "@viewdat/client/internal";

/** The configured breakpoints by ascending minimum width, with the catalog's order. */
export interface BreakpointTable {
  /** The configured breakpoints, narrowest first. */
  readonly names: readonly string[];
  readonly widths: readonly number[];
  /** The configured option itself: name → minimum width. */
  readonly byName: Readonly<Record<string, number>>;
  /** The catalog's breakpoints, narrowest first (catalog-format §2): what `min` and breakpoint maps compare positions in. */
  readonly order: readonly string[];
}

/**
 * The table of a `breakpoints` option for a catalog's breakpoint `order`; null without breakpoints. Throws when
 * a name isn't the catalog's or the widths don't increase in its order (protocol §4.4).
 */
export function breakpointTable(breakpoints: Readonly<Record<string, number>> | undefined, order: readonly string[]): BreakpointTable | null {
  if (!breakpoints) return null;
  const problems = breakpointWidthErrors(order, breakpoints);
  if (problems.length) throw new TypeError(`ViewdatProvider: breakpoints: ${problems.join("; ")}`);
  const names = order.filter((n) => breakpoints[n] !== undefined);
  if (!names.length) return null;
  return { names, widths: names.map((n) => breakpoints[n]!), byName: breakpoints, order };
}

const NONE: readonly number[] = Object.freeze([]);
const noState = () => undefined;

/**
 * For a `visible` that is an `$env` reference on `breakpoint`: the indices of the breakpoints where it hides
 * the node (empty: it never does). Null for any other `visible`.
 */
export function hiddenIn(visible: BoolOrRef | undefined, table: BreakpointTable): readonly number[] | null {
  if (typeof visible !== "object" || visible === null || !("$env" in visible) || visible.$env !== "breakpoint") return null;
  let hidden: number[] | undefined;
  for (let i = 0; i < table.names.length; i++) {
    const shown = truthy(resolve(visible as Value, noState, { breakpoint: table.names[i]! }, table.order) as Json);
    if (!shown) (hidden ??= []).push(i);
  }
  return hidden ?? NONE;
}
