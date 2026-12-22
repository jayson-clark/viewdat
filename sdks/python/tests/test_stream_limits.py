"""The limits on stream connections: how many, how long, and on how many channels."""

from __future__ import annotations

import asyncio
from typing import Any

from asgi_driver import SseReader, request
from conftest import SHOP_CATALOG, Lines
from helpers import any_channel_app, open_stream, run

from viewdat import App, StreamOptions, _json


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
