/**
 * Viewdat protocol 1.0 wire types.
 *
 * Mirrors spec/schema/protocol.schema.json. The prose in spec/protocol.md is
 * normative; if these types and the prose disagree, the types are the bug.
 * Zero runtime dependencies.
 */

export const PROTOCOL_VERSION = "1.0";
/** The major version of `PROTOCOL_VERSION`. A client rejects documents of any other major (§8). */
export const PROTOCOL_MAJOR = 1;

// ── Values ─────────────────────────────────────────────────────────────────

/** A JSON scalar. */
export type JsonPrimitive = string | number | boolean | null;
/** Any plain JSON value. */
export type Json = JsonPrimitive | Json[] | { [key: string]: Json };

/** `{ "$state": key, eq?, not? }` (§4.1). */
export interface StateRef {
  $state: string;
  eq?: Json;
  not?: true;
}

/** `{ "$literal": value }`: delivered verbatim, never resolved (§4.2). */
export interface Literal {
  $literal: Json;
}

/** The environment facts `$env` reads (§4.4). */
export type EnvKey = "breakpoint" | "orientation" | "colorScheme" | "reducedMotion";

/** `{ "$env": key, eq?, not? }`: a fact about the device the client runs on (§4.4). */
export interface EnvRef {
  $env: EnvKey;
  eq?: Json;
  not?: true;
  /** On `breakpoint` only, never with `eq`: true from this breakpoint up, in the catalog's order (§4.4). */
  min?: string;
}

/** Any JSON value; objects with a `$`-prefixed key must be a StateRef, Literal, or EnvRef. */
export type Value = JsonPrimitive | StateRef | Literal | EnvRef | Value[] | { [key: string]: Value };

/** A boolean, or a reference that resolves to one by truthiness (§4.1). */
export type BoolOrRef = boolean | StateRef | EnvRef;

// ── Nodes and documents ────────────────────────────────────────────────────

/** One node of the tree: a catalog component with its props, children, slots, and handlers (§3). */
export interface Node {
  type: string;
  id?: string;
  props?: Record<string, Value>;
  children?: Node[];
  slots?: Record<string, Node[]>;
  on?: Record<string, Action>;
  visible?: BoolOrRef;
  fallback?: Node;
  /** Development only: where the node came from in the server's source (§3.3). Clients ignore it. */
  $src?: Record<string, Json>;
}

/**
 * Client behavior hints on a document (§2): refresh when the view becomes visible again, and whether it may be
 * persisted for offline use (§10); `"first"` also opens the saved copy at once, online too, and then revalidates it.
 */
export interface DocumentOptions {
  refreshOnFocus?: boolean;
  offline?: boolean | "first";
}

/** One view's document: the tree, its initial state, and view-level fields (§2). */
export interface Document {
  viewdat: string;
  path: string;
  /** `null`: the view is empty (§2.1). */
  root: Node | null;
  state?: Record<string, Value>;
  channels?: string[];
  /** Progressive documents only: placeholder ids still to come, on the first NDJSON line (streaming §1.2). */
  deferred?: string[];
  meta?: Record<string, Json>;
  options?: DocumentOptions;
  /** The id of the server theme this view uses (§15): 1 to 128 characters from `A-Za-z0-9._@-`. */
  theme?: string;
}

// ── Actions (§7) ────────────────────────────────────────────────────────────

interface ActionCommon {
  once?: boolean;
}

/** How `navigate` shows a view (§7.2). Default `"push"`; `modal` and `sheet` present over the current view. */
export type Presentation = "push" | "modal" | "sheet";

/** Shows a view of this app; `to` is an in-app path starting with a single `/` (§7.2). */
export interface NavigateAction extends ActionCommon {
  do: "navigate";
  to: string | StateRef;
  replace?: BoolOrRef;
  presentation?: Presentation;
}
/** Pops the current view, or dismisses it if it was presented as `modal` or `sheet` (§7.2). */
export interface BackAction extends ActionCommon {
  do: "back";
}
/** Opens a URL externally, if the URL allowlist permits it (§7.2, §7.5). */
export interface OpenUrlAction extends ActionCommon {
  do: "openUrl";
  url: string | StateRef;
}
/** Merges values into state; `null` deletes a key (§7.2). */
export interface SetStateAction extends ActionCommon {
  do: "setState";
  values: Record<string, Value>;
}
/** Sets a state key to the negation of its truthiness (§7.2). */
export interface ToggleStateAction extends ActionCommon {
  do: "toggleState";
  key: string;
}
/** Applies a batch of ops locally, with no network (§7.2). */
export interface ApplyAction extends ActionCommon {
  do: "apply";
  ops: Op[];
}
/** Runs actions in order, each after the previous one finishes; a failure skips the rest (§7.2). */
export interface SequenceAction extends ActionCommon {
  do: "sequence";
  actions: Action[];
}
/** Reloads the view's document (§6.10, §7.2). */
export interface RefreshAction extends ActionCommon {
  do: "refresh";
  /** State keys that keep their value. */
  keep?: string[];
  /** Refresh at a random time within this many ms, to spread the load of a broadcast. */
  within?: number;
}

