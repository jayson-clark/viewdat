"""The Redis channel backend (streaming Appendix A): one Redis shared by every instance of a
tier, interoperable with the other SDKs'. Install ``viewdat[redis]``::

    from viewdat.redis import RedisBackend

    backend = RedisBackend("redis://localhost:6379")
    app = App(catalog, stream=StreamOptions(backend=backend))
    api = FastAPI(lifespan=app.lifespan)   # starts the backend, and closes it on shutdown

Needs Redis 7 or later (or Valkey) as one primary, ``maxmemory-policy noeviction``, and not
Redis Cluster."""

from __future__ import annotations

import asyncio
import contextvars
import hashlib
import logging
import time
from collections.abc import Awaitable, Callable, Coroutine, Iterable, Sequence
from typing import Any

from redis.asyncio import Redis
from redis.exceptions import RedisError

from ._jcs import jcs
from ._tasks import task_in
from .channels import PublishedBatch

# The scripts of streaming A.3 and A.4, verbatim.
_AGE = """\
local t = redis.call('TIME')
local e = redis.call('XREVRANGE', KEYS[1], '+', '-', 'COUNT', 1)
if #e == 0 then return -1 end
return math.max(0, t[1] * 1000 + math.floor(t[2] / 1000) - tonumber(string.match(e[1][1], '^%d+')))
"""

_PUBLISH = """\
local t = redis.call('TIME')
local now = t[1] * 1000 + math.floor(t[2] / 1000)
if redis.call('EXISTS', KEYS[1]) == 0 then
  redis.call('SET', KEYS[1], string.format('%d', now))
end
local seq = string.format('%d', redis.call('INCR', KEYS[1]))
redis.call('XADD', KEYS[2], '*', 'seq', seq, 'ops', ARGV[1])
local listeners = redis.call('PUBLISH', ARGV[2], seq .. '\\n' .. ARGV[1])
local cutoff = string.format('%d', now - tonumber(ARGV[3]))
if listeners > 0 then
  local len = redis.call('XLEN', KEYS[2])
  local keep = tonumber(ARGV[4])
  if len > keep then
    redis.call('XTRIM', KEYS[2], 'MINID', '~', cutoff, 'LIMIT', len - keep)
  end
  redis.call('PEXPIRE', KEYS[2], 86400000)
else
  redis.call('XTRIM', KEYS[2], 'MINID', '~', cutoff)
  redis.call('PEXPIRE', KEYS[2], ARGV[3])
end
redis.call('PEXPIRE', KEYS[1], 604800000)
return tonumber(seq)
"""

_READ = """\
local t = redis.call('TIME')
local now = t[1] * 1000 + math.floor(t[2] / 1000)
if redis.call('EXISTS', KEYS[1]) == 0 then
  redis.call('SET', KEYS[1], string.format('%d', now))
end
redis.call('PEXPIRE', KEYS[1], 604800000)
local cur = tonumber(redis.call('GET', KEYS[1]))
local out = { cur }
local n = cur - tonumber(ARGV[1])
if tonumber(ARGV[1]) < 0 or n <= 0 or n > tonumber(ARGV[2]) then return out end
local es = redis.call('XREVRANGE', KEYS[2], '+', '-', 'COUNT', n)
if #es ~= n then return out end
for i = 1, n do
  local f, s, o = es[i][2]
  for j = 1, #f, 2 do
    if f[j] == 'seq' then s = f[j + 1] elseif f[j] == 'ops' then o = f[j + 1] end
  end
  if tonumber(s) ~= cur - (i - 1) or o == nil then return { cur } end
  out[2 * (n - i + 1)] = s
  out[2 * (n - i + 1) + 1] = o
end
return out
"""

#: A.5: how long a cached expansion lives, how long its lock does, how often a waiter polls,
#: and how long it waits before rendering on its own.
#: The most batches a re-read after a resubscribe, or a replay without a limit, returns.
_MAX_REREAD = 1000
#: Consecutive failed re-reads (0.1 s apart) before the held messages are dropped.
_REREAD_TRIES = 100
_CACHE_MS = 30_000
_LOCK_MS = 5_000
_POLL = 0.025
_WAIT = 5.0
#: How long learned widenings are kept in memory before they are read again (A.6).
_WIDEN_TTL = 5.0

