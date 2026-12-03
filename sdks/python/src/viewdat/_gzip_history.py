"""Gzip for SSE connections over shared history states (streaming §2.6)."""

from __future__ import annotations

import struct
import weakref
import zlib
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from ._sse import Frame

#: History a shared state keeps: the bytes a client's gzip decoder most recently received,
#: which the next message is compressed against. 4 KB holds a channel message or two.
SSE_HISTORY = 4096
SEGMENT_LEVEL = 6
SEGMENT_WBITS = -13
# memLevel 4: the same bytes as 8 against a 4 KB history, and about 10% faster to set up.
SEGMENT_MEMLEVEL = 4
#: How many recent transitions a state remembers (one per variant a publish fans out to, at least).
TRANSITIONS = 8

_GZIP_HEADER = bytes((0x1F, 0x8B, 8, 0, 0, 0, 0, 0, 0, 0xFF))
#: A final, empty fixed-Huffman deflate block.
_FINAL_BLOCK = b"\x03\x00"


class GzipHistory:
    """What a client's gzip decoder holds on an SSE connection: the recent bytes it was sent.
    Every connection that was sent the same frames in the same order is in the same state, and
    they share it, so the deflate segment that takes them to the next state is compressed once
    for all of them: a publish to 100,000 subscribers compresses once per variant, not 100,000
    times. A segment is sync-flushed raw deflate that refers back only into this state's
    history, so it continues any stream whose decoder holds that history.

    A connection whose history is its own (it also gets a per-user channel, say) is alone in its
    state and gets its own segments: the same compression a per-connection compressor would do,
    never less.

    States are shared only while connections are in them: a state remembers the states after it
    weakly, so chains of past states don't build up."""

    __slots__ = ("window", "segment", "_after", "_kept", "__weakref__")

    #: The state of a decoder that holds nothing (a new stream, or one whose history was forgotten).
    EMPTY: GzipHistory

    def __init__(self, window: bytes, segment: bytes) -> None:
        #: The history: the last bytes sent, at most ``SSE_HISTORY``.
        self.window = window
        #: The compressed bytes that led to this state from the one before.
        self.segment = segment
        # Keyed by the frame's id (bytes can't be weakly referenced, a Frame can): the frame is
        # held weakly and checked on lookup, so a reused id never matches.
        self._after: dict[int, tuple[weakref.ref[Frame], weakref.ref[GzipHistory]]] = {}
        # EMPTY's next states instead, held strongly, most recently used last: they're what new
        # and idle connections share (the hello, pings), and nobody stays in them to keep them
        # alive.
        self._kept: dict[int, tuple[Frame, GzipHistory]] = {}

    def _known(self, frame: Frame) -> GzipHistory | None:
        if self is GzipHistory.EMPTY:
            kept = self._kept.pop(id(frame), None)  # the frame is held, so its id isn't reused
            if kept is None:
                return None
            self._kept[id(frame)] = kept
            return kept[1]
        e = self._after.get(id(frame))
        if e is not None and e[0]() is frame:
            return e[1]()
        return None

    def next(self, frame: Frame) -> GzipHistory:
        """The state after ``frame`` (compressed on first use; the same frame finds it again)."""
        known = self._known(frame)
        if known is not None:
            return known
        window = self.window
        data = frame.data
        if window:
            z = zlib.compressobj(
                SEGMENT_LEVEL, zlib.DEFLATED, SEGMENT_WBITS, SEGMENT_MEMLEVEL,
                zlib.Z_DEFAULT_STRATEGY, window,
            )  # fmt: skip
        else:
            z = zlib.compressobj(SEGMENT_LEVEL, zlib.DEFLATED, SEGMENT_WBITS, SEGMENT_MEMLEVEL)
        # compress + flush concatenate into one exact-size bytes: nothing larger is retained.
        state = GzipHistory(
            (window + data)[-SSE_HISTORY:], z.compress(data) + z.flush(zlib.Z_SYNC_FLUSH)
        )
        if self is GzipHistory.EMPTY:
            kept = self._kept
            if len(kept) >= TRANSITIONS:
                del kept[next(iter(kept))]
            kept[id(frame)] = (frame, state)
            return state
        after = self._after
        if len(after) >= TRANSITIONS:
            for k in [k for k, (f, s) in after.items() if f() is None or s() is None]:
                del after[k]
            if len(after) >= TRANSITIONS:
                del after[next(iter(after))]
        after.pop(id(frame), None)  # a stale entry for a reused id sits in the wrong place
        after[id(frame)] = (weakref.ref(frame), weakref.ref(state))
        return state


GzipHistory.EMPTY = GzipHistory(b"", b"")


class SseGzip:
    """A gzip body for a long-lived SSE connection, compressed through shared ``GzipHistory``
    states instead of a compressor of its own: the connection holds a state, the gzip CRC, and
    the length. The gzip header and trailer are written here; the body between them is the
    segments."""

    __slots__ = ("_state", "_crc", "_size")

    HEADER = _GZIP_HEADER

    def __init__(self) -> None:
        self._state = GzipHistory.EMPTY
        self._crc = 0
        self._size = 0

    def compress(self, frame: Frame) -> bytes:
        data = frame.data
        self._crc = zlib.crc32(data, self._crc)
        self._size = (self._size + len(data)) & 0xFFFFFFFF
        self._state = self._state.next(frame)
        return self._state.segment

    def compress_light(self, frame: Frame) -> bytes:
        """Like ``compress``, but takes on no history when the connection holds none (pings on
        idle connections): the frame goes out as a standalone segment and the connection stays
        in the empty state, which every idle connection shares."""
        if self._state is not GzipHistory.EMPTY:
            return self.compress(frame)
        data = frame.data
        self._crc = zlib.crc32(data, self._crc)
        self._size = (self._size + len(data)) & 0xFFFFFFFF
        return GzipHistory.EMPTY.next(frame).segment

    def release(self) -> None:
        """Forgets the history (an idle connection). The client's decoder keeps its window;
        later segments just don't refer back into it."""
        self._state = GzipHistory.EMPTY

    @property
    def active(self) -> bool:
        return self._state is not GzipHistory.EMPTY

    def end(self) -> bytes:
        self.release()
        return _FINAL_BLOCK + struct.pack("<II", self._crc, self._size)
