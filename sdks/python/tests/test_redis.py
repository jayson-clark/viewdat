"""The Redis channel backend (streaming Appendix A) against a real Redis. Set ``REDIS_URL``
(``redis://127.0.0.1:6379``) to run these; they skip without it. Every test uses its own key
prefix and removes its keys afterwards."""

from __future__ import annotations

import asyncio
import contextlib
import contextvars
import os
import re
import secrets
import time
from collections.abc import AsyncIterator, Awaitable, Callable
from typing import Any

import pytest
from conftest import REPO
from helpers import connect, run, stream_app
from shop_components import Text

from viewdat import _json, ops, section
from viewdat.channels import PublishedBatch
from viewdat.redis import _AGE, _PUBLISH, _READ, RedisBackend

URL = os.environ.get("REDIS_URL")
pytestmark = pytest.mark.skipif(not URL, reason="REDIS_URL is not set")


async def wipe(prefix: str) -> None:
    from redis.asyncio import Redis

    r = Redis.from_url(URL or "")
    keys = [k async for k in r.scan_iter(match=f"{prefix}:*", count=500)]
    if keys:
        await r.unlink(*keys)
    await r.aclose()


@contextlib.asynccontextmanager
async def tier(n: int = 1, **kw: Any) -> AsyncIterator[list[RedisBackend]]:
    """``n`` backends on one Redis and one prefix: the instances of one deployment."""
    prefix = "t" + secrets.token_hex(6)
    backends = [RedisBackend(URL, prefix=prefix, **kw) for _ in range(n)]
    try:
        yield backends
    finally:
        for b in backends:
            await b.aclose()
        await wipe(prefix)


async def value_of(b: RedisBackend, key: str) -> bytes:
    v = await b._client.get(key)
    assert isinstance(v, bytes)
    return v


async def keys_of(b: RedisBackend, kind: str) -> list[str]:
    return [k.decode() async for k in b._client.scan_iter(match=f"{b._p}:{kind}:*", count=500)]


def tup(batches: list[PublishedBatch] | None) -> list[tuple[str, int, str]] | None:
    """Batches compare by identity, so compare these."""
    return None if batches is None else [(b.channel, b.seq, b.ops) for b in batches]


def test_needs_a_url_or_a_client() -> None:
    with pytest.raises(ValueError, match="url or a client"):
        RedisBackend()
    with pytest.raises(ValueError, match="url or a client"):
        RedisBackend("redis://x", client=object())  # type: ignore[arg-type]


def test_scripts_are_the_specs() -> None:
    spec = REPO / "spec" / "streaming.md"
    if not spec.exists():
        pytest.skip("the spec isn't next to the SDK")
    blocks = re.findall(r"```lua\n(.*?)```", spec.read_text(), re.S)
    assert blocks == [_PUBLISH, _READ, _AGE]


def test_knows_how_long_ago_a_channel_last_published() -> None:
    async def main() -> None:
        async with tier() as (b,):
            assert await b.age("order/1") is None
            await b.publish("order/1", "[]")
            await asyncio.sleep(0.03)
            age = await b.age("order/1")
            assert age is not None and 25 <= age < 5000

    run(main())


# ── Seqs, replay, baselines ─────────────────────────────────────────────────


def test_an_unknown_channel_starts_at_now_and_the_first_publish_follows() -> None:
    async def main() -> None:
        async with tier() as (b,):
            before = time.time() * 1000
            base = await b.seq("order/1")
            assert before - 1000 < base < time.time() * 1000 + 1000
            assert await b.seq("order/1") == base  # reading doesn't move it
            assert await b.publish("order/1", "[]") == base + 1
            assert await b.publish("order/1", "[]") == base + 2
            assert await b.seq("order/1") == base + 2

    run(main())


def test_a_first_publish_on_a_channel_nobody_read_starts_at_now_too() -> None:
    async def main() -> None:
        async with tier() as (b,):
            seq = await b.publish("fresh", "[]")
            assert abs(seq - time.time() * 1000) < 2000

    run(main())