#: How long Redis may take to confirm a subscription.
_CONFIRM = 5.0

_log = logging.getLogger("viewdat")


def _text(v: Any) -> str:
    return v.decode() if isinstance(v, (bytes, bytearray)) else str(v)


def _hash(s: str) -> str:
    return hashlib.sha256(s.encode()).hexdigest()


class _Channel:
    """A channel this instance listens to."""

    __slots__ = ("delivers", "last", "covered", "reading", "held")

    def __init__(self) -> None:
        self.delivers: dict[Callable[[PublishedBatch], None], None] = {}
        #: The highest seq delivered, at first the first one read (the ``last`` of a re-read after
        #: a reconnect).
        self.last = -1
        #: The seq the last re-read went up to: a message up to it that arrives later was delivered.
        self.covered = -1
        #: While a re-read is pending, the messages that arrive are held (A.4).
        self.reading = False
        self.held: list[PublishedBatch] = []


class RedisBackend:
    """A ``ChannelBackend`` on Redis (streaming Appendix A). Pass ``url`` (the backend makes and
    closes its own client) or ``client`` (a ``redis.asyncio.Redis`` you own and close).
    ``prefix`` is the key prefix of the whole deployment (default ``viewdat``).
    ``replay_batches`` and ``replay_seconds`` are the replay window of A.3. How far behind a
    reconnect may replay is the hub's ``StreamOptions.max_replay``.

    The backend starts on first use. ``await backend.start()`` (``app.lifespan()`` does it)
    checks the connection earlier, and ``await backend.aclose()`` (``app.lifespan()`` does it
    too) closes it. A failed ``start()`` can be retried. ``widenings`` and ``learn`` share
    what sections' ``varies`` turned out to be across instances (A.6); the expansion cache is
    shared too (A.5)."""

    def __init__(
        self,
        url: str | None = None,
        *,
        client: Any = None,
        prefix: str = "viewdat",
        replay_batches: int = 1000,
        replay_seconds: float = 120.0,
    ) -> None:
        if (url is None) == (client is None):
            raise ValueError("RedisBackend takes a url or a client, not both and not neither")
        if client is None:
            assert url is not None
            client = Redis.from_url(url, health_check_interval=30)
            self._owns = True
        else:
            self._owns = False
        self._client: Redis = client
        self._p = prefix
        self._keep = replay_batches
        self._window_ms = int(replay_seconds * 1000)
        self._publish_script: Any = client.register_script(_PUBLISH)
        self._read_script: Any = client.register_script(_READ)
        self._age_script: Any = client.register_script(_AGE)
        self._ps: Any = None
        self._reader: asyncio.Task[None] | None = None
        self._starting: asyncio.Future[None] | None = None
        self._ready = False
        self._closed = False
        self._chans: dict[str, _Channel] = {}
        #: Subscriptions whose confirmation is awaited; any other confirmation is a resubscribe.
        self._confirm: dict[str, asyncio.Future[None]] = {}
        self._flights: dict[str, asyncio.Future[str]] = {}
        self._widen: dict[str, tuple[float, frozenset[str]]] = {}
        self._tasks: set[asyncio.Future[Any]] = set()
        #: The context variables where the backend was made. Its tasks run with these, not with
        #: those of the request that happened to start one.
        self._vars = contextvars.copy_context()

    # ── Lifecycle ─────────────────────────────────────────────────────────

    async def start(self) -> None:
        """Checks that Redis is reachable. Idempotent, and a failed attempt is forgotten: the
        next call tries again."""
        if self._closed:
            raise RuntimeError("the RedisBackend is closed")
        if self._ready:
            return
        if self._starting is None:
            self._starting = asyncio.ensure_future(self._ping())
        starting = self._starting
        try:
            await asyncio.shield(starting)
        except BaseException:
            if starting.done():
                self._starting = None
            raise
        self._ready = True

    async def _ping(self) -> None:
        await self._client.ping()

    async def aclose(self) -> None:
        """Stops reading and closes the client if the backend made it."""
        if self._closed:
            return
        self._closed = True
        if self._reader is not None:
            self._reader.cancel()
            await asyncio.gather(self._reader, return_exceptions=True)
        # Flights and the rest: cancelled and awaited while the client is still open, so a
        # render's lock key is released.
        tasks = list(self._tasks)
        for t in tasks:
            t.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        for f in self._confirm.values():
            if not f.done():
                f.cancel()
        if self._ps is not None:
            try:
                await self._ps.aclose()
            except Exception:  # closing a broken connection
                pass
        if self._owns:
            await self._client.aclose()

    def _spawn(self, coro: Coroutine[Any, Any, Any]) -> asyncio.Future[Any]:
        t = task_in(coro, self._vars)
        self._tasks.add(t)
        t.add_done_callback(self._tasks.discard)
        return t

    # ── Keys ──────────────────────────────────────────────────────────────

    def _seq_key(self, channel: str) -> str:
        return f"{self._p}:seq:{channel}"

    def _log_key(self, channel: str) -> str:
        return f"{self._p}:log:{channel}"

    def _ch(self, channel: str) -> str:
        return f"{self._p}:ch:{channel}"

    # ── ChannelBackend ────────────────────────────────────────────────────

    async def publish(self, channel: str, ops: str) -> int:
        """See ``ChannelBackend.publish``."""
        seq = await self._publish_script(
            keys=[self._seq_key(channel), self._log_key(channel)],
            args=[ops, self._ch(channel), self._window_ms, self._keep],
        )
        return int(seq)

    async def _read(self, channel: str, last: int, limit: int = _MAX_REREAD) -> list[Any]:
        out: list[Any] = await self._read_script(
            keys=[self._seq_key(channel), self._log_key(channel)],
            args=[last, limit],
        )
        return out

    def _seen(self, channel: str, seq: int) -> None:
        """Until something is delivered, a re-read starts at the first baseline handed out. Later
        ones don't count: the channel's other listeners may be behind them, during an outage."""
        st = self._chans.get(channel)
        if st is not None and st.last < 0:
            st.last = seq

    async def seq(self, channel: str) -> int:
        """See ``ChannelBackend.seq``."""
        cur = int((await self._read(channel, -1))[0])
        self._seen(channel, cur)
        return cur

    async def age(self, channel: str) -> int | None:
        """See ``ChannelBackend.age``."""
        age = int(await self._age_script(keys=[self._log_key(channel)]))
        return None if age < 0 else age

    async def replay(
        self, channel: str, after: int, limit: int | None = None
    ) -> list[PublishedBatch] | None:
        """See ``ChannelBackend.replay``."""
        out = await self._read(channel, after, _MAX_REREAD if limit is None else limit)
        cur = int(out[0])
        self._seen(channel, cur)
        if len(out) > 1:
            return [
                PublishedBatch(channel, int(_text(out[i])), _text(out[i + 1]))
                for i in range(1, len(out), 2)
            ]
        return [] if after == cur else None

    async def listen(
        self, channel: str, deliver: Callable[[PublishedBatch], None]
    ) -> Callable[[], None]:
        """See ``ChannelBackend.listen``."""
        await self.start()
        st = self._chans.get(channel)
        if st is None:
            st = self._chans[channel] = _Channel()
            st.delivers[deliver] = None
            try:
                await self._subscribe(channel)
            except BaseException:
                # Cancelled or failed: a channel that isn't subscribed mustn't look as if it were,
                # to those that wait for it here (they fail too) or to the next ``listen``.
                if self._chans.get(channel) is st:
                    del self._chans[channel]
                    if not self._closed:
                        self._spawn(self._unsubscribe(channel))  # it may be confirmed later
                raise
        else:
            st.delivers[deliver] = None
            pending = self._confirm.get(self._ch(channel))
            if pending is not None:
                await asyncio.wait((pending,))
                pending.result()
        mine = st

        def unlisten() -> None:
            mine.delivers.pop(deliver, None)
            if not mine.delivers and self._chans.get(channel) is mine:
                del self._chans[channel]
                if not self._closed:
                    self._spawn(self._unsubscribe(channel))

        return unlisten

    async def _subscribe(self, channel: str) -> None:
        name = self._ch(channel)
        fut = self._confirm[name] = asyncio.get_running_loop().create_future()
        try:
            try:
                async with asyncio.timeout(_CONFIRM):
                    if self._ps is None:
                        self._ps = self._client.pubsub()
                    await self._ps.subscribe(name)
                    if self._reader is None or self._reader.done():
                        self._reader = task_in(self._read_loop(), self._vars)
                    await asyncio.wait((fut,))  # others wait for it too: it isn't cancelled
                    fut.result()
            except TimeoutError as e:
                raise TimeoutError(f"no answer from Redis after {_CONFIRM:g} s") from e
        except BaseException as e:
            if self._confirm.get(name) is fut:
                del self._confirm[name]
            if not fut.done():
                fut.set_exception(ConnectionError(f"subscribing to {name!r} failed: {e!r}"))
                fut.exception()  # retrieved: there may be nobody else waiting for it
            raise

    async def _unsubscribe(self, channel: str) -> None:
        if channel not in self._chans and self._ps is not None:
            try:
                await self._ps.unsubscribe(self._ch(channel))
            except Exception:  # the connection is being replaced
                pass

    async def expansion(self, key: str, compute: Callable[[], Awaitable[str]]) -> str:
        """See ``ChannelBackend.expansion``."""
        h = _hash(key)
        f = self._flights.get(h)
        if f is None:
            f = self._flights[h] = self._spawn(self._expand(h, compute))
            f.add_done_callback(lambda _: self._flights.pop(h, None))
        return await asyncio.shield(f)

    async def _expand(self, h: str, compute: Callable[[], Awaitable[str]]) -> str:
        """A.5: the cached value, else the winner of the lock renders and stores it while
        the others poll for it."""
        exp, lock = f"{self._p}:exp:{h}", f"{self._p}:lock:{h}"
        try:
            got = await self._cached_or_lock(exp, lock)
        except (RedisError, OSError):
            got = False  # no shared cache: render here
        if got is False:
            return await compute()
        if isinstance(got, str):
            return got
        try:
            # The winner may have stored its value and released the lock between GET and SET NX.
            try:
                done = await self._client.get(exp)
            except (RedisError, OSError):
                done = None
            if done is not None:
                return _text(done)
            value = await compute()
            try:
                if not await self._client.set(exp, value, nx=True, px=_CACHE_MS):
                    v = await self._client.get(exp)  # another writer was first: send what is there
                    if v is not None:
                        value = _text(v)
            except (RedisError, OSError):
                pass
        finally:
            await self._unlock(lock)
        return value

    async def _cached_or_lock(self, exp: str, lock: str) -> str | bool:
        """The cached value; ``True`` once this instance holds the lock (it renders); ``False``
        after waiting too long for the instance that does (render without storing)."""
        client = self._client
        loop = asyncio.get_running_loop()
        deadline: float | None = None
        while True:
            v = await client.get(exp)
            if v is not None:
                return _text(v)
            if await client.set(lock, "1", nx=True, px=_LOCK_MS):
                return True
            if deadline is None:
                deadline = loop.time() + _WAIT
            while loop.time() < deadline:
                await asyncio.sleep(_POLL)
                v = await client.get(exp)
                if v is not None:
                    return _text(v)
                if not await client.exists(lock):
                    break  # the winner failed: start again
            else:
                return False

    async def _unlock(self, lock: str) -> None:
        try:
            await self._client.delete(lock)
        except (RedisError, OSError):
            pass  # it expires on its own

    # ── Learned widenings (A.6) ───────────────────────────────────────────

    def _widen_key(self, sections: Iterable[str]) -> str:
        return f"{self._p}:widen:{_hash(jcs(sorted(set(sections))))}"

    def widenings(self, sections: Sequence[str]) -> frozenset[str]:
        """The dimensions other instances learned these sections vary on, from memory (read
        again in the background every few seconds)."""
        key = self._widen_key(sections)
        hit = self._widen.get(key)
        now = time.monotonic()
        if hit is None or now - hit[0] > _WIDEN_TTL:
            self._widen[key] = (now, hit[1] if hit else frozenset())
            self._spawn(self._load_widen(key))
        return self._widen[key][1]

    async def _load_widen(self, key: str) -> None:
        try:
            members = await self._client.smembers(key)  # type: ignore[misc]
        except (RedisError, OSError):
            return
        self._widen[key] = (time.monotonic(), frozenset(_text(m) for m in members))

    def learn(self, sections: Sequence[str], dims: Iterable[str]) -> None:
        """Records that these sections vary on ``dims``, for every instance."""
        key = self._widen_key(sections)
        dims = list(dims)
        old = self._widen.get(key)
        self._widen[key] = (time.monotonic(), (old[1] if old else frozenset()) | set(dims))
        self._spawn(self._store_widen(key, dims))

    async def _store_widen(self, key: str, dims: list[str]) -> None:
        try:
            async with self._client.pipeline(transaction=False) as p:
                p.sadd(key, *dims)
                p.pexpire(key, 86_400_000)
                await p.execute()
        except (RedisError, OSError):
            pass

    # ── Reading the subscriber connection ─────────────────────────────────

    async def _read_loop(self) -> None:
        backoff = 0.05
        while not self._closed:
            ps = self._ps
            if ps is None:
                self._reader = None  # nothing subscribed: the next subscribe starts a reader
                return
            try:
                msg = await ps.get_message(ignore_subscribe_messages=False, timeout=30.0)
                if msg is None:
                    continue
                backoff = 0.05
                self._on_message(msg)
            except asyncio.CancelledError:
                raise
            except Exception as e:  # the connection broke: replace it
                if self._closed:
                    return
                _log.warning("redis backend: the subscriber connection failed (%r)", e)
                await asyncio.sleep(backoff)
                backoff = min(backoff * 2, 2.0)
                await self._resubscribe()

    async def _resubscribe(self) -> None:
        """A new subscriber connection with every subscription. Each confirmation that arrives
        without a request pending is a resubscribe: its channel is read again (A.4)."""
        try:
            await self._ps.aclose()
        except Exception:
            pass
        if not self._chans:
            self._ps = None
            return
        self._ps = self._client.pubsub()
        try:
            await self._ps.subscribe(*(self._ch(c) for c in self._chans))
        except Exception as e:  # tried again by the read loop
            _log.warning("redis backend: resubscribing failed (%r)", e)

    def _on_message(self, msg: dict[str, Any]) -> None:
        kind = msg["type"]
        name = _text(msg["channel"])
        if kind == "message":
            channel = name[len(self._p) + 4 :]
            st = self._chans.get(channel)
            if st is None:
                return
            seq, _, ops = _text(msg["data"]).partition("\n")
            batch = PublishedBatch(channel, int(seq), ops)
            if st.reading:
                st.held.append(batch)
            elif batch.seq > st.covered:
                self._emit(st, batch)
        elif kind == "subscribe":
            pending = self._confirm.pop(name, None)
            if pending is not None:
                if not pending.done():
                    pending.set_result(None)
            elif name.startswith(f"{self._p}:ch:"):
                channel = name[len(self._p) + 4 :]
                st = self._chans.get(channel)
                if st is not None and not st.reading:
                    st.reading = True
                    self._spawn(self._reread(channel, st))

    def _emit(self, st: _Channel, batch: PublishedBatch) -> None:
        st.last = batch.seq
        for deliver in list(st.delivers):
            try:
                deliver(batch)
            except Exception:  # a listener's failure is its own
                _log.exception("redis backend: a channel listener raised")

    async def _reread(self, channel: str, st: _Channel) -> None:
        """After a resubscribe: what was published meanwhile (the replay), then the messages
        held meanwhile that the read didn't cover, then live again. What can't be replayed is a
        gap, which clients recover from."""
        cur = -1
        tries = 0
        try:
            while True:
                try:
                    out = await self._read(channel, st.last)
                    break
                except (RedisError, OSError):
                    tries += 1
                    if tries >= _REREAD_TRIES:
                        # Give up: what was held is dropped, the next live batch leaves a gap
                        # and clients recover from it.
                        _log.warning(
                            "redis backend: re-reading %r failed %d times; dropping %d held",
                            channel,
                            tries,
                            len(st.held),
                        )
                        st.held.clear()
                        return
                    await asyncio.sleep(0.1)
                    if self._closed or self._chans.get(channel) is not st:
                        return
            cur = int(out[0])
            for i in range(1, len(out), 2):
                batch = PublishedBatch(channel, int(_text(out[i])), _text(out[i + 1]))
                if batch.seq > st.last:
                    self._emit(st, batch)
            st.last = max(st.last, cur)
            st.covered = cur
        finally:
            held, st.held = st.held, []
            st.reading = False
            for batch in held:
                if batch.seq > cur:
                    self._emit(st, batch)


__all__ = ["RedisBackend"]
