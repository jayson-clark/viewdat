/** Forwarding a platform's channel batches to the hosts that show its views (sections §8.4). */
import type { Op } from "@viewdat/protocol";
import type { Logger } from "../errors.js";
import { checkKey } from "../keys.js";
import type { SourceOp } from "../types.js";
import { signBatch, type RemoteKey } from "./signature.js";
import { quoted, timerMs } from "../util.js";

/** Options for `createApp({ forwardPublishes })` on the platform: where its channel batches go (sections §8.4). */
export interface ForwardTarget {
  /** The host's publish endpoint, e.g. "https://shop.example.com/ui/_viewdat/remote/acme/publish". */
  url: string;
  /** The key to sign with; the host lists it in the remote's `publishKeys`. */
  key: RemoteKey;
  /** Which channels to forward: a name, or a prefix ending in `*`. Default: every channel. */
  channels?: readonly string[];
  /** The platform path actions in a forwarded batch post to. Default: "/". */
  path?: (channel: string) => string;
  /** How long a post may take, in ms; waiting for the channel's earlier batches counts. Default 10,000. */
  timeout?: number;
  /** The fetch to use (tests, proxies). Default: the global fetch. */
  fetch?: typeof fetch;
}

const DEFAULT_TIMEOUT_MS = 10_000;

/** Whether a target takes `channel`: listed by name, or by a prefix ending in `*`. */
function takesChannel(target: ForwardTarget, channel: string): boolean {
  if (!target.channels) return true;
  return target.channels.some((p) => (p.endsWith("*") ? channel.startsWith(p.slice(0, -1)) : p === channel));
}

/** Posts published batches, signed, to an app's forward targets. */
export class Forwarder {
  /** The last post to each host and channel, while it runs: the next one waits for it. */
  private readonly last = new Map<string, Promise<void>>();

  constructor(
    private readonly targets: readonly ForwardTarget[],
    /** Expands and encodes a source batch for the hosts. */
    private readonly encode: (ops: SourceOp[]) => Promise<Op[]>,
    private readonly logger: Logger,
  ) {
    for (const t of targets) checkKey("publish key", t.key);
  }

  /**
   * Posts a batch to each target that takes its channel, encoded once. A host gets a channel's batches one at a time, in
   * the order they were published. It never rejects: the publish itself has already happened, so a failure (here or at a
   * host) is logged.
   */
  async forward(channel: string, ops: SourceOp[]): Promise<void> {
    const targets = this.targets.filter((t) => takesChannel(t, channel));
    if (!targets.length) return;
    const published = Date.now();
    const encoded = this.encode(ops).catch((e) => this.logger.error(`forwarding a batch of ${quoted(channel)} failed`, e));
    await Promise.all(
      targets.map((t) => {
        const key = `${t.url} ${channel}`;
        const post = (this.last.get(key) ?? Promise.resolve()).then(async () => {
          const list = await encoded;
          if (list) await this.post(channel, list, t, published + (t.timeout ?? DEFAULT_TIMEOUT_MS));
        });
        this.last.set(key, post);
        return post.finally(() => this.last.get(key) === post && this.last.delete(key));
      }),
    );
  }

  /** Posts an encoded batch to one host by `deadline`. */
  private async post(channel: string, ops: Op[], t: ForwardTarget, deadline: number): Promise<void> {
    try {
      const left = deadline - Date.now();
      if (left <= 0) throw new Error("it waited too long behind the channel's earlier batches");
      const body = JSON.stringify({ channel, ops, path: t.path?.(channel) ?? "/" });
      const res = await (t.fetch ?? fetch)(t.url, {
        method: "POST",
        headers: { "Content-Type": "application/json", "Viewdat-Signature": await signBatch(body, t.key) },
        body,
        redirect: "manual",
        signal: AbortSignal.timeout(timerMs(left)),
      });
      await res.body?.cancel();
      if (!res.ok) this.logger.error(`forwarding a batch of ${quoted(channel)} to ${t.url}: ${res.status}`);
    } catch (e) {
      this.logger.error(`forwarding a batch of ${quoted(channel)} to ${t.url} failed`, e);
    }
  }
}