def test_replay_returns_what_was_missed_or_says_it_can_not() -> None:
    async def main() -> None:
        async with tier() as (b,):
            base = await b.seq("c")
            for i in range(1, 6):
                await b.publish("c", f'[{{"n":{i}}}]')
            assert tup(await b.replay("c", base + 3)) == [
                ("c", base + 4, '[{"n":4}]'),
                ("c", base + 5, '[{"n":5}]'),
            ]
            assert await b.replay("c", base + 5) == []  # up to date
            assert await b.replay("c", base + 99) is None  # ahead of the channel
            assert await b.replay("c", -1) is None
            # The cap: more than max_replay behind is a baseline, not a replay.
            assert len(await b.replay("c", base + 2, 3) or []) == 3
            assert await b.replay("c", base + 1, 3) is None
            # A channel whose log is gone has nothing to replay from.
            assert await b.replay("never", 5) is None

    run(main())


def test_the_hubs_max_replay_reaches_the_backend() -> None:
    async def main() -> None:
        async with tier(replay_batches=2000) as (b,):
            base = await b.seq("order/1")
            for _ in range(1500):
                await b.publish("order/1", "[]")
            assert await b.replay("order/1", base) is None  # over the default of 1000
            assert len(await b.replay("order/1", base, 5000) or []) == 1500
            app = stream_app(backend=b, max_replay=5000)
            r = await connect(app, "order%2F1", Last_Event_ID=f"order%2F1:{base}")
            await r.take(1)
            assert app.stream_metrics().replay_hits == 1
            assert app.stream_metrics().replay_misses == 0
            app.drain_streams()

    run(main())


def test_a_log_that_lost_entries_is_a_baseline() -> None:
    async def main() -> None:
        async with tier() as (b,):
            base = await b.seq("c")
            for _ in range(3):
                await b.publish("c", "[]")
            await b._client.xtrim(f"{b._p}:log:c", maxlen=1, approximate=False)
            assert await b.replay("c", base) is None
            assert [x.seq for x in await b.replay("c", base + 2) or []] == [base + 3]

    run(main())


def test_the_replay_window_is_two_minutes_or_a_thousand_batches() -> None:
    async def main() -> None:
        async with tier() as (b,):
            await b.seq("c")
            await b.publish("c", "[]")
            ttl = await b._client.pttl(f"{b._p}:log:c")
            assert 0 < ttl <= 120_000  # nobody listens: the log expires after the window
            await b.listen("c", lambda _: None)
            await b.publish("c", "[]")
            ttl = await b._client.pttl(f"{b._p}:log:c")
            assert ttl > 120_000  # listened to: kept for 24 hours
            assert await b._client.pttl(f"{b._p}:seq:c") > 86_400_000

    run(main())


# ── Listening and delivery between instances ────────────────────────────────


def test_a_publish_on_one_instance_reaches_a_listener_on_another() -> None:
    async def main() -> None:
        async with tier(2) as (a, b):
            got: list[PublishedBatch] = []
            un = await b.listen("c", got.append)
            base = await b.seq("c")
            assert await a.publish("c", '[{"op":"refresh"}]') == base + 1
            async with asyncio.timeout(5):
                while not got:
                    await asyncio.sleep(0.005)
            assert tup(got) == [("c", base + 1, '[{"op":"refresh"}]')]
            un()
            await asyncio.sleep(0.1)
            await a.publish("c", "[]")
            await asyncio.sleep(0.1)
            assert len(got) == 1  # unsubscribed

    run(main())


def test_ops_with_line_feeds_and_unicode_survive() -> None:
    async def main() -> None:
        async with tier(2) as (a, b):
            got: list[PublishedBatch] = []
            await b.listen("é/c", got.append)
            text = _json.dumps([{"op": "update", "id": "x", "props": {"t": "a\nb   é"}}])
            await a.publish("é/c", text.decode())
            async with asyncio.timeout(5):
                while not got:
                    await asyncio.sleep(0.005)
            assert got[0].ops == text.decode()

    run(main())


def test_resubscribing_rereads_what_was_missed_in_order() -> None:
    async def main() -> None:
        async with tier(2) as (a, b):
            got: list[int] = []
            await b.listen("c", lambda x: got.append(x.seq))
            base = await b.seq("c")
            await a.publish("c", "[]")
            async with asyncio.timeout(5):
                while not got:
                    await asyncio.sleep(0.005)
            # Drop the subscription behind the backend's back, publish, and subscribe again:
            # a confirmation nobody asked for is a resubscribe, so the channel is read again.
            await b._ps.unsubscribe(f"{b._p}:ch:c")
            await asyncio.sleep(0.05)
            await a.publish("c", "[]")
            await a.publish("c", "[]")
            await b.seq("c")  # a new subscriber's baseline, which the others haven't reached
            await b._ps.subscribe(f"{b._p}:ch:c")
            async with asyncio.timeout(5):
                while len(got) < 3:
                    await asyncio.sleep(0.005)
            await asyncio.sleep(0.1)
            assert got == [base + 1, base + 2, base + 3]
            await a.publish("c", "[]")  # live again
            async with asyncio.timeout(5):
                while len(got) < 4:
                    await asyncio.sleep(0.005)
            assert got[-1] == base + 4

    run(main())


