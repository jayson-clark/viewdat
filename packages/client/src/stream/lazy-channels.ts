import type { ClientRuntime } from "../client.js";
import type { View } from "../view.js";

/** Where the live-channel connection is (streaming §2). */
export type ChannelState =
  /** `streaming.channels` is off (only reported by hooks; `client.channels` is null then). */
  | "off"
  /** No channels, so no connection. */
  | "idle"
  | "connecting"
  | "open"
  /** Dropped; waiting out the backoff, or reconnecting after a failure. */
  | "reconnecting"
  /** The server rejected the connection (401/403); retried when a new channel is wanted. */
  | "unauthorized"
  /** The server has no stream endpoint (404); subscriptions are ignored. */
  | "unsupported";

/** A snapshot of the live-channel connection: its state and the channels it carries. */
export interface ChannelStatus {
  readonly state: ChannelState;
  /** Channels the connection has. */
  readonly channels: readonly string[];
}

/** The client's live-channel connection (streaming §2). */
export interface Channels {
  /** The current connection status. Stable until it changes (for `useSyncExternalStore`). */
  getSnapshot(): ChannelStatus;
  /** Calls `fn` when the status changes. Returns the unsubscribe function. */
  subscribe(fn: () => void): () => void;
  /** Resolves once the channel code has loaded (it is loaded on demand). */
  readonly ready: Promise<void>;
  /** Reconnects now with every channel (connection context changed). `refreshAll` calls it. */
  reconnect(): void;
  /** Closes the connection and its timers. The next subscription change reopens it. */
  close(): void;
}

const EMPTY_IDS: readonly string[] = Object.freeze([]);
const IDLE_STATUS: ChannelStatus = Object.freeze({ state: "idle", channels: EMPTY_IDS });

/**
 * The channel connection's public face. The implementation (SSE parser,
 * backoff, seq tracking) is a separate chunk loaded with a dynamic `import()`,
 * so apps that don't enable channels don't ship it. Views attached before it
 * loads are handed over when it does.
 */
export class LazyChannels implements Channels {
  private impl: import("./channels.js").ChannelManager | null = null;
  private early = new Set<View>();
  private status: ChannelStatus = IDLE_STATUS;
  private listeners = new Set<() => void>();
  readonly ready: Promise<void>;

  constructor(client: ClientRuntime) {
    this.ready = import("./channels.js").then(
      (m) => {
        this.impl = new m.ChannelManager(client, {
          setStatus: (status) => {
            this.status = status;
            client.obs?.channelStatus(status);
            for (const fn of [...this.listeners]) fn();
          },
        });
        for (const view of this.early) this.impl.attach(view);
        this.early.clear();
      },
      (e: unknown) => client.diagnostic({ code: "channel_stream_unsupported", message: `channel code failed to load: ${(e as Error)?.message ?? e}` }),
    );
  }

  getSnapshot = (): ChannelStatus => this.status;
  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };
  attach(view: View): void {
    if (this.impl) this.impl.attach(view);
    else this.early.add(view);
  }
  detach(view: View): void {
    if (this.impl) this.impl.detach(view);
    else this.early.delete(view);
  }
  reconnect(): void {
    this.impl?.reconnect();
  }
  close(): void {
    this.impl?.close();
  }
}
