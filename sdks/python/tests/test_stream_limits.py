"""The limits on stream connections: how many, how long, and on how many channels."""

from __future__ import annotations

import asyncio
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from typing import Any

import pytest
from asgi_driver import SseReader, request
from conftest import SHOP_CATALOG, Lines
from helpers import any_channel_app, connect, open_stream, req, run, until
from shop_components import Text

from viewdat import App, StreamOptions, _json, ops, section


def test_connections_per_user_and_per_process() -> None:
    async def main() -> None:
        app = any_channel_app(max_connections_per_user=2, max_connections=4)
        asgi = app.asgi()
        a = [await open_stream(asgi, authorization="alice") for _ in range(2)]
        assert all(e.status == 200 for e in a)
        third = await open_stream(asgi, authorization="alice")
        await third.done()
        assert third.status == 429
        assert _json.loads(third.body())["error"]["code"] == "too_many_connections"
        # Anonymous connections count only toward the process cap.
        anon = [await open_stream(asgi) for _ in range(2)]
        assert all(e.status == 200 for e in anon)
        over = await open_stream(asgi, authorization="bob")
        await over.done()
        assert over.status == 503 and over.headers["retry-after"] == "5"
        assert _json.loads(over.body())["error"]["code"] == "overloaded"
        assert app.stream_metrics().refused == 2
        # A closed connection frees its user's slot.
        a[0].disconnect()
        await a[0].done()
        again = await open_stream(asgi, authorization="alice")
        assert again.status == 200
        app.drain_streams()

    run(main())


def test_authorize_calls_per_request_are_bounded() -> None:
    async def main() -> None:
        app = App(SHOP_CATALOG, mode="production", logger=Lines())
        running = 0
        peak = 0

        @app.channel("*")
        async def authorize(ctx: Any, params: Any) -> bool:
            nonlocal running, peak
            running += 1
            peak = max(peak, running)
            await asyncio.sleep(0)
            await asyncio.sleep(0)
            running -= 1
            return True

        chans = ",".join(f"c{i}" for i in range(40))
        ex = await request(app.asgi(), "GET", "/_viewdat/stream", query=f"channels={chans}")
        msgs = await SseReader(ex).take(41)
        assert len(msgs) == 41 and peak == 16
        app.drain_streams()

    run(main())


def test_max_concurrent_renders_first_come_first_served() -> None:
    async def main() -> None:
        app = any_channel_app(max_concurrent_renders=2)
        running = peak = 0
        order: list[str] = []
        app.section("inner", varies=["user"])(lambda ctx: Text(text=ctx.user))

        # Declares less than its nested section varies on, so the first render stores its message
        # under a wider key too.
        @app.section("outer", varies=["locale"])
        async def outer(ctx: Any) -> Any:
            nonlocal running, peak
            order.append(ctx.user)
            running += 1
            peak = max(peak, running)
            await asyncio.sleep(0.001)
            out = await ctx.section("inner")
            running -= 1
            return out

        users = [f"u{i}" for i in range(12)]
        readers = [await connect(app, "a", authorization=u) for u in users]
        for r in readers:
            await r.take(2)
        batch = [ops.replace("x", section("outer"))]
        await asyncio.gather(app.publish("a", batch), app.publish("a", batch))
        for r in readers:
            assert [m["seq"] for m in await r.take(2)] == [1, 2]
        # By now it is known to vary on the user: a render for each, all wanted at once.
        order.clear()
        await app.publish("a", batch)
        for u, r in zip(users, readers, strict=True):
            assert (await r.take(1))[0]["ops"][0]["node"]["props"]["text"] == u
        assert order == users and peak == 2
        app.drain_streams()

    run(main())


