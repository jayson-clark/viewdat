"""The stream tier (streaming §2): SSE connections, their channel subscriptions, and fan-out of
published batches, rendered once per ``(channel, seq, variant)`` and written as the same bytes
to every subscriber of that variant."""

from __future__ import annotations

import asyncio
import contextvars
import itertools
import random
import time
import weakref
from collections import deque
from collections.abc import Awaitable, Callable, Coroutine, Mapping, Sequence
from dataclasses import dataclass, field
from typing import Any
from urllib.parse import quote

from . import _json
from ._errors import Logger, ViewdatError, quoted
from ._sse import PING_FRAME, Frame, StreamWriter, sse_frame, valid_channel
from ._tasks import gather, task_in
from ._types import DIMENSIONS, VARIANT_KEYS, VariantKey, is_ref
from ._walk import below
from .channels import ChannelBackend, PublishedBatch

# ── Options and metrics ─────────────────────────────────────────────────────


@dataclass(slots=True)
class DeliveryInfo:
    """One published batch delivered on this instance (``StreamOptions.on_delivered``)."""

    channel: str
    seq: int
    #: Variants rendered on this instance for this batch (shared-cache hits aren't renders).
    renders: int
    #: Distinct variants among this instance's subscribers.
    variants: int
    #: Connections the batch was written to.
    subscribers: int
    #: From receiving the batch to the last write, in seconds.
    seconds: float


#: Concurrent ``authorize`` calls per connect request; the rest wait (streaming §2.8).
AUTHORIZE_CONCURRENCY = 16
#: Seconds a client has to read the rest of a stream the server ended.
CLOSE_GRACE = 10.0
#: How many batches of a replay render at once for one connection.
REPLAY_CONCURRENCY = 8
#: In development, one publish rendering more variants than this on an instance is warned
#: about (sections §2.1).
RENDER_WARNING = 50


@dataclass(slots=True)
class StreamOptions:
    """Live channels: backend, SSE timing, limits, metrics (streaming §2).
    Times are in seconds."""

    #: Where seqs, replay buffers, and the expansion cache live.
    #: Default: a ``MemoryBackend``.
    backend: ChannelBackend | None = None
    #: The SSE ``retry:`` value: the client's reconnect backoff base (streaming §2.5).
    retry: float = 1.0
    #: ``recoveryWindow`` in the hello (streaming §2.5); omitted when it is 3 s.
    recovery_window: float = 3.0
    #: A ``: ping`` comment is sent on connections idle this long.
    ping_interval: float = 20.0
    #: A connection whose client has this many bytes unread is closed; it reconnects and
    #: replays. Several batches queued behind the connection's initial messages (a slow
    #: ``authorize``, a long replay) count too, as published.
    max_buffered_bytes: int = 1 << 20
    #: Small-window gzip on connections whose client accepts gzip (streaming §2.6). Default:
    #: the app's ``compress``.
    compress: bool | None = None
    #: Called after each published batch is delivered on this instance, for metrics
    #: (``viewdat_channel_renders_per_publish``).
    on_delivered: Callable[[DeliveryInfo], Any] | None = None
    #: Channels one connection may hold. Each channel past it is answered
    #: ``too_many_channels``, in request order.
    max_channels_per_connection: int = 100
    #: Open connections per user identity on this instance; a new one answers
    #: ``429 too_many_connections``. Anonymous connections count only toward
    #: ``max_connections``.
    max_connections_per_user: int = 10
    #: Open connections on this instance; a new one answers ``503 overloaded`` with
    #: ``Retry-After: 5``.
    max_connections: int = 10_000
    #: Published batches rendering at once on this instance; later renders wait their turn, in
    #: order, which doesn't count toward the 10 s a section may take.
    max_concurrent_renders: int = 100
    #: Batches replayed per channel on a reconnect; a client further behind gets a baseline
    #: (and recovers).
    max_replay: int = 1000
    #: Connections are closed after this many seconds, times a random factor in [0.9, 1.0], so
    #: revoked sessions don't stream forever: the client reconnects with ``Last-Event-ID``,
    #: which re-runs ``auth`` and ``authorize``. ``None`` or ``0`` disables it.
    max_connection_age: float | None = 3600.0


@dataclass(slots=True)
class RendersPerPublish:
    count: int = 0
    sum: int = 0
    max: int = 0


