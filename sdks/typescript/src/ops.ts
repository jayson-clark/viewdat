import { isThemeId } from "@viewdat/protocol";
import type { Action, Animate, BoolOrRef, Json, Position, Value } from "@viewdat/protocol";
import { assignDefined } from "./actions.js";
import { isDeferRef } from "./types.js";
import type {
  Source,
  SourceInsertOp,
  SourceMoveOp,
  SourceOp,
  SourceRemoveOp,
  SourceReplaceOp,
  SourceRootOp,
  SourceSetStateOp,
  SourceUpdateOp,
} from "./types.js";

interface TargetOptions {
  animate?: Animate;
  ifExists?: boolean;
}
interface PlaceOptions {
  /** Default `"children"`. */
  slot?: string;
  /** Default `"end"`. */
  at?: Position;
  animate?: Animate;
}

function replace(node: Source, opts?: TargetOptions): SourceReplaceOp;
function replace(id: string, node: Source, opts?: TargetOptions): SourceReplaceOp;
function replace(a: string | Source, b?: Source | TargetOptions, c?: TargetOptions): SourceReplaceOp {
  if (typeof a === "string") return assignDefined<SourceReplaceOp>({ op: "replace", id: a, node: b as Source }, c);
  const id = isDeferRef(a) ? a.defer : a.id;
  if (!id) throw new Error(`ops.replace(node): the node has no id; use ops.replace(id, node)`);
  return assignDefined<SourceReplaceOp>({ op: "replace", id, node: a }, b as TargetOptions | undefined);
}

/**
 * Op builders (protocol §6). Nodes may be section references; the SDK
 * expands them before sending. To run an action on the client (navigate, refresh,
 * show a toast), put the action itself in the list.
 */
export const ops = {
  /** `replace(node)` targets the node's own id; `replace(id, node)` targets `id`. */
  replace,
  /** Inserts nodes into a slot of `parent`, by default at the end of `children` (protocol §6.4). */
  insert(parent: string, nodes: Source | readonly Source[], opts?: PlaceOptions): SourceInsertOp {
    const list = Array.isArray(nodes) ? [...(nodes as Source[])] : [nodes as Source];
    return assignDefined<SourceInsertOp>({ op: "insert", parent, nodes: list }, opts);
  },
  /** Removes a node and its subtree; not the root (protocol §6.5). */
  remove(id: string, opts?: TargetOptions): SourceRemoveOp {
    return assignDefined<SourceRemoveOp>({ op: "remove", id }, opts);
  },
  /** Moves an existing node to a new place, keeping its subtree and UI state (protocol §6.6). */
  move(id: string, parent: string, opts?: PlaceOptions & { ifExists?: boolean }): SourceMoveOp {
    return assignDefined<SourceMoveOp>({ op: "move", id, parent }, opts);
  },
  /** Sets the whole tree; `null` empties the view (protocol §6.13). The only op that fills an empty view. */
  root(node: Source | null, opts?: { animate?: Animate }): SourceRootOp {
    return assignDefined<SourceRootOp>({ op: "root", node }, opts);
  },
  /** Shallow-merges into a node: `null` removes a prop or handler (protocol §6.3). */
  update(
    id: string,
    changes: { props?: Record<string, Value | null>; on?: Record<string, Action | null>; visible?: BoolOrRef; ifExists?: boolean },
  ): SourceUpdateOp {
    return assignDefined<SourceUpdateOp>({ op: "update", id }, changes);
  },
  /** Shallow-merges into the state map; `null` deletes a key (protocol §6.7). */
  setState(values: Record<string, Value>): SourceSetStateOp {
    return { op: "setState", values };
  },
  /**
   * The answer to a form's send (interactivity guide: Forms): one `setState` that sets the error key
   * `<form>.error.<field>` of every field in `errors` and clears (`null`) the error key of every other field in
   * `fields`, so errors from an earlier attempt never linger. A field in `errors` but not in `fields` is set too.
   */
  formErrors(form: string, fields: readonly string[], errors: Readonly<Record<string, string | null | undefined>> = {}): SourceSetStateOp {
    const values: Record<string, Value> = {};
    for (const f of fields) values[`${form}.error.${f}`] = null;
    for (const [f, message] of Object.entries(errors)) if (message != null) values[`${form}.error.${f}`] = message;
    return { op: "setState", values };
  },
  /** Shallow-merges into `document.meta`; `null` deletes a key (protocol §6.8). */
  meta(values: Record<string, Json>): SourceOp {
    return { op: "meta", values };
  },
  /** Sets the view's theme id; `null` goes back to the client's default theme (protocol §6.12). */
  theme(id: string | null): SourceOp {
    if (id !== null && !isThemeId(id)) throw new Error(`ops.theme: "${id}" is not a theme id (1 to 128 characters from A-Za-z0-9._@-)`);
    return { op: "theme", theme: id };
  },
  /** Adds a channel to the view's subscriptions (protocol §6.11). */
  subscribe(channel: string): SourceOp {
    return { op: "subscribe", channel };
  },
  /** Removes a channel from the view's subscriptions (protocol §6.11). */
  unsubscribe(channel: string): SourceOp {
    return { op: "unsubscribe", channel };
  },
};
