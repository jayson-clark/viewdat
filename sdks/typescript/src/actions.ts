import type {
  Action,
  AppAction,
  ApplyAction,
  BackAction,
  BoolOrRef,
  Concurrency,
  NavigateAction,
  Op,
  OpenUrlAction,
  Presentation,
  RefreshAction,
  SequenceAction,
  ServerAction,
  SetStateAction,
  StateRef,
  ToggleStateAction,
  Value,
} from "@viewdat/protocol";
import type { ActionName, Catalog, ParamsOf } from "@viewdat/catalog";
import type { OptimisticSourceOp, SourceOp } from "./types.js";

/** Copies `src` into `into`, skipping undefined values. */
export function assignDefined<T extends object>(into: T, src: object | undefined): T {
  if (src) for (const [k, v] of Object.entries(src)) if (v !== undefined) (into as Record<string, unknown>)[k] = v;
  return into;
}

interface Common {
  /** Fire at most once per node instance (protocol §7). */
  once?: boolean;
}

/** Options for `server(event, opts)`: the optional fields of a `server` action (protocol §7.3). */
export interface ServerOptions extends Common {
  args?: Record<string, Value>;
  /** State keys to send; default `"none"`. */
  send?: "all" | "none" | string[];
  pending?: string;
  concurrency?: Concurrency;
  concurrencyKey?: string;
  debounce?: number;
  onError?: Action;
  /**
   * A preview the client applies at dispatch and removes when the request settles (protocol §7.3.2).
   * Only ops it can take back; nodes inside may not be section references.
   */
  optimistic?: readonly OptimisticSourceOp[];
  /** Normally stamped by section expansion; set it only to override. */
  sectionId?: string;
  /**
   * Seal the action's `args` (protocol §7.3.1): the SDK sends `sealed` instead of `args`,
   * and a handler registered `{ sealed: true }` accepts the event only with a genuine one. Needs the app's
   * `sealKeys`. The args are constants (no state references) and readable by the client: sealed is not encrypted.
   */
  seal?: boolean;
}

/** `{ do: "server", event, ... }` (protocol §7.3). Defaults are omitted on encode. */
export function server(event: string, opts?: ServerOptions): ServerAction {
  return assignDefined<ServerAction>({ do: "server", event }, opts);
}

/** Shows a view of this app at an in-app path (protocol §7.2); `replace` swaps the current view, `presentation` defaults to `"push"`. */
export function navigate(to: string | StateRef, opts?: Common & { replace?: BoolOrRef; presentation?: Presentation }): NavigateAction {
  return assignDefined<NavigateAction>({ do: "navigate", to }, opts);
}

/** Pops the current view, or dismisses it if it was presented as a modal or sheet (protocol §7.2). */
export function back(opts?: Common): BackAction {
  return assignDefined<BackAction>({ do: "back" }, opts);
}

/** Opens a URL outside the app, if the client's URL allowlist permits it (protocol §7.2, §7.5). */
export function openUrl(url: string | StateRef, opts?: Common): OpenUrlAction {
  return assignDefined<OpenUrlAction>({ do: "openUrl", url }, opts);
}

/** Shallow-merges `values` into client state; `null` deletes a key (protocol §7.2). */
export function setState(values: Record<string, Value>, opts?: Common): SetStateAction {
  return assignDefined<SetStateAction>({ do: "setState", values }, opts);
}

/** Sets `state[key]` to the negation of its truthiness (protocol §7.2). */
export function toggleState(key: string, opts?: Common): ToggleStateAction {
  return assignDefined<ToggleStateAction>({ do: "toggleState", key }, opts);
}

/** Applies ops locally, with no network (protocol §7.2). Nodes inside may not be section references. */
export function apply(ops: readonly (Op | SourceOp)[], opts?: Common): ApplyAction {
  return assignDefined<ApplyAction>({ do: "apply", ops: ops as Op[] }, opts);
}

/** Runs actions in order: `sequence(a, b, c)`, or with a trailing options object: `sequence(a, b, { once: true })`. */
export function sequence(...args: [...Action[]] | [...Action[], Common]): SequenceAction {
  const last: unknown = args[args.length - 1];
  const opts = typeof last === "object" && last !== null && !Array.isArray(last) && !("do" in last) ? (args.pop() as Common) : undefined;
  if (args.some((a) => !a || typeof a !== "object" || Array.isArray(a)))
    throw new TypeError("sequence(a, b, ...) takes actions as arguments, not an array: spread it, sequence(...actions)");
  return assignDefined<SequenceAction>({ do: "sequence", actions: args as Action[] }, opts);
}

/** Reloads the view: `keep` names the state keys that keep their value, and `within` (ms) spreads a broadcast's refreshes. */
export function refresh(opts?: Common & { keep?: string[]; within?: number }): RefreshAction {
  return assignDefined<RefreshAction>({ do: "refresh" }, opts);
}

/**
 * The typed app-action builder of a catalog; get it from `components(catalog)`:
 *
 *   const { Button, action } = components(catalog);
 *   action("toast.show", { text: "Saved" }, { once: true });
 *
 * Params and options are separate arguments, so a param named `once` is fine.
 */
export type ActionBuilder<Cat> = <N extends ActionName<Cat>>(
  name: N,
  ...args: {} extends ParamsOf<Cat, N> ? [params?: ParamsOf<Cat, N>, opts?: Common] : [params: ParamsOf<Cat, N>, opts?: Common]
) => AppAction;

/** @internal Built by `components(catalog)`. */
export function actionBuilder<Cat extends Catalog<any, any, any>>(): ActionBuilder<Cat> {
  return ((name: string, params?: Record<string, Value>, opts?: Common) =>
    assignDefined(assignDefined<AppAction>({ do: name }, params), opts)) as ActionBuilder<Cat>;
}