def test_a_dropped_subscriber_connection_comes_back_without_losing_order() -> None:
    async def main() -> None:
        async with tier(2) as (a, b):
            got: list[int] = []
            await b.listen("c", lambda x: got.append(x.seq))
            base = await b.seq("c")
            await b._ps.connection.disconnect()
            for _ in range(5):
                await a.publish("c", "[]")
                await asyncio.sleep(0.03)
            async with asyncio.timeout(10):
                while len(got) < 5:
                    await asyncio.sleep(0.01)
            await asyncio.sleep(0.2)
            assert got == [base + i for i in range(1, 6)]

    run(main())


def test_a_message_that_a_reread_covered_is_not_delivered_again() -> None:
    async def main() -> None:
        async with tier() as (b,):
            got: list[int] = []
            await b.listen("c", lambda x: got.append(x.seq))
            await b.seq("c")
            seq = await b.publish("c", "[]")
            async with asyncio.timeout(5):
                while not got:
                    await asyncio.sleep(0.005)
            # A re-read ends before the subscriber gets to the message of the batch it read.
            st = b._chans["c"]
            got.clear()
            st.last, st.reading = seq - 1, True
            await b._reread("c", st)
            late = {"type": "message", "channel": b._ch("c"), "data": f"{seq}\n[]"}
            b._on_message(late)
            b._on_message(late | {"data": f"{seq + 1}\n[]"})
            assert got == [seq, seq + 1]

    run(main())


def test_reconnects_under_load_lose_nothing_and_keep_order() -> None:
    async def main() -> None:
        async with tier(2) as (a, b):
            got: list[int] = []
            await b.listen("c", lambda x: got.append(x.seq))
            base = await b.seq("c")
            total = 300

            async def publisher() -> None:
                for _ in range(total):
                    await a.publish("c", "[]")
                    await asyncio.sleep(0.002)

            async def dropper() -> None:
                for _ in range(6):
                    await asyncio.sleep(0.08)
                    await b._ps.connection.disconnect()

            await asyncio.gather(publisher(), dropper())
            async with asyncio.timeout(15):
                while len(got) < total:
                    await asyncio.sleep(0.01)
            await asyncio.sleep(0.2)
            assert got == [base + i for i in range(1, total + 1)]

    run(main())


# ── Forwarding subscription changes ─────────────────────────────────────────


# ── The shared expansion cache and widenings ────────────────────────────────


def test_one_instance_renders_and_the_others_read_it() -> None:
    async def main() -> None:
        async with tier(2) as (a, b):
            calls: list[str] = []

            def computing(who: str, value: str) -> Callable[[], Awaitable[str]]:
                async def compute() -> str:
                    calls.append(who)
                    await asyncio.sleep(0.2)
                    return value

                return compute

            key = '["c",5,{"catalog":"shop@15"}]'
            got = await asyncio.gather(
                a.expansion(key, computing("a", "Mfrom-a")),
                b.expansion(key, computing("b", "Mfrom-b")),
                b.expansion(key, computing("b2", "Mfrom-b2")),
            )
            assert len(calls) == 1
            assert set(got) == {f"Mfrom-{calls[0]}"}
            # Cached for 30 s, as the same bytes.
            exp = await keys_of(a, "exp")
            assert len(exp) == 1 and await a._client.pttl(exp[0]) > 25_000
            assert await a.expansion(key, computing("late", "Mlate")) == got[0]
            assert len(calls) == 1
            assert await keys_of(a, "lock") == []

    run(main())


