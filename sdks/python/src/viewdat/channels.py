"""The channel backend (streaming §2.1.1, §2.3): the only state the stream tier shares.

Everything that crosses it is a string or plain JSON, so a Redis or Postgres implementation can
carry it unchanged:

============  ==============================================================
Method        Redis sketch
============  ==============================================================
publish       ``INCR seq:{ch}``, ``XADD replay:{ch}``, ``PUBLISH ch:{ch}``
seq           ``GET seq:{ch}``
replay        ``XRANGE replay:{ch} (after +``
listen        ``SUBSCRIBE ch:{ch}`` (one per channel per instance)
expansion     ``GET exp:{key}``, else ``SET lock NX PX``, compute, ``SET``
============  ==============================================================
"""

from __future__ import annotations

import asyncio
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Protocol


@dataclass(slots=True, eq=False, weakref_slot=True)
class PublishedBatch:
    """A published source batch as the backend stores and delivers it."""

    channel: str
    #: Assigned by the backend: 1 for the channel's first batch, then +1.
    seq: int
    #: The source ops, as a JSON array (they may contain section references).
    ops: str


class ChannelBackend(Protocol):
    """Where seqs, replay buffers, and the expansion cache live."""

    async def publish(self, channel: str, ops: str) -> int:
        """Assigns the channel's next seq, appends the batch to the channel's replay buffer, and
        delivers it to every instance listening to the channel, in seq order. Returns the seq."""
        ...

    async def seq(self, channel: str) -> int:
        """The channel's current seq: 0 if it was never published to."""
        ...

    async def age(self, channel: str) -> int | None:
        """The ms since the channel's last publish, or ``None`` when that is unknown or past the
        replay buffer's 2 minutes. A subscriber compares it with the age of its document, to know
        whether it missed a batch (streaming §2.2.1)."""
        ...

    async def replay(
        self, channel: str, after: int, limit: int | None = None
    ) -> list[PublishedBatch] | None:
        """The batches after ``after``, oldest first, when the replay buffer still holds every
        one of them (an empty list when ``after`` is current). ``None`` when some were dropped,
        ``after`` is ahead of the channel, or more than ``limit`` (default: the backend's own
        cap) are missing."""
        ...

    async def listen(
        self, channel: str, deliver: Callable[[PublishedBatch], None]
    ) -> Callable[[], None]:
        """Starts delivering the channel's batches to this instance (``deliver`` is called on
        the event loop). The app calls it once per channel while at least one local connection
        is subscribed, and calls the returned function when the last one leaves. Batches
        published after it returns must be delivered."""
        ...

    async def expansion(self, key: str, compute: Callable[[], Awaitable[str]]) -> str:
        """The shared expansion cache, keyed by ``(channel, seq, variant)``: the cached value, or
        ``compute()`` run once tier-wide while concurrent callers wait for it (single-flight).
        Values are opaque strings."""
        ...


#: Stands in for a dropped batch until the log is compacted.
_DROPPED = PublishedBatch("", 0, "[]")


class _Log:
    __slots__ = ("seq", "batches", "times", "head", "listeners")

    def __init__(self, seq: int) -> None:
        self.seq = seq
        #: Retained batches, oldest first, with their publish times.
        self.batches: list[PublishedBatch] = []
        self.times: list[float] = []
        #: Index of the oldest retained batch (dropped entries are compacted lazily).
        self.head = 0
        #: An ordered set of delivery callbacks.
        self.listeners: dict[Callable[[PublishedBatch], None], None] = {}


