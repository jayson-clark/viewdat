// The bridge to server to UI wire format. Versioned JSON, internal to Viewdat devtools (not part of the spec).
import type { Document, Json, Op } from "@viewdat/protocol";

export const WIRE_VERSION = 1;

// Structural copies of what `@viewdat/client` reports through `client.observe()` and `client.inspect()`.
// They are compatible with the client's own types, so `connectDevtools(client)` accepts a real client.
export type BatchSource = "event" | "channel" | "local" | "stream" | "optimistic";
export interface ChannelStatus {
  readonly state: string;
  readonly channels: readonly string[];
}
export type ClientEvent =
  | { type: "view"; viewId: number; path: string; phase: "open" | "ready" | "refresh" | "close" }
  | { type: "ops"; viewId: number; path: string; source: BatchSource; ops: readonly Op[]; ok: boolean; error?: { code: string; message: string } }
  | { type: "state"; viewId: number; path: string; keys: readonly string[] }
  | { type: "diagnostic"; path?: string; code: string; message: string; detail?: unknown }
  | { type: "request"; id: number; method: "GET" | "POST"; url: string; status?: number; ms?: number; bytes?: number; error?: string; phase: "start" | "end" }
  | { type: "channel"; channel: string; seq?: number; ops?: readonly Op[]; error?: { code: string } }
  | { type: "channelStatus"; status: ChannelStatus };

export interface ViewSnapshot {
  viewId: number;
  path: string;
  document: Document | null;
  state: Record<string, Json>;
  status: string;
}
export interface Inspection {
  views: ViewSnapshot[];
}

/** What a client needs to be observed: `ViewdatClient` satisfies it. */
export interface Observable {
  observe(listener: (e: ClientEvent) => void): () => void;
  inspect(): Inspection;
}

/** Bridge to server. */
export type BridgeMessage =
  | { v: 1; type: "hello"; app: string; platform: string }
  | { v: 1; type: "snapshot"; t: number; inspect: Inspection }
  | { v: 1; type: "event"; t: number; event: ClientEvent }
  /** An event over the size cap: its scalar fields only (type, path, source, ok, ...) and its serialized size. */
  | { v: 1; type: "truncated"; t: number; bytes: number; event: Record<string, string | number | boolean> };

export interface AppInfo {
  id: number;
  app: string;
  platform: string;
}

/** Server to UI. `msg` is a bridge message other than `hello`, tagged with the app it came from. */
export type UiMessage = { v: 1; type: "apps"; apps: AppInfo[] } | { v: 1; type: "msg"; app: number; msg: Exclude<BridgeMessage, { type: "hello" }> };