def test_a_failed_render_hands_over_to_a_waiting_instance() -> None:
    async def main() -> None:
        async with tier(2) as (a, b):
            started = asyncio.Event()

            async def failing() -> str:
                started.set()
                await asyncio.sleep(0.1)
                raise RuntimeError("render failed")

            async def fine() -> str:
                return "Mfine"

            first = asyncio.ensure_future(a.expansion("k", failing))
            await started.wait()
            assert await b.expansion("k", fine) == "Mfine"
            with pytest.raises(RuntimeError):
                await first

    run(main())


def test_the_cache_key_is_the_sha256_of_the_key() -> None:
    async def main() -> None:
        import hashlib

        async with tier() as (b,):
            key = '["c",1,{"locale":"fr"}]'

            async def compute() -> str:
                return "Mx"

            await b.expansion(key, compute)
            h = hashlib.sha256(key.encode()).hexdigest()
            assert await keys_of(b, "exp") == [f"{b._p}:exp:{h}"]

    run(main())


def test_widenings_are_shared() -> None:
    async def main() -> None:
        async with tier(2) as (a, b):
            assert b.widenings(["orderStatus", "recs"]) == frozenset()
            a.learn(["recs", "orderStatus", "recs"], ["locale", "user"])
            await asyncio.sleep(0.1)
            b._widen.clear()  # skip the few seconds the instance remembers
            b.widenings(["recs", "orderStatus"])
            await asyncio.sleep(0.1)
            assert b.widenings(["orderStatus", "recs"]) == {"locale", "user"}
            members = await keys_of(a, "widen")
            assert len(members) == 1
            assert 0 < await a._client.pttl(members[0]) <= 86_400_000

    run(main())


def test_the_hub_shares_renders_but_never_a_user_variant() -> None:
    async def main() -> None:
        async with tier(2) as (ba, bb):
            a, b = stream_app(backend=ba), stream_app(backend=bb)
            for app in (a, b):

                @app.section("greeting", varies=["locale"])
                def greeting(ctx: Any) -> Any:
                    return Text(text=f"hi {ctx.client.locale}")

                @app.section("mine", varies=["user"])
                def mine(ctx: Any) -> Any:
                    return Text(text=f"hi {ctx.user}")

            r = await connect(b, "order%2F1", Authorization="u7", Viewdat_Locale="fr")
            await r.take(2)
            await a.publish("order/1", [ops.replace(section("greeting", id="g"))])
            msg = (await r.take(1))[0]
            assert msg["ops"][0]["node"]["props"]["text"] == "hi fr"
            cached = await keys_of(ba, "exp")
            assert len(cached) == 1
            value = (await value_of(ba, cached[0])).decode()
            assert value.startswith("M") and _json.loads(value[1:])["seq"] == msg["seq"]
            await a.publish("order/1", [ops.replace(section("mine", id="m"))])
            msg = (await r.take(1))[0]
            assert msg["ops"][0]["node"]["props"]["text"] == "hi u7"
            assert len(await keys_of(ba, "exp")) == 1  # the user variant isn't there
            assert b"u7" not in b"".join([await value_of(ba, k) for k in await keys_of(ba, "exp")])
            a.drain_streams()
            b.drain_streams()
            await r.ex.done()

    run(main())


def test_a_published_batch_reaches_connections_of_both_instances_with_their_own_context() -> None:
    async def main() -> None:
        async with tier(2) as (ba, bb):
            a, b = stream_app(backend=ba), stream_app(backend=bb)
            for app in (a, b):

                @app.section("who", varies=["user"])
                def who(ctx: Any) -> Any:
                    return Text(text=ctx.user)

            ra = await connect(a, "order%2F1", Authorization="ua")
            rb = await connect(b, "order%2F1", Authorization="ub")
            (_, ia), (_, ib) = await ra.take(2), await rb.take(2)
            assert ia["seq"] == ib["seq"]
            await a.publish("order/1", [ops.replace(section("who", id="w"))])
            ma, mb = (await ra.take(1))[0], (await rb.take(1))[0]
            assert ma["seq"] == mb["seq"] == ia["seq"] + 1
            assert ma["ops"][0]["node"]["props"]["text"] == "ua"
            assert mb["ops"][0]["node"]["props"]["text"] == "ub"
            a.drain_streams()
            b.drain_streams()

    run(main())