@dataclass(slots=True)
class StreamMetrics:
    """Counters of this instance's stream tier. Monotonic except the gauges ``connections``,
    ``channels``, and ``histories``."""

    #: Open stream connections.
    connections: int = 0
    #: Channels with at least one local subscriber.
    channels: int = 0
    #: Stream connections opened.
    connects: int = 0
    #: Subscriptions made with a ``Last-Event-ID`` (reconnects).
    reconnects: int = 0
    #: Channels in a ``Last-Event-ID`` answered from the replay buffer.
    replay_hits: int = 0
    #: Channels in a ``Last-Event-ID`` answered with a baseline.
    replay_misses: int = 0
    #: Published batches delivered to local subscribers.
    deliveries: int = 0
    #: Channel expansions rendered here.
    renders: int = 0
    #: Renders per delivered batch (``viewdat_channel_renders_per_publish``).
    renders_per_publish: RendersPerPublish = field(default_factory=RendersPerPublish)
    #: Connections closed at ``max_buffered_bytes``: their client stopped reading, or too much was
    #: queued behind their initial messages.
    slow_closed: int = 0
    #: Gzip connections currently holding compression history (idle ones forget it; streaming §2.6).
    histories: int = 0
    #: Connections closed because they reached ``max_connection_age``.
    age_closed: int = 0
    #: New connections refused by a limit or by shutdown (429/503).
    refused: int = 0


