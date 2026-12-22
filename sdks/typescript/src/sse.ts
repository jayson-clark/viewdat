/** What a stream connection reads and writes (streaming §2.2): its `channels` and `Last-Event-ID`, and its messages. */

const enc = new TextEncoder();
export const PING = enc.encode(": ping\n\n");

/** What a client uses when the hello has no `recoveryWindow`, in ms (streaming §2.5). */
export const DEFAULT_RECOVERY_WINDOW = 3000;

/** The start of every stream: `retry:` and the hello, which leaves out a default `recoveryWindow`. */
export function helloFrame(retry: number, recoveryWindow: number): Uint8Array {
  const hello = recoveryWindow !== DEFAULT_RECOVERY_WINDOW ? { recoveryWindow } : {};
  return enc.encode(`retry: ${retry}\ndata: ${JSON.stringify(hello)}\n\n`);
}

/** One SSE message: a single `data:` line of JSON and a blank line. */
export function sseFrame(json: string): Uint8Array {
  return enc.encode(`data: ${json}\n\n`);
}

/**
 * Parses the `channels` query parameter: comma-separated, each name
 * percent-encoded on its own. Empty items are skipped and duplicates dropped.
 * Returns null if a name isn't valid percent-encoding.
 */
export function parseChannels(param: string | null): string[] | null {
  if (!param) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of param.split(",")) {
    if (!raw) continue;
    let name: string;
    try {
      name = decodeURIComponent(raw);
    } catch {
      return null;
    }
    if (!seen.has(name)) {
      seen.add(name);
      out.push(name);
    }
  }
  return out;
}

/**
 * Parses `Last-Event-ID` (streaming §2.3): comma-separated `channel:seq`
 * pairs, each channel percent-encoded, the last `:` separating the seq.
 * Malformed pairs are ignored; for a repeated channel the last pair wins.
 */
export function parseLastEventId(header: string | null): Map<string, number> {
  const out = new Map<string, number>();
  if (!header) return out;
  for (const raw of header.split(",")) {
    const item = raw.trim();
    const at = item.lastIndexOf(":");
    if (at <= 0) continue;
    const seqText = item.slice(at + 1);
    if (!/^\d{1,15}$/.test(seqText)) continue;
    let name: string;
    try {
      name = decodeURIComponent(item.slice(0, at));
    } catch {
      continue;
    }
    out.set(name, Number(seqText));
  }
  return out;
}

/**
 * A baseline's `age` (streaming §2.2.1): rounded down to 0 or 250 ms times a power of two, so connections opened around
 * the same time get the same bytes and share their compression. Absent from 2 minutes on.
 */
export function baselineAge(ms: number | null): number | undefined {
  if (ms === null || ms >= 120_000) return undefined;
  return ms < 250 ? 0 : 250 * 2 ** Math.floor(Math.log2(ms / 250));
}
