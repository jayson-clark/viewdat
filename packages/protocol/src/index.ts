/**
 * Viewdat protocol 1.0 wire types.
 *
 * Mirrors spec/schema/protocol.schema.json. The prose in spec/protocol.md is
 * normative; if these types and the prose disagree, the types are the bug.
 * Zero runtime dependencies.
 */

export const PROTOCOL_VERSION = "1.0";
export const PROTOCOL_MAJOR = 1;

// ── Values ─────────────────────────────────────────────────────────────────

export type JsonPrimitive = string | number | boolean | null;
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

export type BoolOrRef = boolean | StateRef | EnvRef;

// ── Nodes and documents ────────────────────────────────────────────────────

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

export interface DocumentOptions {
  refreshOnFocus?: boolean;
  offline?: boolean;
}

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

export type Presentation = "push" | "modal" | "sheet";

export interface NavigateAction extends ActionCommon {
  do: "navigate";
  to: string | StateRef;
  replace?: BoolOrRef;
  presentation?: Presentation;
}
export interface BackAction extends ActionCommon {
  do: "back";
}
export interface OpenUrlAction extends ActionCommon {
  do: "openUrl";
  url: string | StateRef;
}
export interface SetStateAction extends ActionCommon {
  do: "setState";
  values: Record<string, Value>;
}
export interface ToggleStateAction extends ActionCommon {
  do: "toggleState";
  key: string;
}
export interface ApplyAction extends ActionCommon {
  do: "apply";
  ops: Op[];
}
export interface SequenceAction extends ActionCommon {
  do: "sequence";
  actions: Action[];
}
export interface RefreshAction extends ActionCommon {
  do: "refresh";
  /** State keys that keep their value. */
  keep?: string[];
  /** Refresh at a random time within this many ms, to spread the load of a broadcast. */
  within?: number;
}

export type Concurrency = "queue" | "latest" | "drop" | "parallel";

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

export type Action = BuiltinAction | AppAction;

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

export type Position = "start" | "end" | { before: string } | { after: string };
export type Animate = boolean | string;

export interface ReplaceOp {
  op: "replace";
  id: string;
  node: Node;
  animate?: Animate;
  ifExists?: boolean;
}
export interface UpdateOp {
  op: "update";
  id: string;
  props?: Record<string, Value>;
  on?: Record<string, Action | null>;
  visible?: BoolOrRef;
  ifExists?: boolean;
}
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
export interface RemoveOp {
  op: "remove";
  id: string;
  animate?: Animate;
  ifExists?: boolean;
}
export interface MoveOp {
  op: "move";
  id: string;
  parent: string;
  slot?: string;
  at?: Position;
  animate?: Animate;
  ifExists?: boolean;
}
export interface SetStateOp {
  op: "setState";
  values: Record<string, Value>;
}
export interface MetaOp {
  op: "meta";
  values: Record<string, Json>;
}
export interface ThemeOp {
  op: "theme";
  /** `null` removes the view's theme id. */
  theme: string | null;
}
export interface RunOp {
  op: "run";
  action: Action;
}
export interface SubscribeOp {
  op: "subscribe" | "unsubscribe";
  channel: string;
}

export type TreeOp = ReplaceOp | UpdateOp | InsertOp | RemoveOp | MoveOp | RootOp;
export type StateOp = SetStateOp | MetaOp | ThemeOp;
export type SideEffectOp = RunOp | SubscribeOp;
export type Op = TreeOp | StateOp | SideEffectOp;
/** The ops a `server` action's `optimistic` preview may hold (§7.3.2): the ones that can be taken back. */
export type OptimisticOp = TreeOp | SetStateOp;

export interface Batch {
  ops: Op[];
}

// ── HTTP / streaming envelopes ─────────────────────────────────────────────

export interface EventRequest {
  event: string;
  args?: Record<string, Json>;
  state?: Record<string, Json>;
  sectionId?: string;
  /** Echo of the action's `sealed` in place of `args`. */
  sealed?: string;
}

export interface ErrorResponse {
  error: { code: string; message?: string };
  ops?: Op[];
}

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

export const NDJSON_MEDIA_TYPE = "application/vnd.viewdat+ndjson";

// ── Helpers ────────────────────────────────────────────────────────────────

export function isStateRef(v: unknown): v is StateRef {
  return typeof v === "object" && v !== null && !Array.isArray(v) && "$state" in v;
}

export function isLiteral(v: unknown): v is Literal {
  return typeof v === "object" && v !== null && !Array.isArray(v) && "$literal" in v;
}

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
