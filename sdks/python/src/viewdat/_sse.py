"""SSE connections on the wire (streaming §2.2): framing, the connect request's parameters, and
the response writer."""

from __future__ import annotations

import asyncio
import re
from collections.abc import AsyncIterator, Callable
from typing import Any
from urllib.parse import unquote_to_bytes

from ._gzip_history import SseGzip

PING = b": ping\n\n"


def sse_frame(json: bytes) -> bytes:
    """One SSE message: a single ``data:`` line of JSON and a blank line."""
    return b"data: " + json + b"\n\n"


class Frame:
    """Bytes written to SSE connections, one object for every connection that gets them: gzip
    connections share the compressed form by this object's identity (``GzipHistory``)."""

    __slots__ = ("data", "__weakref__")

    def __init__(self, data: bytes) -> None:
        self.data = data


PING_FRAME = Frame(PING)


_BAD_PCT = re.compile(r"%(?![0-9A-Fa-f]{2})")
_SEQ = re.compile(r"[0-9]{1,15}")


def decode_component(s: str) -> str:
    """Strict percent-decoding, like JavaScript's ``decodeURIComponent``: ``+`` stays a plus
    sign, and malformed escapes or invalid UTF-8 raise ``ValueError``."""
    if "%" not in s:
        return s
    if _BAD_PCT.search(s):
        raise ValueError(f"malformed percent-encoding: {s!r}")
    return unquote_to_bytes(s).decode("utf-8")


def parse_channels(param: str | None) -> list[str] | None:
    """Parses the ``channels`` query parameter: comma-separated, each name percent-encoded on
    its own. Empty items are skipped and duplicates dropped. ``None`` if a name isn't valid
    percent-encoding."""
    if not param:
        return []
    out: dict[str, None] = {}
    for raw in param.split(","):
        if not raw:
            continue
        try:
            out[decode_component(raw)] = None
        except ValueError:
            return None
    return list(out)


def parse_last_event_id(header: str | None) -> dict[str, int]:
    """Parses ``Last-Event-ID`` (streaming §2.3): comma-separated ``channel:seq`` pairs, each
    channel percent-encoded, the last ``:`` separating the seq. Malformed pairs are ignored;
    for a repeated channel the last pair wins."""
    out: dict[str, int] = {}
    if not header:
        return out
    for raw in header.split(","):
        item = raw.strip()
        at = item.rfind(":")
        if at <= 0:
            continue
        seq_text = item[at + 1 :]
        if not _SEQ.fullmatch(seq_text):
            continue
        try:
            name = decode_component(item[:at])
        except ValueError:
            continue
        out[name] = int(seq_text)
    return out


def raw_query_param(query: str, name: str) -> str | None:
    """A query parameter's raw (still percent-encoded) value; the first one wins. A decoding
    parser would turn ``%2C`` in a channel name into a separator."""
    for pair in query.split("&"):
        key, eq, value = pair.partition("=")
        if key == name:
            return value if eq else ""
    return None


def valid_channel(c: Any) -> bool:
    """Channel names are identifiers: non-empty, at most 256 characters (protocol §1), counted as
    the other SDKs do: one outside the basic plane, such as an emoji, is two."""
    if not isinstance(c, str) or not 0 < len(c) <= 256:
        return False
    return len(c) <= 128 or len(c.encode("utf-16-le", "surrogatepass")) <= 512


class StreamWriter:
    """A connection's outgoing bytes: written synchronously, read by the response pump
    (``chunks()``). ``backlog`` is how many bytes are queued that the pump hasn't handed to the
    server yet: it grows while the server's ``send`` is blocked by a client that isn't reading."""

    __slots__ = ("_buf", "backlog", "_gz", "done", "_waiter", "_on_abort", "_aborted")

    #: Bytes written that the pump hasn't taken yet.
    backlog: int
    #: Whether the body has ended (closed or aborted).
    done: bool

    def __init__(self, gzip: bool) -> None:
        self._buf: list[bytes] = []
        self.backlog = 0
        self._gz: SseGzip | None = SseGzip() if gzip else None
        self.done = False
        self._waiter: asyncio.Future[None] | None = None
        self._on_abort: Callable[[], None] | None = None
        self._aborted = False
        if self._gz is not None:
            self._push(SseGzip.HEADER)

    @property
    def compressed(self) -> bool:
        return self._gz is not None

    @property
    def compressing(self) -> bool:
        """Whether this connection holds compression history."""
        return self._gz is not None and self._gz.active

    def write(self, frame: Frame) -> None:
        if self.done:
            return
        gz = self._gz
        self._push(frame.data if gz is None else gz.compress(frame))

    def write_light(self, frame: Frame) -> None:
        """Like ``write``, but takes on no compression history if the connection holds none."""
        if self.done:
            return
        gz = self._gz
        self._push(frame.data if gz is None else gz.compress_light(frame))

    def release(self) -> None:
        """Forgets an idle connection's compression history; the next write starts afresh."""
        if self._gz is not None:
            self._gz.release()

    def _push(self, b: bytes) -> None:
        self._buf.append(b)
        self.backlog += len(b)
        w = self._waiter
        if w is not None:
            self._waiter = None
            if not w.done():
                w.set_result(None)

    def close(self) -> None:
        """Ends the body after everything written so far."""
        if self.done:
            return
        self.done = True
        if self._gz is not None:
            self._push(self._gz.end())
        else:
            self._wake()

    def abort(self) -> None:
        """Ends the body now, dropping what the client hasn't read (a slow client), and tells
        the server adapter to drop the connection (``set_abort_handler``): a pump blocked on a
        client that doesn't read would otherwise hold the socket forever."""
        self.done = True
        self._aborted = True
        self._buf.clear()
        self.backlog = 0
        if self._gz is not None:
            self._gz.release()
            self._gz = None
        self._wake()
        h = self._on_abort
        if h is not None:
            self._on_abort = None
            h()

    def set_abort_handler(self, handler: Callable[[], None]) -> None:
        """Called by the server adapter: ``handler`` runs once if the body is aborted (at once
        if it already was)."""
        if self._aborted:
            handler()
        else:
            self._on_abort = handler

    def _wake(self) -> None:
        w = self._waiter
        if w is not None:
            self._waiter = None
            if not w.done():
                w.set_result(None)

    async def chunks(self) -> AsyncIterator[bytes]:
        """The body: everything written, in pieces, until closed."""
        while True:
            buf = self._buf
            if buf:
                chunk = buf[0] if len(buf) == 1 else b"".join(buf)
                self._buf = []
                self.backlog = 0
                yield chunk
                continue
            if self.done:
                return
            w = self._waiter = asyncio.get_running_loop().create_future()
            await w
