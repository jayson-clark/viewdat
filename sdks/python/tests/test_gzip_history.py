"""Shared SSE gzip compression states (streaming §2.6)."""

from __future__ import annotations

import zlib

from viewdat._gzip_history import SSE_HISTORY, GzipHistory, SseGzip
from viewdat._sse import Frame

EMPTY = GzipHistory.EMPTY


def frame(n: int, extra: str = "") -> Frame:
    return Frame(
        (
            f'data: {{"channel":"shop/prices","seq":{n},"ops":[{{"op":"update","id":"price",'
            f'"props":{{"cents":{1000 + n}}}}}]}}{extra}\n\n'
        ).encode()
    )


def inflate(segments: list[bytes]) -> bytes:
    """Decodes concatenated segments as one raw deflate stream, as a client's decoder does."""
    return zlib.decompressobj(-15).decompress(b"".join(segments))


def test_shares_a_state_for_the_same_frame_from_the_same_state() -> None:
    a = frame(1)
    s1 = EMPTY.next(a)
    assert EMPTY.next(a) is s1
    b = frame(2)
    assert s1.next(b) is s1.next(b)
    # Equal content in another frame is another message as far as sharing goes (identity is the key).
    assert EMPTY.next(frame(1)) is not s1


def test_segments_continue_one_deflate_stream_and_later_ones_use_the_history() -> None:
    frames = [frame(i) for i in range(20)]
    state = EMPTY
    segments = []
    for f in frames:
        state = state.next(f)
        segments.append(state.segment)
    assert inflate(segments) == b"".join(f.data for f in frames)
    assert len(segments[19]) < len(EMPTY.next(frames[19]).segment) / 2
    assert all(type(s) is bytes for s in segments)


def test_keeps_at_most_sse_history_bytes_and_a_forgotten_history_still_decodes() -> None:
    first = EMPTY.next(frame(0))
    s = first.next(frame(1, " " * (SSE_HISTORY * 2) + "x" * 100))
    assert len(s.window) == SSE_HISTORY
    after = EMPTY.next(frame(3))
    assert b'"seq":3' in inflate([first.segment, s.segment, after.segment])


def test_a_fan_out_to_many_states_works_past_the_transition_cache() -> None:
    base = EMPTY.next(frame(0))
    outs = [frame(100 + i) for i in range(20)]
    states = [base.next(f) for f in outs]
    for st, f in zip(states, outs, strict=True):
        assert inflate([base.segment, st.segment]) == frame(0).data + f.data


def test_a_dead_frame_does_not_match_a_reused_id() -> None:
    a = frame(1)
    s = EMPTY.next(a)
    key = id(a)
    del a
    # Whatever lands on the same id later, it must not find the dead frame's state.
    for _ in range(100):
        f = frame(2)
        assert EMPTY.next(f) is not s or id(f) != key
    assert s.window


def test_connections_whose_histories_differ_each_get_a_delta_against_their_own() -> None:
    # 50 connections, each with its own first message (a per-user channel), then two broadcasts.
    firsts = [EMPTY.next(frame(1000 + i)) for i in range(50)]
    b1 = frame(1, "broadcast")
    b2 = frame(2, "broadcast")
    after1 = [s.next(b1) for s in firsts]
    after2 = [s.next(b2) for s in after1]
    standalone = len(EMPTY.next(b2).segment)
    for i in range(50):
        assert len(after2[i].segment) < standalone
        text = inflate([firsts[i].segment, after1[i].segment, after2[i].segment])
        assert text.endswith(b2.data)


def test_connections_in_one_state_share_its_segments() -> None:
    f = frame(7)
    a, b = SseGzip(), SseGzip()
    assert a.compress(f) is b.compress(f)


def test_empty_keeps_its_next_states_most_recently_used_longest() -> None:
    ping = Frame(b": ping\n\n")
    ping_state = EMPTY.next(ping)
    for i in range(7):
        EMPTY.next(frame(5000 + i))
        assert EMPTY.next(ping) is ping_state
