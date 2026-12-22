import type { RemoteKey } from "./signature.js";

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
  /** The fetch to use (tests, proxies). Default: the global fetch. */
  fetch?: typeof fetch;
}

/** Whether a forward target takes `channel`: listed by name, or by a prefix ending in `*`. */
export function takesChannel(target: ForwardTarget, channel: string): boolean {
  if (!target.channels) return true;
  return target.channels.some((p) => (p.endsWith("*") ? channel.startsWith(p.slice(0, -1)) : p === channel));
}