/** How a `server` dispatch behaves while another in its scope (view, event, and `concurrencyKey`) is in flight (§7.3). */
export type Concurrency = "queue" | "latest" | "drop" | "parallel";

/** Sends a server event and applies the ops it answers with (§7.3). */
export interface ServerAction extends ActionCommon {
  do: "server";
  event: string;
  args?: Record<string, Value>;
  /** Default `"none"`. */
  send?: "all" | "none" | string[];
  pending?: string;
  /** Default `"queue"`. */
  concurrency?: Concurrency;
  /** Default: the event name. */
  concurrencyKey?: string;
  debounce?: number;
  /** Id of the section reference that rendered this action (set by server SDKs). */
  sectionId?: string;
  /** Sealed args sent in place of `args`. Clients echo it unchanged in the event request and never interpret it. */
  sealed?: string;
  /** A preview applied at dispatch and removed when the request settles (§7.3.2). */
  optimistic?: OptimisticOp[];
  onError?: Action;
}

/** A namespaced app action (`toast.show`); params are app-defined Values. */
export interface AppAction extends ActionCommon {
  do: string;
  [param: string]: Value | Action | Op[] | Action[] | undefined;
}

/** The actions every client implements (§7.2). */
export type BuiltinAction =
  | NavigateAction
  | BackAction
  | OpenUrlAction
  | SetStateAction
  | ToggleStateAction
  | ApplyAction
  | SequenceAction
  | RefreshAction
  | ServerAction;

/** Any action: a built-in or a namespaced app action (§7). */
export type Action = BuiltinAction | AppAction;

/** The `do` names of the built-in actions (§7.2). */
export const BUILTIN_ACTIONS = [
  "navigate",
  "back",
  "openUrl",
  "setState",
  "toggleState",
  "apply",
  "sequence",
  "refresh",
  "server",
] as const satisfies readonly BuiltinAction["do"][];

// ── Ops (§6) ───────────────────────────────────────────────────────────────

/** Where `insert` and `move` place nodes in a slot: at either end, or next to a sibling id (§6.4). */
export type Position = "start" | "end" | { before: string } | { after: string };
/** An animation hint on a tree op: `true` for the platform default, or a transition name from the catalog's `transition` token group (§6.1.1). */
export type Animate = boolean | string;

/** Replaces the node with this id, and its subtree, with `node` (§6.2). */
export interface ReplaceOp {
  op: "replace";
  id: string;
  node: Node;
  animate?: Animate;
  ifExists?: boolean;
}
/** Merges props, handlers, and visibility into a node without replacing it (§6.3). */
export interface UpdateOp {
  op: "update";
  id: string;
  props?: Record<string, Value>;
  on?: Record<string, Action | null>;
  visible?: BoolOrRef;
  ifExists?: boolean;
}
/** Inserts nodes into a slot of `parent` (§6.4). */
export interface InsertOp {
  op: "insert";
  parent: string;
  /** Default `"children"`. */
  slot?: string;
  /** Default `"end"`. */
  at?: Position;
  nodes: Node[];
  animate?: Animate;
}
/** Sets the whole tree, or empties the view with `null` (§6.13). */
export interface RootOp {
  op: "root";
  node: Node | null;
  animate?: Animate;
}
/** Removes a node and its subtree (§6.5). */
export interface RemoveOp {
  op: "remove";
  id: string;
  animate?: Animate;
  ifExists?: boolean;
}
/** Moves a node, keeping its instance, to a slot of `parent` (§6.6). */
export interface MoveOp {
  op: "move";
  id: string;
  parent: string;
  slot?: string;
  at?: Position;
  animate?: Animate;
  ifExists?: boolean;
}
/** Merges values into state; `null` deletes a key (§6.7). */
export interface SetStateOp {
  op: "setState";
  values: Record<string, Value>;
}
/** Shallow-merges into `document.meta`; `null` deletes a key (§6.8). */
export interface MetaOp {
  op: "meta";
  values: Record<string, Json>;
}
/** Changes the view's theme id (§6.12). */
export interface ThemeOp {
  op: "theme";
  /** `null` removes the view's theme id. */
  theme: string | null;
}
/** Dispatches an action on the client; never a `server` action (§6.9). */
export interface RunOp {
  op: "run";
  action: Action;
}
/** Subscribes to or unsubscribes from a live channel (§6.11). */
export interface SubscribeOp {
  op: "subscribe" | "unsubscribe";
  channel: string;
}