class MemoryBackend:
    """The in-process channel backend: the default, and enough for one stream instance (or
    several apps in one process sharing it, as tests do). Use a shared backend (Redis,
    Postgres) to run more than one stream process.

    The replay buffer keeps a batch while it is among the last ``replay_batches`` of its channel
    or younger than ``replay_seconds``, whichever keeps more, and never more than ``replay_max``
    (streaming §2.3). A sweep every ``sweep_interval`` seconds (while an event loop runs;
    ``sweep()`` runs one now) frees idle channels: a channel without listeners drops its batches
    older than ``replay_seconds`` regardless of ``replay_batches``, and once it has none left,
    only its seq is remembered, in an LRU of ``seq_max`` channels. A channel that was listened
    to but never published to is forgotten at once.

    A channel this backend has never seen starts at seq 0. Once the LRU has forgotten a
    channel, an unknown channel might be one of those, so it starts at the current Unix time in
    milliseconds instead: seqs only grow, and clients holding an older seq see a gap and
    recover. The expansion cache keeps entries ``cache_ttl`` seconds, at most ``cache_max``."""

    def __init__(
        self,
        *,
        replay_batches: int = 1000,
        replay_seconds: float = 120.0,
        replay_max: int = 100_000,
        cache_ttl: float = 30.0,
        cache_max: int = 10_000,
        seq_max: int = 1_000_000,
        sweep_interval: float = 30.0,
        clock: Callable[[], float] = time.monotonic,
        wall_clock: Callable[[], float] = time.time,
    ) -> None:
        self._logs: dict[str, _Log] = {}
        #: Seqs of channels without listeners or batches, least recently used first.
        self._seqs: dict[str, int] = {}
        #: Whether the seq LRU has forgotten a channel (unknown channels then start at now).
        self._forgot = False
        #: key -> (time, value or the future computing it). Insertion order is age order.
        self._cache: dict[str, tuple[float, str | asyncio.Future[str]]] = {}
        self._keep_batches = replay_batches
        self._keep_seconds = replay_seconds
        self._max_batches = max(replay_batches, replay_max)
        self._ttl = cache_ttl
        self._max_cache = cache_max
        self._max_seqs = seq_max
        self._sweep_interval = sweep_interval
        self._sweeper: asyncio.TimerHandle | None = None
        self._sweep_loop: asyncio.AbstractEventLoop | None = None
        self._clock = clock
        self._wall = wall_clock

    # ── Seqs and retention ────────────────────────────────────────────────

    def _start_seq(self) -> int:
        return int(self._wall() * 1000) if self._forgot else 0

    def _known_seq(self, channel: str) -> int | None:
        lg = self._logs.get(channel)
        if lg is not None:
            return lg.seq
        seqs = self._seqs
        seq = seqs.pop(channel, None)
        if seq is not None:
            seqs[channel] = seq  # now the most recently used
        return seq

    def _log(self, channel: str) -> _Log:
        lg = self._logs.get(channel)
        if lg is None:
            seq = self._seqs.pop(channel, None)
            lg = self._logs[channel] = _Log(self._start_seq() if seq is None else seq)
            self._schedule_sweep()
        return lg

    def _remember(self, channel: str, seq: int) -> None:
        """Keeps only the seq of a channel with no listeners and no batches."""
        seqs = self._seqs
        seqs.pop(channel, None)
        seqs[channel] = seq
        if len(seqs) > self._max_seqs:
            for k in list(seqs)[: len(seqs) - self._max_seqs]:
                del seqs[k]
            self._forgot = True

    def _retire(self, channel: str, lg: _Log) -> None:
        """Drops the log of a channel with no listeners and no batches."""
        if self._logs.get(channel) is lg:
            del self._logs[channel]
            if lg.seq != 0:  # never published to: forgotten outright
                self._remember(channel, lg.seq)

    def sweep(self) -> None:
        """Frees what idle channels hold (see the class docstring) and expired expansion-cache
        entries."""
        now = self._clock()
        for ch, lg in list(self._logs.items()):
            if lg.listeners:
                continue
            self._prune(lg, now, idle=True)
            if lg.head >= len(lg.batches):
                self._retire(ch, lg)
        ttl = self._ttl
        for k, (at, v) in list(self._cache.items()):
            if now - at < ttl:
                break  # insertion order is age order
            if type(v) is str:
                del self._cache[k]

    def _schedule_sweep(self) -> None:
        if not self._sweep_interval > 0:
            return
        try:
            loop = asyncio.get_running_loop()
        except RuntimeError:
            return
        sw = self._sweeper
        if sw is not None:
            if self._sweep_loop is loop and not loop.is_closed():
                return
            sw.cancel()  # armed on a loop that has since changed or closed
        self._sweep_loop = loop
        self._sweeper = loop.call_later(self._sweep_interval, self._sweep_tick)

    def _sweep_tick(self) -> None:
        self._sweeper = None
        self.sweep()
        if self._logs or self._cache:
            self._schedule_sweep()

    # ── ChannelBackend ────────────────────────────────────────────────────

    async def publish(self, channel: str, ops: str) -> int:
        """See ``ChannelBackend.publish``."""
        lg = self._log(channel)
        lg.seq += 1
        batch = PublishedBatch(channel, lg.seq, ops)
        now = self._clock()
        lg.batches.append(batch)
        lg.times.append(now)
        self._prune(lg, now)
        for deliver in list(lg.listeners):
            try:
                deliver(batch)
            except Exception:  # noqa: BLE001 - a listener's failure is its own
                pass
        return batch.seq

    def _prune(self, lg: _Log, now: float, idle: bool = False) -> None:
        """Drops batches that are both outside the last ``replay_batches`` and older than
        ``replay_seconds`` (and anything past ``replay_max``); ``idle`` (the sweep of a channel
        without listeners): every batch older than ``replay_seconds``."""
        keep = 0 if idle else self._keep_batches
        keep_s, mx = self._keep_seconds, self._max_batches
        while (live := len(lg.batches) - lg.head) > keep and (
            live > mx or now - lg.times[lg.head] >= keep_s
        ):
            # Dropped slots are compacted lazily, but the batch itself is released now.
            lg.batches[lg.head] = _DROPPED
            lg.head += 1
        if lg.head >= len(lg.batches):
            lg.batches.clear()
            lg.times.clear()
            lg.head = 0
        elif lg.head > 1024 and lg.head * 2 > len(lg.batches):
            del lg.batches[: lg.head]
            del lg.times[: lg.head]
            lg.head = 0

    async def seq(self, channel: str) -> int:
        """See ``ChannelBackend.seq``."""
        seq = self._known_seq(channel)
        if seq is None:
            seq = self._start_seq()
            if seq != 0:
                # Remembered, so the seq a subscriber was told stays the channel's.
                self._remember(channel, seq)
        return seq

    async def age(self, channel: str) -> int | None:
        """See ``ChannelBackend.age``."""
        lg = self._logs.get(channel)
        if lg is None or not lg.times:
            return None
        return max(0, int((self._clock() - lg.times[-1]) * 1000))

    async def replay(
        self, channel: str, after: int, limit: int | None = None
    ) -> list[PublishedBatch] | None:
        """See ``ChannelBackend.replay``."""
        current = self._known_seq(channel)
        if current is None:
            current = self._start_seq()
        if after > current or after < 0:
            return None
        if after == current:
            return []
        if limit is not None and current - after > limit:
            return None
        lg = self._logs.get(channel)
        if lg is None:
            return None
        self._prune(lg, self._clock())
        if lg.head >= len(lg.batches):
            return None
        oldest = lg.batches[lg.head].seq
        if after < oldest - 1:
            return None
        return lg.batches[lg.head + (after - oldest + 1) :]

    async def listen(
        self, channel: str, deliver: Callable[[PublishedBatch], None]
    ) -> Callable[[], None]:
        """See ``ChannelBackend.listen``."""
        lg = self._log(channel)
        lg.listeners[deliver] = None

        def unlisten() -> None:
            lg.listeners.pop(deliver, None)
            if not lg.listeners and lg.head >= len(lg.batches):
                self._retire(channel, lg)  # nothing to replay: keep the seq at most

        return unlisten

    async def expansion(self, key: str, compute: Callable[[], Awaitable[str]]) -> str:
        """See ``ChannelBackend.expansion``."""
        now = self._clock()
        hit = self._cache.get(key)
        if hit is not None:
            at, value = hit
            if now - at < self._ttl:
                return value if type(value) is str else await asyncio.shield(value)  # type: ignore[arg-type]
            del self._cache[key]
        fut: asyncio.Future[str] = asyncio.ensure_future(compute())
        self._cache[key] = (now, fut)

        def settle(f: asyncio.Future[str]) -> None:
            entry = self._cache.get(key)
            mine = entry is not None and entry[1] is f
            if f.cancelled() or f.exception() is not None:
                if mine:
                    del self._cache[key]
            elif mine:
                # Keep the string, not the finished task.
                self._cache[key] = (at, f.result())

        at = now
        fut.add_done_callback(settle)
        if len(self._cache) > self._max_cache:
            # Dict order is insertion order: drop the oldest entries.
            for k in list(self._cache)[: len(self._cache) - self._max_cache]:
                del self._cache[k]
        return await asyncio.shield(fut)

    def stats(self) -> dict[str, int]:
        """Diagnostics: channels with a log, channels remembered by seq only, batches retained,
        channel listeners, cached expansions."""
        logs = self._logs.values()
        return {
            "channels": len(self._logs),
            "seqs": len(self._seqs),
            "retained": sum(len(lg.batches) - lg.head for lg in logs),
            "listeners": sum(len(lg.listeners) for lg in logs),
            "cached": len(self._cache),
        }


__all__ = [
    "ChannelBackend",
    "MemoryBackend",
    "PublishedBatch",
]