def baseline_age(ms: int | None) -> int | None:
    """A baseline's ``age`` (streaming §2.2.1): rounded down to 0 or 250 ms times a power of two,
    so connections opened around the same time get the same bytes and share their compression.
    ``None`` (absent) from 2 minutes on."""
    if ms is None or ms >= 120_000:
        return None
    return 0 if ms < 250 else 250 << ((ms // 250).bit_length() - 1)


def _error_message(ch: str, code: str) -> Frame:
    return Frame(sse_frame(_json.dumps({"channel": ch, "error": {"code": code}})))


# ── Connections ─────────────────────────────────────────────────────────────


class _Sub:
    """Per-channel subscription state on a connection."""

    __slots__ = ("baseline", "queue")

    def __init__(self) -> None:
        #: Highest seq sent (or announced) for this channel on this connection.
        self.baseline = 0
        #: Batches that arrived before the channel's initial message was written, with their
        #: sizes; None once live.
        self.queue: deque[tuple[PublishedBatch, int]] | None = deque()


@dataclass(slots=True)
class _Start:
    """Where a channel starts on a new connection: at ``seq``, or with the batches after it."""

    sub: _Sub
    seq: int
    replay: Sequence[PublishedBatch] | None = None
    #: How old ``seq`` is (``baseline_age``), when nothing was asked to be replayed.
    age: int | None = None


#: Numbers the connections of this process.
_ids = itertools.count(1)


class Connection:
    """One open stream. ``context`` is whatever the app needs to expand batches for it."""

    __slots__ = (
        "user",
        "context",
        "parts",
        "writer",
        "subs",
        "queued",
        "queued_bytes",
        "closed",
        "last_write",
        "_keys",
        "tasks",
        "age_timer",
        "vars",
        "__weakref__",
    )

    #: The user's identity, for the per-user connection cap (``""``: anonymous).
    user: str
    #: Whatever the app needs to expand batches for this connection.
    context: Any
    #: The connection's value per variant dimension.
    parts: Mapping[str, str]
    writer: StreamWriter
    closed: bool
    #: ``time.monotonic()`` of the last write.
    last_write: float

    def __init__(
        self, user: str, context: Any, parts: Mapping[str, str], writer: StreamWriter
    ) -> None:
        self.user = user
        self.context = context
        #: ``guest`` tells connections without a user apart (``VariantKey``).
        self.parts = {**parts, "guest": "" if user else str(next(_ids))}
        self.writer = writer
        self.subs: dict[str, _Sub] = {}
        #: The batches in the queues of ``subs``, and their size.
        self.queued = 0
        self.queued_bytes = 0
        self.closed = False
        self.last_write = time.monotonic()
        self._keys: dict[str, str] = {}
        #: The tasks writing initial messages, cancelled by ``close``.
        self.tasks: set[asyncio.Future[None]] = set()
        self.age_timer: asyncio.TimerHandle | None = None
        #: The context variables of the request that opened the connection: what is rendered for it
        #: runs with these, whoever publishes.
        self.vars: contextvars.Context = contextvars.copy_context()

    @property
    def waiting(self) -> int:
        """Bytes that wait for the client. A single queued batch isn't counted: one large message
        alone isn't a slow client."""
        return self.writer.backlog + (self.queued_bytes if self.queued > 1 else 0)

    def variant_key(self, sig: str, dims: Sequence[str]) -> str:
        """The key of this connection's variant for a batch varying on ``dims``. Values are
        percent-encoded, so no header value can make two variants' keys equal."""
        k = self._keys.get(sig)
        if k is None:
            parts = self.parts
            k = self._keys[sig] = "&".join(f"{d}={quote(parts[d], safe='')}" for d in dims)
        return k

    def variant_label(self, dims: Sequence[str]) -> str:
        """This connection's variant for a log line."""
        return "&".join(f"{d}={quoted(self.parts[d])}" for d in dims)


def _ordered(dims: set[VariantKey]) -> tuple[VariantKey, ...]:
    """Dimensions in canonical order."""
    return tuple(v for v in VARIANT_KEYS if v in dims)


class _Plan:
    """A parsed batch and the context dimensions its expansion depends on. Plans are cached
    weakly by their ``PublishedBatch``: a plan must not reference the batch, or the cache entry
    would keep its own key alive forever."""

    __slots__ = (
        "channel",
        "seq",
        "ops",
        "dims",
        "sig",
        "renders",
        "sections",
        "names_key",
        "local",
    )

    def __init__(
        self,
        batch: PublishedBatch,
        ops: list[Any],
        dims: tuple[VariantKey, ...],
        sections: list[str],
    ) -> None:
        self.channel = batch.channel
        self.seq = batch.seq
        self.ops = ops
        self.dims = dims
        self.sig = ",".join(dims)
        self.renders = 0
        #: The section names referenced directly in the batch, sorted, and as a key.
        self.sections = sections
        self.names_key = "\0".join(sections)
        #: Renders for variants with the user, which no backend shares: kept while this batch is
        #: delivered, so a variant widened to the user isn't rendered twice.
        self.local: dict[str, str] = {}


class _ChannelState:
    __slots__ = ("subs", "ready", "unlisten", "closed", "chain", "initial")

    def __init__(self) -> None:
        #: An ordered set of subscribed connections.
        self.subs: dict[Connection, None] = {}
        self.ready: asyncio.Future[None] | None = None
        self.unlisten: Callable[[], None] | None = None
        self.closed = False
        #: Writes of successive batches, in seq order.
        self.chain: asyncio.Future[None] | None = None
        #: The last initial message written (``ops: []`` at the current seq) and its seq: one
        #: object for every connection that subscribes at that seq, so its compressed segment is
        #: shared too (streaming §2.6).
        self.initial: tuple[int, int | None, Frame] | None = None


Member = tuple[Connection, _Sub]
RenderFn = Callable[
    [Connection, list[Any], str], Coroutine[Any, Any, tuple[list[Any], set[VariantKey]]]
]
AuthorizeFn = Callable[[Connection, str], Awaitable[bool]]


class StreamHub:
    """The stream tier of one app instance."""

    def __init__(
        self,
        *,
        backend: ChannelBackend,
        logger: Logger,
        dev: bool,
        sections: Mapping[str, Any],
        render: RenderFn,
        authorize: AuthorizeFn,
        options: StreamOptions,
        context: contextvars.Context,
    ) -> None:
        self.backend = backend
        #: What the hub does for all its connections runs with these context variables, which are
        #: no request's.
        self._vars = context
        self.logger = logger
        self.dev = dev
        self.sections = sections
        self._render_fn = render
        self._authorize = authorize
        self.opts: StreamOptions = options
        self.retry_ms: int = round(options.retry * 1000)
        self._hello_frame: Frame | None = None
        self.recovery_window_ms: int = round(options.recovery_window * 1000)
        self.ping_interval: float = options.ping_interval
        self.max_buffered: int = options.max_buffered_bytes
        self._conns: set[Connection] = set()
        self._channels: dict[str, _ChannelState] = {}
        self._plans: weakref.WeakKeyDictionary[PublishedBatch, _Plan] = weakref.WeakKeyDictionary()
        self._inflight: dict[str, asyncio.Future[tuple[Frame | None, tuple[VariantKey, ...]]]] = {}
        #: Dimensions learned per set of directly referenced section names (see ``_learn``).
        self._learned: dict[str, set[VariantKey]] = {}
        self._warned_widening: set[str] = set()
        #: A backend that shares learned widenings between instances (Redis A.6).
        self._shared_widen: Any = (
            backend if hasattr(backend, "widenings") and hasattr(backend, "learn") else None
        )
        #: Held by each render. Only by the render: with the wait on the cache inside, renders
        #: would wait for each other.
        self._render_slots = asyncio.Semaphore(max(1, options.max_concurrent_renders))
        self._pinger: asyncio.TimerHandle | None = None
        self._tasks: set[asyncio.Future[Any]] = set()
        #: Open connections per user identity (anonymous ones aren't counted).
        self._per_user: dict[str, int] = {}
        self.m: StreamMetrics = StreamMetrics()

    def metrics(self) -> StreamMetrics:
        m = self.m
        r = m.renders_per_publish
        return StreamMetrics(
            connections=len(self._conns),
            channels=len(self._channels),
            connects=m.connects,
            reconnects=m.reconnects,
            replay_hits=m.replay_hits,
            replay_misses=m.replay_misses,
            deliveries=m.deliveries,
            renders=m.renders,
            renders_per_publish=RendersPerPublish(r.count, r.sum, r.max),
            slow_closed=m.slow_closed,
            histories=sum(1 for c in self._conns if c.writer.compressing),
            age_closed=m.age_closed,
            refused=m.refused,
        )

    def __len__(self) -> int:
        return len(self._conns)

    def _spawn(self, coro: Coroutine[Any, Any, Any]) -> asyncio.Future[Any]:
        """A task of the hub's own, kept alive until it finishes (the loop only holds weak
        references)."""
        t = task_in(coro, self._vars)
        self._tasks.add(t)
        t.add_done_callback(self._tasks.discard)
        return t

    # ── Connecting ────────────────────────────────────────────────────────

    def open(
        self,
        *,
        user: str,
        context: Any,
        parts: Mapping[str, str],
        channels: list[str],
        last_event_id: Mapping[str, int],
        gzip: bool,
    ) -> tuple[Connection, StreamWriter]:
        """Opens an SSE connection: writes ``retry:`` and the hello, then each requested
        channel's initial message in request order (streaming §2.2, §2.3). Call it on the event
        loop. Returns the connection and the writer holding the response body. Raises
        ``429 too_many_connections`` past ``max_connections_per_user``."""
        self._check_user(user)
        writer = StreamWriter(gzip)
        conn = Connection(user, context, parts, writer)
        self._register(conn)
        try:
            hello = self._hello_frame
            if (
                hello is None
            ):  # one frame for every connection, so its compressed form is shared too
                hello = self._hello_frame = Frame(
                    b"retry: %d\ndata: " % self.retry_ms + _json.dumps(self.hello()) + b"\n\n"
                )
            writer.write(hello)
            if last_event_id:
                self.m.reconnects += 1
            task = asyncio.ensure_future(self._initial(conn, channels, last_event_id))
            conn.tasks.add(task)
            task.add_done_callback(lambda t: self._initial_done(conn, t))
        except BaseException:
            self.close(conn, abort=True)
            raise
        return conn, writer

    def hello(self) -> dict[str, Any]:
        """The hello's members (streaming §2.2): ``recoveryWindow`` when it isn't the default."""
        return (
            {} if self.recovery_window_ms == 3000 else {"recoveryWindow": self.recovery_window_ms}
        )

    def _check_user(self, user: str) -> None:
        if user:
            n = self._per_user.get(user, 0)
            if n >= self.opts.max_connections_per_user:
                self.m.refused += 1
                raise ViewdatError(
                    "too_many_connections",
                    f"this user has {n} open stream connections (the limit)",
                    status=429,
                )

    def _register(self, conn: Connection) -> None:
        self._conns.add(conn)
        if conn.user:
            self._per_user[conn.user] = self._per_user.get(conn.user, 0) + 1
        age = self.opts.max_connection_age
        if age:
            conn.age_timer = asyncio.get_running_loop().call_later(
                age * (0.9 + 0.1 * random.random()), self._aged, conn
            )
        self.m.connects += 1
        self._start_pinger()

    def _aged(self, conn: Connection) -> None:
        conn.age_timer = None
        if not conn.closed:
            self.m.age_closed += 1
        self.close(conn)

    def _initial_done(self, conn: Connection, t: asyncio.Future[None]) -> None:
        conn.tasks.discard(t)
        if t.cancelled():
            return
        e = t.exception()
        if e is not None:
            self.logger.error("stream: the initial messages failed; closing", exc_info=e)
            self.close(conn)

    async def _initial(
        self, conn: Connection, channels: list[str], last: Mapping[str, int]
    ) -> None:
        cap = max(0, self.opts.max_channels_per_connection)
        channels, over = channels[:cap], channels[cap:]
        gate = self._gate(len(channels))
        starts = await gather(*(self._start(conn, ch, last.get(ch), gate) for ch in channels))
        replayed = 0
        for ch, start in zip(channels, starts, strict=True):
            if conn.closed:
                return
            if start is None:
                self._write(conn, _error_message(ch, "forbidden"))
            elif start.replay is None:
                self._write(conn, self._seq_message(ch, start.seq, start.age))
                start.sub.baseline = start.seq
            else:
                through = start.replay[-1].seq if start.replay else start.seq
                msgs, replayed = await self._replay_messages(conn, start.replay, replayed)
                if conn.closed:
                    return
                if msgs is None:
                    gap = _json.dumps({"channel": ch, "seq": through, "ops": []})
                    msgs = [Frame(sse_frame(gap))]
                for msg in msgs:
                    self._write(conn, msg)
                start.sub.baseline = through
        for ch in over:
            self._write(conn, _error_message(ch, "too_many_channels"))
        # Live batches that arrived meanwhile, after every initial message.
        for ch, start in zip(channels, starts, strict=True):
            if start is not None:
                await self._drain(conn, ch, start.sub)

    async def _start(
        self, conn: Connection, ch: str, after: int | None, gate: asyncio.Semaphore | None
    ) -> _Start | None:
        """Subscribes a new connection that has the batches up to ``after``. ``None`` when it may
        not, or has closed."""
        if not await self._allowed(conn, ch, gate) or conn.closed:
            return None
        sub = self._attach(conn, ch)
        await self._ready(ch)
        seq = await self.backend.seq(ch)
        if after is None:
            # The age is read after the seq: a batch published in between makes the channel look
            # fresher, never older.
            return _Start(sub, seq, age=baseline_age(await self.backend.age(ch)))
        max_replay = self.opts.max_replay
        if 0 <= seq - after <= max_replay:
            replay = await self.backend.replay(ch, after, max_replay)
            if replay is not None:
                self.m.replay_hits += 1
                return _Start(sub, after, replay)
        self.m.replay_misses += 1
        return _Start(sub, seq)

    def _seq_message(self, ch: str, seq: int, age: int | None) -> Frame:
        """The first message of a channel without a replay, shared by the connections that get the
        same one."""
        state = self._channels.get(ch)
        initial = state.initial if state is not None else None
        if initial is None or initial[:2] != (seq, age):
            body: dict[str, Any] = {"channel": ch, "seq": seq, "ops": []}
            if age is not None:
                body["age"] = age
            initial = (seq, age, Frame(sse_frame(_json.dumps(body))))
            if state is not None:
                state.initial = initial
        return initial[2]

    async def _replay_messages(
        self, conn: Connection, batches: Sequence[PublishedBatch], sent: int
    ) -> tuple[list[Frame] | None, int]:
        """The messages of a replay, rendered a few at a time, so that one reconnect doesn't start
        a render for every batch it missed, and none once it has closed. ``None`` when the replay
        would pass the buffer limit, and be cut off again after every reconnect: the client gets a
        gap instead. ``sent`` counts bytes across the connection's channels."""
        limit = self.max_buffered // 2 if len(batches) > 1 else float("inf")
        out: list[Frame] = []
        for i in range(0, len(batches), REPLAY_CONCURRENCY):
            if conn.closed or sent > limit:
                break
            part = batches[i : i + REPLAY_CONCURRENCY]
            for m in await gather(*(self._message_for(conn, b) for b in part)):
                sent += len(m.data)
                out.append(m)
        return (None if sent > limit else out), sent

    def _gate(self, n: int) -> asyncio.Semaphore | None:
        """The authorize limiter for ``n`` channels; one needs none."""
        return asyncio.Semaphore(AUTHORIZE_CONCURRENCY) if n > 1 else None

    async def _ready(self, ch: str) -> None:
        st = self._channels.get(ch)
        if st is not None and st.ready is not None and not st.ready.done():
            await asyncio.shield(st.ready)

    async def _allowed(self, conn: Connection, ch: str, gate: asyncio.Semaphore | None) -> bool:
        if conn.closed or not valid_channel(ch):
            return False
        try:
            if gate is None:
                return bool(await self._authorize(conn, ch))
            async with gate:
                if conn.closed:
                    return False
                return bool(await self._authorize(conn, ch))
        except Exception as e:  # treated as forbidden
            self.logger.error(
                f"channel {quoted(ch)}: authorization failed; treated as forbidden", exc_info=e
            )
            return False

    def _attach(self, conn: Connection, ch: str) -> _Sub:
        sub = _Sub()
        conn.subs[ch] = sub
        st = self._channels.get(ch)
        if st is None:
            st = self._channels[ch] = _ChannelState()
            st.ready = self._spawn(self._listen(st, ch))
        st.subs[conn] = None
        return sub

    async def _listen(self, st: _ChannelState, ch: str) -> None:
        """Starts the backend listener, retrying with backoff while the channel has
        subscribers: a backend that is briefly unreachable must not leave the channel mute."""
        delay = 0.05
        while not st.closed:
            try:
                un = await self.backend.listen(ch, lambda b: self._deliver(st, b))
            except Exception as e:
                self.logger.error(
                    f"channel {quoted(ch)}: the backend failed to listen; retrying", exc_info=e
                )
                await asyncio.sleep(delay)
                delay = min(delay * 2, 5.0)
                continue
            if st.closed:
                un()
            else:
                st.unlisten = un
            return

    def _detach(self, conn: Connection, ch: str) -> None:
        conn.subs.pop(ch, None)
        st = self._channels.get(ch)
        if st is None:
            return
        st.subs.pop(conn, None)
        if not st.subs:
            st.closed = True
            del self._channels[ch]
            if st.unlisten is not None:
                st.unlisten()

    async def _drain(self, conn: Connection, ch: str, sub: _Sub) -> None:
        """Writes the batches queued while the channel's initial message was pending, then goes
        live."""
        q = sub.queue
        while q:
            b, size = q.popleft()
            conn.queued -= 1
            conn.queued_bytes -= size
            if b.seq <= sub.baseline:
                continue
            msg = await self._message_for(conn, b)
            if conn.closed or conn.subs.get(ch) is not sub:
                return
            if b.seq > sub.baseline:
                self._write(conn, msg)
                sub.baseline = b.seq
        sub.queue = None

    # ── Fan-out ───────────────────────────────────────────────────────────

    def _deliver(self, st: _ChannelState, batch: PublishedBatch) -> None:
        if st.closed:
            return
        started = time.perf_counter()
        plan: _Plan | None = None
        size: int | None = None
        slow: list[Connection] = []
        groups: dict[str, list[Member]] = {}
        channel = batch.channel
        for conn in st.subs:
            sub = conn.subs.get(channel)
            if sub is None:
                continue
            if sub.queue is not None:
                if size is None:
                    size = len(batch.ops.encode())
                sub.queue.append((batch, size))
                conn.queued += 1
                conn.queued_bytes += size
                if conn.waiting > self.max_buffered:
                    slow.append(conn)
                continue
            if plan is None:
                plan = self._plan(batch)
            key = conn.variant_key(plan.sig, plan.dims)
            g = groups.get(key)
            if g is None:
                groups[key] = [(conn, sub)]
            else:
                g.append((conn, sub))
        for conn in slow:  # not in the loop: closing one takes it out of ``st.subs``
            self._slow(conn)
        if plan is None:
            return
        # Render every variant now (splitting groups whose output turns out to vary more);
        # write in seq order per channel.
        assigned = self._spawn(self._assign_all(plan, list(groups.values())))
        st.chain = self._spawn(self._write_batch(st.chain, assigned, plan, started))

    async def _assign_all(
        self, plan: _Plan, groups: list[list[Member]]
    ) -> list[tuple[Frame, list[Member]]]:
        if len(groups) == 1:
            return await self._assign(plan, groups[0], plan.dims)
        parts = await gather(*(self._assign(plan, g, plan.dims) for g in groups))
        return [p for ps in parts for p in ps]

    async def _write_batch(
        self,
        prev: asyncio.Future[None] | None,
        assigned: asyncio.Future[list[tuple[Frame, list[Member]]]],
        plan: _Plan,
        started: float,
    ) -> None:
        if prev is not None and not prev.done():
            try:
                await asyncio.shield(prev)
            except Exception:  # logged by its own task
                pass
        try:
            parts = await asyncio.shield(assigned)
        except Exception as e:
            self.logger.error(
                f"channel {quoted(plan.channel)} seq {plan.seq}: delivery failed",
                exc_info=e,
            )
            return
        seq = plan.seq
        channel = plan.channel
        written = 0
        now = time.monotonic()
        max_buffered = self.max_buffered
        for msg, members in parts:
            for conn, sub in members:
                if conn.closed or seq <= sub.baseline or conn.subs.get(channel) is not sub:
                    continue
                sub.baseline = seq
                # _write, inlined: this loop runs once per subscriber.
                if conn.waiting > max_buffered:
                    self._slow(conn)
                    continue
                conn.writer.write(msg)
                conn.last_write = now
                written += 1
        self._delivered(plan, len(parts), written, time.perf_counter() - started)

    async def _assign(
        self, plan: _Plan, members: list[Member], dims: tuple[VariantKey, ...]
    ) -> list[tuple[Frame, list[Member]]]:
        """The message for each subset of ``members`` that may share one. The group was keyed by
        ``dims``; if its render expanded sections varying on more, the result isn't shared: the
        group is split by the wider key and each part gets its own render (the rendering
        connection's part reuses the result)."""
        data, wide = await self._resolve(plan, members[0][0], dims)
        if len(wide) == len(dims):
            return [(data, members)]
        sig = ",".join(wide)
        split: dict[str, list[Member]] = {}
        for m in members:
            split.setdefault(m[0].variant_key(sig, wide), []).append(m)
        parts = await gather(*(self._assign(plan, g, wide) for g in split.values()))
        return [p for ps in parts for p in ps]

    def _delivered(self, plan: _Plan, variants: int, written: int, seconds: float) -> None:
        plan.local.clear()
        m = self.m
        m.deliveries += 1
        r = m.renders_per_publish
        r.count += 1
        r.sum += plan.renders
        if plan.renders > r.max:
            r.max = plan.renders
        channel, seq = plan.channel, plan.seq
        if self.dev and plan.renders > RENDER_WARNING:
            self.logger.warning(
                f"channel {quoted(channel)} seq {seq} rendered {plan.renders} variants (more than "
                f"{RENDER_WARNING}): declare `varies` on its sections precisely (sections §2.1)"
            )
        cb = self.opts.on_delivered
        if cb is not None:
            try:
                cb(DeliveryInfo(channel, seq, plan.renders, variants, written, seconds))
            except Exception as e:
                self.logger.error("on_delivered raised", exc_info=e)

    def _plan(self, batch: PublishedBatch) -> _Plan:
        p = self._plans.get(batch)
        if p is not None:
            return p
        ops: list[Any] = []
        try:
            parsed = _json.loads(batch.ops)
            if not isinstance(parsed, list):
                raise ValueError("not an array")
            ops = parsed
        except ValueError as e:
            # The seq is still sent, so clients' ordering stays intact (streaming §2.2.2).
            self.logger.error(
                f"channel {quoted(batch.channel)} seq {batch.seq}: the batch isn't a JSON array of "
                "ops; sending it empty",
                exc_info=e,
            )
        dims: set[VariantKey] = {"catalog"}
        names: set[str] = set()
        sections = self.sections

        def visit(s: Any) -> None:
            if not isinstance(s, dict):
                return
            if is_ref(s):
                name = s["section"]
                names.add(name)
                d = sections.get(name)
                # An unregistered section counts as varying on everything, like any failing one.
                v = d.varies if d is not None and d.varies is not None else DIMENSIONS
                dims.update(v)
                return
            for x in below(s):
                visit(x)

        for o in ops:
            if not isinstance(o, dict):
                continue
            kind = o.get("op")
            if kind == "replace" or kind == "root":
                visit(o.get("node"))
            elif kind == "insert":
                for n in o.get("nodes") or ():
                    visit(n)
        section_list = sorted(names)
        p = _Plan(batch, ops, (), section_list)
        # What earlier publishes of these sections were found to vary on, beyond declarations.
        dims.update(self._learned.get(p.names_key, ()))
        if self._shared_widen is not None and section_list:
            dims.update(self._shared_widen.widenings(section_list))
        p.dims = _ordered(dims)
        p.sig = ",".join(p.dims)
        self._plans[batch] = p
        return p

    async def _message_for(self, conn: Connection, batch: PublishedBatch) -> Frame:
        """The message of a batch for one connection's variant (replay and queued batches)."""
        plan = self._plan(batch)
        try:
            return (await self._resolve(plan, conn, plan.dims))[0]
        finally:
            plan.local.clear()

    async def _resolve(
        self, plan: _Plan, conn: Connection, dims: tuple[VariantKey, ...]
    ) -> tuple[Frame, tuple[VariantKey, ...]]:
        """The message for ``conn``'s variant, keyed by ``dims`` (widened as needed until the
        render varies on nothing more). Each ``(channel, seq, variant)`` renders once: shared
        through the backend's cache, concurrent requests collapsed."""
        while True:
            data, widen = await asyncio.shield(self._lookup(plan, conn, dims))
            if data is not None:
                return data, dims
            dims = widen

    def _lookup(
        self, plan: _Plan, conn: Connection, dims: tuple[VariantKey, ...]
    ) -> asyncio.Future[tuple[Frame | None, tuple[VariantKey, ...]]]:
        key = self._cache_key(plan, conn, dims)
        f = self._inflight.get(key)
        if f is None:
            f = self._inflight[key] = asyncio.ensure_future(self._fetch(plan, conn, dims, key))
            f.add_done_callback(lambda _: self._inflight.pop(key, None))
        return f

    async def _fetch(
        self, plan: _Plan, conn: Connection, dims: tuple[VariantKey, ...], key: str
    ) -> tuple[Frame | None, tuple[VariantKey, ...]]:
        channel, seq = plan.channel, plan.seq
        try:
            if "user" in dims:
                # A per-user message isn't shared: it would only copy personal content into
                # the backend. Concurrent identical renders are collapsed by ``_inflight``.
                v = plan.local.get(key) or await self._render(plan, conn, dims)
            else:
                v = await self.backend.expansion(key, lambda: self._render(plan, conn, dims))
        except Exception as e:
            self.logger.error(
                f"channel {quoted(channel)} seq {seq}: the expansion cache failed", exc_info=e
            )
            v = "M" + _json.dumps({"channel": channel, "seq": seq, "ops": []}).decode()
        if v.startswith("W"):
            return None, _ordered(set(v[1:].split(",")))  # type: ignore[arg-type]
        return Frame(sse_frame(v[1:].encode())), dims

    def _cache_key(self, plan: _Plan, conn: Connection, dims: tuple[VariantKey, ...]) -> str:
        """The shared cache key (streaming A.5): the compact canonical JSON of ``[channel, seq,
        variant]``, the variant being the connection's value for each dimension."""
        parts = conn.parts
        variant = {d: parts[d] for d in dims}
        return _json.dumps([plan.channel, plan.seq, variant], sort_keys=True).decode()

    async def _render(self, plan: _Plan, conn: Connection, dims: tuple[VariantKey, ...]) -> str:
        """Renders one variant. Cached values are ``M<message JSON>``, or ``W<dims>`` when the
        render expanded sections varying on more than ``dims``: then the message is stored
        under the wider key instead, and readers of this key follow it."""
        channel, seq = plan.channel, plan.seq
        plan.renders += 1
        self.m.renders += 1
        label = f"channel {quoted(channel)} seq {seq} variant {{{conn.variant_label(dims)}}}"
        ops: list[Any] = []
        varies: set[VariantKey] = set()
        try:
            async with self._render_slots:
                ops, varies = await task_in(self._render_fn(conn, plan.ops, label), conn.vars)
        except Exception as e:
            self.logger.error(f"{label}: expansion failed; sending an empty batch", exc_info=e)
        msg = "M" + _json.dumps({"channel": channel, "seq": seq, "ops": ops}).decode()
        wide = _ordered(set(dims) | varies)
        if len(wide) == len(dims):
            return msg
        self._learn(plan, wide, varies)
        if "guest" in varies and "user" not in dims:
            # A key without the user is shared, and ``guest`` isn't: it points at the user's
            # key, whose render finds the guest's.
            return "W" + ",".join(sorted(v for v in wide if v != "guest"))
        if "user" in wide:
            # Not shared (it is per user): the lookup of the wider variant right after this one
            # on this instance reuses it.
            plan.local[self._cache_key(plan, conn, wide)] = msg
        else:

            async def stored() -> str:
                return msg

            await self.backend.expansion(self._cache_key(plan, conn, wide), stored)
        return "W" + ",".join(sorted(wide))  # alphabetical, as in streaming A.5

    def _learn(self, plan: _Plan, wide: tuple[VariantKey, ...], varies: set[VariantKey]) -> None:
        """Remembers that these sections vary on ``wide``, so later publishes are keyed right
        up front."""
        self._learned.setdefault(plan.names_key, set()).update(wide)
        if self._shared_widen is not None:
            self._shared_widen.learn(plan.sections, [v for v in wide if v != "guest"])
        if not self.dev:
            return
        for name in plan.sections:
            if name in self._warned_widening:
                continue
            d = self.sections.get(name)
            declared = d.varies if d is not None and d.varies is not None else DIMENSIONS
            extra = [v for v in DIMENSIONS if v in varies and v not in declared]
            if not extra:
                continue
            self._warned_widening.add(name)
            self.logger.warning(
                f'section "{name}" declares varies {list(declared)}, but its output on channel '
                f"{quoted(plan.channel)} also varies on {extra} (nested sections): each variant "
                "is now rendered separately; declare the full `varies` (sections §2)"
            )

    # ── Writing and lifecycle ─────────────────────────────────────────────

    def _write(self, conn: Connection, msg: Frame) -> None:
        if conn.closed:
            return
        # Checked before writing: one large message alone isn't a slow client.
        if conn.waiting > self.max_buffered:
            self._slow(conn)
            return
        conn.writer.write(msg)
        conn.last_write = time.monotonic()

    def _slow(self, conn: Connection) -> None:
        self.m.slow_closed += 1
        why = (
            f"{conn.queued} batches are queued behind its initial messages"
            if conn.queued > 1
            else "the client stopped reading"
        )
        self.logger.warning(f"stream: {why} ({conn.waiting} bytes); closing")
        self.close(conn, abort=True)

    def close(self, conn: Connection, *, abort: bool = False) -> None:
        """Closes a connection and releases its subscriptions."""
        if conn.closed:
            return
        conn.closed = True
        for t in conn.tasks:
            t.cancel()
        conn.tasks.clear()
        if conn.age_timer is not None:
            conn.age_timer.cancel()
            conn.age_timer = None
        if conn.user:
            n = self._per_user.get(conn.user, 0) - 1
            if n > 0:
                self._per_user[conn.user] = n
            else:
                self._per_user.pop(conn.user, None)
        for ch in list(conn.subs):
            self._detach(conn, ch)
        if abort:
            conn.writer.abort()
        else:
            conn.writer.close()
            # The rest is dropped after a while. What the socket already holds stays the ASGI
            # server's (or a proxy's) to give up on: an app can't close it.
            asyncio.get_running_loop().call_later(CLOSE_GRACE, conn.writer.abort)
        self._conns.discard(conn)
        if not self._conns:
            self._stop_pinger()

    def close_all(self) -> None:
        """Closes every connection (graceful shutdown; clients reconnect elsewhere and replay)."""
        for c in list(self._conns):
            self.close(c)

    def _start_pinger(self) -> None:
        if self._pinger is not None or not self.ping_interval > 0:
            return
        self._pinger = asyncio.get_running_loop().call_later(
            self.ping_interval, self._ping, context=self._vars
        )

    def _stop_pinger(self) -> None:
        if self._pinger is not None:
            self._pinger.cancel()
            self._pinger = None

    def _ping(self) -> None:
        # One timer for all connections. A connection idle for most of an interval is pinged,
        # and its compression history (if any) is forgotten first, so idle connections share the
        # empty state.
        self._pinger = None
        due = time.monotonic() - self.ping_interval * 0.75
        for c in list(self._conns):
            if c.last_write > due or c.closed:
                continue
            if c.waiting > self.max_buffered:
                self._slow(c)
                continue
            writer = c.writer
            writer.release()
            writer.write_light(PING_FRAME)
            c.last_write = time.monotonic()
        if self._conns:
            self._start_pinger()