/** The ops that change the tree. */
export type TreeOp = ReplaceOp | UpdateOp | InsertOp | RemoveOp | MoveOp | RootOp;
/** The ops that change state, meta, or the theme. */
export type StateOp = SetStateOp | MetaOp | ThemeOp;
/** The ops run after a batch's tree and state changes are applied, in order (§6.1). */
export type SideEffectOp = RunOp | SubscribeOp;
/** Any op (§6). */
export type Op = TreeOp | StateOp | SideEffectOp;
/** The ops a `server` action's `optimistic` preview may hold (§7.3.2): the ones that can be taken back. */
export type OptimisticOp = TreeOp | SetStateOp;

/** A batch of ops, applied in order and atomically (§6.1). */
export interface Batch {
  ops: Op[];
}

// ── HTTP / streaming envelopes ─────────────────────────────────────────────

/** The body a client posts to send a server event (http §4). */
export interface EventRequest {
  event: string;
  args?: Record<string, Json>;
  state?: Record<string, Json>;
  sectionId?: string;
  /** Echo of the action's `sealed` in place of `args`. */
  sealed?: string;
}

/** The body of a non-2xx response; the client applies `ops`, if any, then runs `onError` (http §6). */
export interface ErrorResponse {
  error: { code: string; message?: string };
  ops?: Op[];
}

/** A message on a stream connection after the hello: ops for a channel, or an error for it (streaming §2.2). */
export interface ChannelMessage {
  channel: string;
  seq?: number;
  ops?: Op[];
  /** In a baseline: at most this many ms since the channel's last publish; absent when that is 2 minutes or more (streaming §2.2.1). */
  age?: number;
  error?: { code: string };
}

/** The first message on a stream connection (streaming §2.2). */
export interface StreamHello {
  /** ms; default 3000. */
  recoveryWindow?: number;
}

/** The media type of a document and an event answer (HTTP §2). */
export const MEDIA_TYPE = "application/vnd.viewdat+json";

/** The media type of a progressive document (streaming §1). */
export const NDJSON_MEDIA_TYPE = "application/vnd.viewdat+ndjson";

/**
 * A view's document as it travels or is stored outside a load (§10.1): embedded in a server-rendered page, persisted
 * by a client, or bundled with an app. `Theme` is the theme resource's type (`ThemeResource` in the client).
 */
export interface Snapshot<Theme = Record<string, unknown>> {
  /** The view path the document was loaded at. */
  path: string;
  /** The document, or `null` for an empty view (§2.1). */
  document: Document | null;
  /** The `ETag` it was served with; present only while neither ops nor state writes have changed the document since. */
  etag?: string;
  /** `name@version` of the catalog it was rendered for. A client ignores a snapshot for another one. */
  catalog?: string;
  /** The locale it was rendered for. A client ignores a snapshot for another one. */
  locale?: string;
  /** The theme resource `document.theme` names, so the view opens with its theme without a fetch. */
  theme?: Theme;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Whether `value` has a snapshot's shape (§10.1). The document itself is checked when it is installed. */
export function isSnapshot(value: unknown): value is Snapshot {
  if (!isRecord(value) || typeof value.path !== "string" || !value.path.startsWith("/")) return false;
  const d = value.document;
  if (d !== null && !(isRecord(d) && typeof d.viewdat === "string" && typeof d.path === "string")) return false;
  if (value.etag !== undefined && typeof value.etag !== "string") return false;
  if (value.catalog !== undefined && typeof value.catalog !== "string") return false;
  if (value.locale !== undefined && typeof value.locale !== "string") return false;
  return value.theme === undefined || isRecord(value.theme);
}

// ── Helpers ────────────────────────────────────────────────────────────────

/** Whether `v` is a state reference object (`$state`, §4.1). */
export function isStateRef(v: unknown): v is StateRef {
  return typeof v === "object" && v !== null && !Array.isArray(v) && "$state" in v;
}

/** Whether `v` is a literal escape object (`$literal`, §4.2). */
export function isLiteral(v: unknown): v is Literal {
  return typeof v === "object" && v !== null && !Array.isArray(v) && "$literal" in v;
}

/** Whether `v` is an environment reference object (`$env`, §4.4). */
export function isEnvRef(v: unknown): v is EnvRef {
  return typeof v === "object" && v !== null && !Array.isArray(v) && "$env" in v;
}

/** The theme id form (§2): 1 to 128 characters from `A-Za-z0-9._@-`. */
export function isThemeId(v: unknown): v is string {
  return typeof v === "string" && /^[A-Za-z0-9._@-]{1,128}$/.test(v);
}

/** Parses `"MAJOR.MINOR"`; returns null if malformed. */
export function parseVersion(v: string): { major: number; minor: number } | null {
  const m = /^(\d+)\.(\d+)$/.exec(v);
  return m ? { major: Number(m[1]), minor: Number(m[2]) } : null;
}