def test_renders_with_the_context_variables_of_each_connection() -> None:
    current: contextvars.ContextVar[str | None] = contextvars.ContextVar("current", default=None)

    async def main() -> None:
        async with tier(2) as (b1, b2):
            a, b = stream_app(backend=b1), stream_app(backend=b2)
            for app in (a, b):

                @app.section("who", varies=["user"])
                async def who(ctx: Any) -> Any:
                    return Text(text=f"{ctx.user}/{current.get()}")

            # Bob's connection is the first on the channel: it starts the Redis subscription.
            readers = []
            for user in ("bob", "ann"):
                current.set(user)
                readers.append(await connect(b, "order%2F1", Authorization=user))
                await readers[-1].take(2)
            current.set("eve")
            for app in (a, b):
                await app.publish("order/1", [ops.replace(section("who", id="w"))])
                got = [(await r.take(1))[0]["ops"][0]["node"]["props"]["text"] for r in readers]
                assert got == ["bob/bob", "ann/ann"]
            a.drain_streams()
            b.drain_streams()

    run(main())


def test_closing_cancels_flights_and_releases_their_locks() -> None:
    async def main() -> None:
        async with tier() as (b,):
            started = asyncio.Event()

            async def slow() -> str:
                started.set()
                await asyncio.sleep(60)
                return "x"

            waiter = asyncio.ensure_future(b.expansion("k", slow))
            await started.wait()
            assert len(await keys_of(b, "lock")) == 1
            assert len(b._flights) == 1
            await b.aclose()
            assert not b._flights and not b._tasks
            with pytest.raises(asyncio.CancelledError):
                await waiter
            from redis.asyncio import Redis

            r = Redis.from_url(URL or "")
            assert [k async for k in r.scan_iter(match=f"{b._p}:lock:*")] == []
            await r.aclose()

    run(main())


def test_a_listen_cancelled_while_subscribing_leaves_no_channel() -> None:
    async def main() -> None:
        async with tier() as (b,):
            await b.start()
            t = asyncio.ensure_future(b.listen("c", lambda x: None))
            await asyncio.sleep(0)
            t.cancel()
            await asyncio.gather(t, return_exceptions=True)
            assert "c" not in b._chans

    run(main())


def test_a_listen_cancelled_while_subscribing_does_not_cancel_the_others() -> None:
    async def main() -> None:
        async with stallable() as (url, flowing):
            prefix = "t" + secrets.token_hex(6)
            b = RedisBackend(url, prefix=prefix)
            try:
                await b.start()
                flowing.clear()
                listens = [asyncio.ensure_future(b.listen("c", lambda _: None)) for _ in range(2)]
                await asyncio.sleep(0.05)
                listens[0].cancel()
                async with asyncio.timeout(5):
                    first, second = await asyncio.gather(*listens, return_exceptions=True)
                assert isinstance(first, asyncio.CancelledError)
                assert isinstance(second, ConnectionError)  # the hub tries again
                flowing.set()
            finally:
                await b.aclose()
                await wipe(prefix)

    run(main())


def test_a_failed_subscribe_fails_everyone_who_waits_for_it() -> None:
    async def main() -> None:
        async with tier() as (b,):
            await b.start()
            real = b._client.pubsub()
            gate = asyncio.Event()

            class Failing:
                async def subscribe(self, *_: str) -> None:
                    await gate.wait()
                    b._ps = real
                    raise ConnectionError("down")

            b._ps = Failing()
            got: list[int] = []
            listens = [
                asyncio.ensure_future(b.listen("c", lambda x: got.append(x.seq))) for _ in range(2)
            ]
            await asyncio.sleep(0.01)
            gate.set()
            async with asyncio.timeout(5):
                results = await asyncio.gather(*listens, return_exceptions=True)
                assert [type(r) for r in results] == [ConnectionError] * 2
                assert not b._chans and not b._confirm
                # Tried again, as the hub does.
                await b.listen("c", lambda x: got.append(x.seq))
                seq = await b.publish("c", "[]")
                while not got:
                    await asyncio.sleep(0.005)
            assert got == [seq]

    run(main())


