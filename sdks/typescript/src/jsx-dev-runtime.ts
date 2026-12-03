import { jsx } from "./jsx-runtime.js";

export { Fragment, type JSX } from "./jsx-runtime.js";

/** Development variant of `jsx` (same behavior; the extra arguments are ignored). */
export function jsxDEV(type: Parameters<typeof jsx>[0], props: Record<string, unknown>, key?: unknown, ..._rest: unknown[]): any {
  return jsx(type, props, key);
}