@pytest.mark.parametrize("wait_for", ["slot", "thread"])
def test_the_wait_for_a_turn_is_not_part_of_a_sections_limit(
    wait_for: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    """12 renders of 0.03 s, one at a time, with a limit of 0.2 s each."""
    monkeypatch.setattr("viewdat._expand.CHANNEL_SECTION_TIMEOUT", 0.2)
    if wait_for == "thread":
        monkeypatch.setattr("viewdat._expand.RENDERS", ThreadPoolExecutor(max_workers=1))

    async def main() -> None:
        lines = Lines()
        slots = 1 if wait_for == "slot" else 100
        app = App(
            SHOP_CATALOG,
            mode="production",
            logger=lines,
            stream=StreamOptions(max_concurrent_renders=slots),
        )
        app.channel("*")(lambda ctx: True)

        @app.section("slow", varies=["locale"])
        def slow(ctx: Any) -> Any:
            time.sleep(0.03)
            return Text(text="done")

        readers = [await connect(app, "a", viewdat_locale=f"en-{i}") for i in range(12)]
        for r in readers:
            await r.take(2)
        await app.publish("a", [ops.replace("x", section("slow"))])
        for r in readers:
            assert (await r.take(1, wait=5))[0]["ops"][0]["node"]["props"]["text"] == "done"
        assert lines == []
        app.drain_streams()

    run(main())


def test_a_sync_section_is_timed_from_when_its_thread_starts_it(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr("viewdat._expand.CHANNEL_SECTION_TIMEOUT", 0.05)
    release = threading.Event()

    async def main() -> None:
        lines = Lines()
        app = App(SHOP_CATALOG, mode="production", logger=lines)
        app.channel("*")(lambda ctx: True)

        @app.section("hung", varies=[])
        def hung(ctx: Any) -> Any:
            release.wait(10)

        r = await connect(app, "a")
        await r.take(2)
        try:
            await app.publish("a", [ops.replace("x", section("hung"))])
            assert (await r.take(1))[0]["ops"] == []
        finally:
            release.set()
        assert any("took longer than 0.05 s" in ln for ln in lines)
        app.drain_streams()

    run(main())


def test_requests_dont_queue_for_a_thread_behind_published_sections() -> None:
    release = threading.Event()

    async def main() -> None:
        app = App(SHOP_CATALOG, mode="production", logger=Lines())
        app.channel("*")(lambda ctx: True)
        app.route("/").view(lambda ctx: {"root": Text(text="hi")})
        busy = 0

        @app.section("slow", varies=["locale"])
        def slow(ctx: Any) -> Any:
            nonlocal busy
            busy += 1
            release.wait(10)
            return Text(text="done")

        readers = [await connect(app, "a", viewdat_locale=f"en-{i}") for i in range(60)]
        for r in readers:
            await r.take(2)
        try:
            await app.publish("a", [ops.replace("x", section("slow"))])
            await until(lambda: busy == 40)
            async with asyncio.timeout(2):
                assert (await app.handle(req("GET", "/"))).status == 200
        finally:
            release.set()
        for r in readers:
            assert len(await r.take(1)) == 1
        app.drain_streams()

    run(main())


def test_connections_are_closed_after_max_connection_age() -> None:
    async def main() -> None:
        app = any_channel_app(max_connection_age=0.05)
        ex = await open_stream(app.asgi(), authorization="alice")
        async with asyncio.timeout(5):
            await ex.done()  # ended by the server: the client reconnects and re-authorizes
        m = app.stream_metrics()
        assert ex.ended and m.connections == 0 and m.age_closed == 1

    run(main())


def channel_cap_app(max_channels: int, gate: asyncio.Event | None = None) -> App:
    app = App(
        SHOP_CATALOG,
        mode="production",
        logger=Lines(),
        stream=StreamOptions(max_channels_per_connection=max_channels),
    )

    @app.channel("*")
    async def authorize(ctx: Any, params: Any) -> bool:
        if gate is not None:
            await gate.wait()
        return True

    return app


def test_max_channels_on_connect() -> None:
    async def main() -> None:
        app = channel_cap_app(2)
        ex = await request(app.asgi(), "GET", "/_viewdat/stream", query="channels=a,b,c")
        msgs = await SseReader(ex).take(4)
        by = {m["channel"]: m for m in msgs if "channel" in m}
        assert by["a"].get("seq") == 0 and by["b"].get("seq") == 0
        assert by["c"] == {"channel": "c", "error": {"code": "too_many_channels"}}
        assert app.stream_metrics().channels == 2
        app.drain_streams()

    run(main())