@contextlib.asynccontextmanager
async def stallable() -> AsyncIterator[tuple[str, asyncio.Event]]:
    """The URL of a proxy to Redis, and an event that lets data through: cleared, Redis takes
    connections and never answers."""
    from urllib.parse import urlsplit

    to = urlsplit(URL or "")
    flowing = asyncio.Event()
    flowing.set()
    tasks: set[asyncio.Task[None]] = set()

    async def pipe(r: asyncio.StreamReader, w: asyncio.StreamWriter) -> None:
        try:
            while data := await r.read(65536):
                await flowing.wait()
                w.write(data)
                await w.drain()
        except OSError:
            pass
        finally:
            w.close()

    async def accept(r: asyncio.StreamReader, w: asyncio.StreamWriter) -> None:
        up_r, up_w = await asyncio.open_connection(to.hostname, to.port or 6379)
        for t in (asyncio.ensure_future(pipe(r, up_w)), asyncio.ensure_future(pipe(up_r, w))):
            tasks.add(t)

    server = await asyncio.start_server(accept, "127.0.0.1", 0)
    port = server.sockets[0].getsockname()[1]
    try:
        yield to._replace(netloc=f"127.0.0.1:{port}").geturl(), flowing
    finally:
        server.close()
        for t in tasks:
            t.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)


def test_a_listen_that_redis_does_not_confirm_fails_and_works_later(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr("viewdat.redis._CONFIRM", 0.3)

    async def main() -> None:
        async with stallable() as (url, flowing):
            prefix = "t" + secrets.token_hex(6)
            b = RedisBackend(url, prefix=prefix)
            try:
                await b.listen("a", lambda _: None)
                flowing.clear()
                async with asyncio.timeout(5):
                    results = await asyncio.gather(
                        *(b.listen("b", lambda _: None) for _ in range(2)), return_exceptions=True
                    )
                assert [isinstance(r, OSError) for r in results] == [True, True], results
                assert "no answer from Redis" in str(results[0])
                assert "b" not in b._chans and not b._confirm
                flowing.set()
                got: list[int] = []
                async with asyncio.timeout(5):
                    await b.listen("b", lambda x: got.append(x.seq))
                    await b.seq("b")
                    seq = await b.publish("b", "[]")
                    while not got:
                        await asyncio.sleep(0.005)
                assert got == [seq]
            finally:
                await b.aclose()
                await wipe(prefix)

    run(main())


def test_a_reread_that_keeps_failing_drops_what_it_held() -> None:
    from redis.exceptions import ConnectionError as RedisConnectionError

    import viewdat.redis as mod

    async def main() -> None:
        async with tier() as (b,):
            got: list[int] = []
            await b.listen("c", lambda x: got.append(x.seq))
            st = b._chans["c"]

            async def fail(*_a: Any, **_k: Any) -> Any:
                raise RedisConnectionError("down")

            b._read = fail  # type: ignore[method-assign]
            old = mod._REREAD_TRIES
            mod._REREAD_TRIES = 3
            try:
                st.reading = True
                st.held.append(PublishedBatch("c", 1, "[]"))
                await b._reread("c", st)
            finally:
                mod._REREAD_TRIES = old
            assert got == [] and st.held == [] and not st.reading

    run(main())


# ── Lifecycle ───────────────────────────────────────────────────────────────


def test_the_lifespan_starts_and_closes_the_backend() -> None:
    async def main() -> None:
        async with tier() as (b,):
            app = stream_app(backend=b)
            async with app.lifespan():
                assert b._ready
                assert await b._client.ping()
            assert b._closed
            await b.aclose()  # idempotent
            with pytest.raises(RuntimeError):
                await b.start()

    run(main())


def test_start_retries_after_a_failure_and_the_lifespan_still_closes() -> None:
    async def main() -> None:
        async with tier() as (b,):
            real = b._client.ping
            fails = [True]

            async def ping() -> Any:
                if fails.pop() if fails else False:
                    raise ConnectionError("down")
                return await real()

            b._client.ping = ping  # type: ignore[method-assign]
            with pytest.raises(ConnectionError):
                await b.start()
            await b.start()  # the failure was forgotten
            assert b._ready
            fails.append(True)
            b2 = RedisBackend(client=b._client, prefix="t" + secrets.token_hex(4))
            app = stream_app(backend=b2)
            with pytest.raises(ConnectionError):
                async with app.lifespan():
                    pass
            assert b2._closed

    run(main())


def test_a_backend_given_a_client_leaves_it_open() -> None:
    async def main() -> None:
        from redis.asyncio import Redis

        client = Redis.from_url(URL or "")
        b = RedisBackend(client=client, prefix="t" + secrets.token_hex(4))
        try:
            await b.start()
            await b.aclose()
            assert await client.ping()
        finally:
            await client.aclose()

    run(main())
