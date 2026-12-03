import { constants, inflateRawSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { GzipHistory, SSE_HISTORY } from "../src/writer.js";

const enc = new TextEncoder();
const dec = new TextDecoder();
const frame = (n: number, extra = "") =>
  enc.encode(`data: {"channel":"shop/prices","seq":${n},"ops":[{"op":"update","id":"price","props":{"cents":${1000 + n}}}]}${extra}\n\n`);
/** Decodes concatenated segments as one raw deflate stream, as a client's gzip decoder does. */
const inflate = (segments: Uint8Array[]) => inflateRawSync(Buffer.concat(segments), { finishFlush: constants.Z_SYNC_FLUSH }).toString();

describe("GzipHistory (shared SSE compression, streaming §2.6)", () => {
  it("shares a state: the same bytes from the same state give the same state and segment", () => {
    const a = frame(1);
    const s1 = GzipHistory.EMPTY.next(a);
    expect(GzipHistory.EMPTY.next(a)).toBe(s1);
    const b = frame(2);
    expect(s1.next(b)).toBe(s1.next(b));
    // Equal content in another bytes object is another message as far as sharing goes (identity is the key).
    expect(GzipHistory.EMPTY.next(frame(1))).not.toBe(s1);
  });

  it("segments continue one deflate stream, and later ones compress against the history", () => {
    const frames = Array.from({ length: 20 }, (_, i) => frame(i));
    let state = GzipHistory.EMPTY;
    const segments: Uint8Array[] = [];
    for (const f of frames) {
      state = state.next(f);
      segments.push(state.segment);
    }
    expect(inflate(segments)).toBe(frames.map((f) => dec.decode(f)).join(""));
    const standalone = GzipHistory.EMPTY.next(frames[19]!).segment.byteLength;
    expect(segments[19]!.byteLength).toBeLessThan(standalone / 2);
  });

  it("keeps at most SSE_HISTORY bytes of history, and a forgotten history still decodes", () => {
    const big = frame(1, " ".repeat(SSE_HISTORY * 2) + "x".repeat(100));
    const first = GzipHistory.EMPTY.next(frame(0));
    const s = first.next(big);
    expect(s.window.byteLength).toBe(SSE_HISTORY);
    // Forgetting (the idle path): the next segment comes from EMPTY and refers to nothing before it.
    const after = GzipHistory.EMPTY.next(frame(3));
    expect(inflate([first.segment, s.segment, after.segment])).toContain('"seq":3');
  });

  it("a fan-out to many states (variants) keeps working past the transition cache", () => {
    const base = GzipHistory.EMPTY.next(frame(0));
    const outs = Array.from({ length: 20 }, (_, i) => frame(100 + i));
    const states = outs.map((f) => base.next(f));
    states.forEach((st, i) => expect(inflate([base.segment, st.segment])).toBe(dec.decode(frame(0)) + dec.decode(outs[i]!)));
  });

  it("connections whose histories differ each get a delta against their own history", () => {
    // 50 connections, each with its own first message (a per-user channel), then two broadcasts.
    const firsts = Array.from({ length: 50 }, (_, i) => GzipHistory.EMPTY.next(frame(1000 + i)));
    const b1 = frame(1, "broadcast");
    const b2 = frame(2, "broadcast");
    const after1 = firsts.map((s) => s.next(b1));
    const after2 = after1.map((s) => s.next(b2));
    const standalone = GzipHistory.EMPTY.next(b2).segment.byteLength;
    firsts.forEach((s, i) => {
      expect(after2[i]!.segment.byteLength).toBeLessThan(standalone);
      expect(inflate([s.segment, after1[i]!.segment, after2[i]!.segment]).endsWith(dec.decode(b2))).toBe(true);
    });
  });
});

describe("GzipHistory from EMPTY", () => {
  it("keeps its next states (hello, pings) while nobody is in them, most recently used longest", () => {
    const ping = enc.encode(": ping\n\n");
    const pingState = GzipHistory.EMPTY.next(ping);
    // Seven one-off standalone messages, with the ping used in between: the ping stays cached.
    for (let i = 0; i < 7; i++) {
      GzipHistory.EMPTY.next(frame(5000 + i));
      expect(GzipHistory.EMPTY.next(ping)).toBe(pingState);
    }
  });
});
