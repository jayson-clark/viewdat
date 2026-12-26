"""Live channels beyond the conformance fixtures: framing bytes, compression, disconnects, slow
clients, shutdown, single-flight, nested varies, publishing, and the test helper."""

from __future__ import annotations

import asyncio
import contextvars
import gc
import zlib
from typing import Any

import pytest
from asgi_driver import SseReader, request
from conftest import SHOP_CATALOG, Lines
from helpers import any_channel_app, connect, doc, open_stream, req, run, stream_app, until
from shop_components import Stack, Text

from viewdat import (
    App,
    MemoryBackend,
    ViewdatError,
    _json,
    defer,
    ops,
    section,
)
from viewdat._sse import parse_channels, parse_last_event_id
from viewdat.testing import TestClient

# ── Parsing ─────────────────────────────────────────────────────────────────


def test_parse_channels() -> None:
    assert parse_channels("a%2Cb,,x,a%2Cb,c%2Bd,+") == ["a,b", "x", "c+d", "+"]
    assert parse_channels(None) == [] and parse_channels("") == []
    assert parse_channels("ok,%E0%A4") is None
    assert parse_channels("%ZZ") is None


def test_parse_last_event_id() -> None:
    got = parse_last_event_id("x:y:1, a%2Cb:2,c:-1,c:x,nocolon,:3,d:1,d:4,e:１,f:1234567890123456")
    assert got == {"x:y": 1, "a,b": 2, "d": 4}


# ── GET /_viewdat/stream ─────────────────────────────────────────────────────


def test_stream_is_404_without_channels() -> None:
    async def main() -> None:
        app = App(SHOP_CATALOG, logger=Lines())
        ex = await request(app.asgi(), "GET", "/_viewdat/stream")
        await ex.done()
        assert ex.status == 404

    run(main())


def test_authenticates_before_the_response_starts() -> None:
    async def main() -> None:
        def auth(req: Any) -> Any:
            raise ViewdatError("unauthorized", status=401)

        app = App(SHOP_CATALOG, logger=Lines(), auth=auth)
        app.channel("*")(lambda ctx: True)
        ex = await request(app.asgi(), "GET", "/_viewdat/stream", query="channels=a")
        await ex.done()
        assert ex.status == 401
        assert _json.loads(ex.body())["error"]["code"] == "unauthorized"

    run(main())


def test_frames_exactly_and_sends_options() -> None:
    async def main() -> None:
        app = stream_app(retry=2.5, recovery_window=5.0)
        await app.publish("order/2", [ops.update("s", props={"n": 1})])
        r = await connect(app, "order%2F1,order%2Fdenied,order%2F2")
        await r.take(4)
        assert r.ex.headers["content-type"] == "text/event-stream"
        assert r.ex.headers["cache-control"] == "no-store"
        assert r.ex.headers["x-accel-buffering"] == "no"
        assert "content-length" not in r.ex.headers
        assert r.raw == (
            'retry: 2500\ndata: {"recoveryWindow":5000}\n\n'
            'data: {"channel":"order/1","seq":0,"ops":[]}\n\n'
            'data: {"channel":"order/denied","error":{"code":"forbidden"}}\n\n'
            'data: {"channel":"order/2","seq":1,"ops":[],"age":0}\n\n'
        )
        await app.publish("order/1", [ops.update("s", props={"n": 2})])
        assert await r.take(1) == [
            {
                "channel": "order/1",
                "seq": 1,
                "ops": [{"op": "update", "id": "s", "props": {"n": 2}}],
            }
        ]
        assert "event:" not in r.raw and "id:" not in r.raw
        app.drain_streams()
        await r.ex.done()

    run(main())


def test_forbidden_for_raising_unmatched_and_too_long_channels() -> None:
    async def main() -> None:
        lines = Lines()
        app = stream_app(lines)

        def boom(ctx: Any) -> bool:
            raise RuntimeError("db down")

        app.channel("boom")(boom)
        long = "order%2F" + "x" * 300
        r = await connect(app, f"boom,nope,{long}")
        msgs = await r.take(4)
        assert [m.get("error") for m in msgs[1:]] == [{"code": "forbidden"}] * 3
        assert any("authorization raised" in ln for ln in lines)
        app.drain_streams()

    run(main())


def test_pings_idle_connections() -> None:
    async def main() -> None:
        app = stream_app(ping_interval=0.03)
        r = await connect(app, "order%2F1")
        await r.take(2)

        def pinged() -> bool:
            r._pump()
            return ": ping\n\n" in r.raw

        await until(pinged, r.ex)
        app.drain_streams()

    run(main())


def test_gzip_subscribers_share_each_published_segment_and_every_stream_is_valid() -> None:
    async def main() -> None:
        app = stream_app()
        rs = [await connect(app, "order%2F1", Accept_Encoding="gzip") for _ in range(3)]
        for r in rs:
            await r.take(2)  # hello, initial message
        before = [len(r.ex.chunks) for r in rs]
        await app.publish("order/1", [ops.update("s", props={"n": 1})])
        await app.publish("order/1", [ops.update("s", props={"n": 2})])
        for r in rs:
            await r.take(4)
        # Every connection was sent byte-identical segments for the batches (compressed once).
        assert len({b"".join(r.ex.chunks[b:]) for r, b in zip(rs, before, strict=True)}) == 1
        app.drain_streams()
        for r in rs:
            await r.ex.done()
            whole = zlib.decompress(b"".join(r.ex.chunks), 31)  # checks the CRC and length too
            assert whole.endswith(b'"seq":2,"ops":[{"op":"update","id":"s","props":{"n":2}}]}\n\n')

    run(main())


def test_gzip_small_window_each_message_decodes_on_arrival_and_survives_forgetting() -> None:
    async def main() -> None:
        app = stream_app(ping_interval=0.04)
        r = await connect(app, "order%2F1", Accept_Encoding="gzip, br")
        assert r.ex.headers["content-encoding"] == "gzip"
        assert len(await r.take(2)) == 2  # decoded from the chunks received so far
        for n in range(3):
            await app.publish("order/1", [ops.update("s", props={"n": n})])
            assert (await r.take(1))[0]["seq"] == n + 1
        assert app.stream_metrics().histories == 1
        # Idle: the ping cycle forgets the history before it writes the ping.
        await until(lambda: app.stream_metrics().histories == 0, r.ex)
        await app.publish("order/1", [ops.update("s", props={"n": 9})])
        assert (await r.take(1))[0]["seq"] == 4
        app.drain_streams()
        await r.ex.done()
        # The whole body is one valid gzip member: header, deflate blocks, trailer (CRC, size).
        whole = zlib.decompress(b"".join(r.ex.chunks), 31)
        assert whole.startswith(b"retry: 1000\ndata: ") and b": ping" in whole
        assert whole.endswith(b'"seq":4,"ops":[{"op":"update","id":"s","props":{"n":9}}]}\n\n')

    run(main())


def test_never_brotli_and_no_compression_when_off() -> None:
    async def main() -> None:
        app = stream_app(compress=False)
        r = await connect(app, "order%2F1", Accept_Encoding="gzip")
        assert "content-encoding" not in r.ex.headers
        app2 = stream_app()
        r2 = await connect(app2, "order%2F1", Accept_Encoding="br")
        assert "content-encoding" not in r2.ex.headers
        app.drain_streams()
        app2.drain_streams()

    run(main())


def test_renders_a_long_replay_a_few_batches_at_a_time_and_stops_early() -> None:
    async def connected(
        on_eighth: Any = None, **opts: Any
    ) -> tuple[App, SseReader, dict[str, int]]:
        app = stream_app(**opts)
        seen = {"renders": 0, "now": 0, "most": 0}

        @app.section("slow", varies=[])
        async def slow(ctx: Any, params: dict) -> Any:
            seen["renders"] += 1
            seen["now"] += 1
            seen["most"] = max(seen["most"], seen["now"])
            await asyncio.sleep(0.001)
            seen["now"] -= 1
            if seen["renders"] == 8 and on_eighth is not None:
                on_eighth(app)
            return Text(text=f"row {params['n']}")

        for n in range(1, 101):
            await app.publish("order/1", [ops.replace("s", section("slow", {"n": n}, id="s"))])
        return app, await connect(app, "order%2F1", last_event_id="order%2F1:0"), seen

    async def main() -> None:
        _, s, seen = await connected()
        assert [m["seq"] for m in (await s.take(101, 5.0))[1:]] == list(range(1, 101))
        assert (seen["renders"], seen["most"]) == (100, 8)
        s.ex.disconnect()

        # Past half the buffer limit the replay is a gap: the rest isn't rendered.
        _, s, seen = await connected(max_buffered_bytes=4000)
        assert (await s.take(2))[1:] == [{"channel": "order/1", "seq": 100, "ops": []}]
        assert seen["renders"] < 50
        s.ex.disconnect()

        # Closed while it renders: nothing more is started.
        app, s, seen = await connected(lambda app: app.drain_streams())
        await until(lambda: seen["renders"] >= 8 and seen["now"] == 0)
        await asyncio.sleep(0.02)
        assert seen["renders"] <= 16

    run(main())


def test_disconnect_releases_connection_channels_listeners_and_ping_timer() -> None:
    async def main() -> None:
        backend = MemoryBackend()
        app = stream_app(backend=backend)
        r = await connect(app, "order%2F1,order%2F2")
        await r.take(3)
        m = app.stream_metrics()
        assert (m.connections, m.channels) == (1, 2)
        assert backend.stats()["listeners"] == 2
        r.ex.disconnect()
        await r.ex.done()
        m = app.stream_metrics()
        assert (m.connections, m.channels) == (0, 0)
        assert backend.stats()["listeners"] == 0
        assert app._hub._pinger is None

    run(main())


def test_closes_a_connection_whose_client_stops_reading() -> None:
    async def main() -> None:
        lines = Lines()
        app = stream_app(lines, max_buffered_bytes=4096)
        stuck = asyncio.Event()
        started = asyncio.Event()

        async def send(msg: Any) -> None:
            if msg["type"] == "http.response.start":
                started.set()
            elif msg.get("body"):
                await stuck.wait()  # the client never reads: the server's send blocks

        async def receive() -> Any:
            await asyncio.Event().wait()

        scope = {
            "type": "http",
            "method": "GET",
            "path": "/_viewdat/stream",
            "query_string": b"channels=order%2F1",
            "headers": [],
        }
        task = asyncio.ensure_future(app.asgi()(scope, receive, send))
        await started.wait()
        for n in range(20):
            await app.publish("order/1", [ops.update("s", props={"text": "x" * 500, "n": n})])
            await asyncio.sleep(0)
        await until(lambda: app.stream_metrics().slow_closed == 1)
        m = app.stream_metrics()
        assert m.slow_closed == 1 and m.connections == 0
        assert any("stopped reading" in ln for ln in lines)
        # The pump blocked in send() is cancelled at once: the ASGI call returns without
        # the client ever reading, so the server can drop the socket.
        await asyncio.wait_for(task, 1)
        assert not stuck.is_set()

    run(main())


def test_frees_a_connection_it_ended_when_the_client_never_reads_the_rest(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr("viewdat._stream.CLOSE_GRACE", 0.01)

    async def main() -> None:
        app = stream_app()
        blocked = asyncio.Event()

        async def send(message: Any) -> None:
            if message["type"] == "http.response.body":
                blocked.set()
                await asyncio.Event().wait()  # a client that doesn't read

        async def receive() -> Any:
            await asyncio.Event().wait()

        scope = {
            "type": "http",
            "method": "GET",
            "path": "/_viewdat/stream",
            "raw_path": b"/_viewdat/stream",
            "query_string": b"channels=order%2F1",
            "root_path": "",
            "headers": [(b"accept", b"text/event-stream")],
        }
        task = asyncio.ensure_future(app.asgi()(scope, receive, send))
        await blocked.wait()
        app.drain_streams()
        await asyncio.wait_for(task, 5)

    run(main())


def test_close_streams_ends_every_connection() -> None:
    async def main() -> None:
        app = stream_app()
        rs = [await connect(app, "order%2F1") for _ in range(3)]
        app.drain_streams()
        for r in rs:
            await asyncio.wait_for(r.ex.done(), 1)
            assert r.ex.ended
        assert app.stream_metrics().connections == 0

    run(main())


def test_close_streams_from_a_callback_on_the_loop_thread_closes_promptly() -> None:
    """What uvicorn's ``handle_exit`` does: a signal handler that runs on the loop's own thread."""

    async def main() -> None:
        app = stream_app()
        rs = [await connect(app, "order%2F1") for _ in range(2)]
        loop = asyncio.get_running_loop()
        app._loop = loop  # recorded on the first request or in lifespan()
        errors: list[BaseException] = []

        def handler() -> None:
            try:
                app.drain_streams()
            except BaseException as e:
                errors.append(e)

        loop.call_soon(handler)
        for r in rs:
            await asyncio.wait_for(r.ex.done(), 1)
            assert r.ex.ended
        assert not errors and app._closing
        assert app.stream_metrics().connections == 0

    run(main())


def test_an_app_can_be_started_again() -> None:
    app = stream_app()

    async def serve_once() -> None:
        async with app.lifespan():
            reader = await connect(app, "order/1")
            await app.publish("order/1", [ops.update("s", props={})])
            assert reader is not None

    run(serve_once())
    run(serve_once())


def test_shutting_down_refuses_new_streams() -> None:
    async def main() -> None:
        app = any_channel_app()
        asgi = app.asgi()
        open_ = await open_stream(asgi)
        async with app.lifespan():
            assert app._loop is asyncio.get_running_loop()
        assert app._closing
        await open_.done()  # closed by the lifespan exit
        ex = await open_stream(asgi)
        await ex.done()
        assert ex.status == 503 and ex.headers["retry-after"] == "1"
        assert _json.loads(ex.body())["error"]["code"] == "shutting_down"
        assert app.stream_metrics().refused == 1

    run(main())


def test_close_cancels_the_initial_task() -> None:
    async def main() -> None:
        app = App(SHOP_CATALOG, mode="production", logger=Lines())
        gate = asyncio.Event()

        @app.channel("*")
        async def authorize(ctx: Any, params: Any) -> bool:
            await gate.wait()
            return True

        ex = await request(app.asgi(), "GET", "/_viewdat/stream", query="channels=a")
        conn = next(iter(app._hub._conns))
        (task,) = conn.tasks
        assert not task.done()
        ex.disconnect()
        await ex.done()
        await asyncio.sleep(0)
        assert task.cancelled()

    run(main())


# ── Per-subscriber expansion ────────────────────────────────────────────────


def status_app(
    backend: MemoryBackend | None = None, lines: Lines | None = None
) -> tuple[App, list[str]]:
    # Hundreds of connections of one user: lift the per-user cap.
    app = stream_app(lines, backend=backend, max_connections_per_user=1000)
    renders: list[str] = []

    @app.section("orderStatus", varies=["locale"])
    async def order_status(ctx: Any, params: dict) -> Any:
        renders.append(ctx.client.locale)
        await asyncio.sleep(0.005)
        return Text(text=f"{ctx.client.locale}: {params['status']}")

    return app, renders


def test_renders_once_per_variant_and_shares_bytes() -> None:
    async def main() -> None:
        app, renders = status_app()
        locales = ["en", "fr", "de"]
        rs = [await connect(app, "order%2F1", Viewdat_Locale=locales[i % 3]) for i in range(300)]
        for r in rs:
            await r.take(2, settle=0)
        await app.publish(
            "order/1", [ops.replace(section("orderStatus", {"status": "shipped"}, id="st"))]
        )
        got = [(await r.take(1, settle=0))[0] for r in rs]
        assert sorted(renders) == ["de", "en", "fr"]
        assert got[1]["ops"][0]["node"] == {
            "type": "Text",
            "id": "st",
            "props": {"text": "fr: shipped"},
        }
        # The same bytes object went to every subscriber of a variant.
        assert rs[0].ex.chunks[-1] is rs[3].ex.chunks[-1]
        m = app.stream_metrics()
        assert (m.renders, m.renders_per_publish.max, m.deliveries) == (3, 3, 1)
        app.drain_streams()

    run(main())


def test_single_flight_across_instances_through_the_backend() -> None:
    async def main() -> None:
        backend = MemoryBackend()
        a, renders_a = status_app(backend)
        b, renders_b = status_app(backend)
        ra = await connect(a, "order%2F1", Viewdat_Locale="en")
        rb = await connect(b, "order%2F1", Viewdat_Locale="en")
        await ra.take(2)
        await rb.take(2)
        await a.publish("order/1", [ops.replace(section("orderStatus", {"status": "x"}, id="st"))])
        assert (await ra.take(1))[0] == (await rb.take(1))[0]
        assert len(renders_a) + len(renders_b) == 1
        calls = 0

        async def compute() -> str:
            nonlocal calls
            calls += 1
            await asyncio.sleep(0.01)
            return "v"

        got = await asyncio.gather(*(backend.expansion("k", compute) for _ in range(10)))
        assert got == ["v"] * 10 and calls == 1
        a.drain_streams()
        b.drain_streams()

    run(main())


_CURRENT: contextvars.ContextVar[str | None] = contextvars.ContextVar("current", default=None)


@pytest.mark.parametrize("mode", ["async", "thread"])
def test_renders_with_the_context_variables_of_the_subscribers_connection(mode: str) -> None:
    async def main() -> None:
        gate = asyncio.Event()

        async def auth(r: Any) -> Any:
            user = r.headers.get("authorization")
            _CURRENT.set(user)
            return user

        app = App(SHOP_CATALOG, mode="production", logger=Lines(), auth=auth)

        @app.channel("held")
        async def held(ctx: Any) -> bool:
            await gate.wait()
            return True

        app.channel("*")(lambda ctx: True)

        def who(ctx: Any) -> Any:
            return Text(text=f"{ctx.user}/{_CURRENT.get()}")

        async def who_async(ctx: Any) -> Any:
            await asyncio.sleep(0)
            return who(ctx)

        app.section("who", varies=["user"])(who if mode == "thread" else who_async)

        @app.event("x.publish")
        async def publish(ctx: Any, args: dict) -> list[Any]:
            assert _CURRENT.get() == "bob"
            await app.publish(args["channel"], [ops.replace(section("who", id="w"))])
            return []

        async def bob_publishes(channel: str) -> None:
            body = {"event": "x.publish", "args": {"channel": channel}}
            assert (
                await app.handle(req("POST", "/", {"authorization": "bob"}, body))
            ).status == 200

        def texts(msgs: list[Any]) -> list[str]:
            return [m["ops"][0]["node"]["props"]["text"] for m in msgs]

        live = [await connect(app, "a", authorization=u) for u in ("alice", "carol")]
        for r in live:
            await r.take(2)
        await bob_publishes("a")
        assert [texts(await r.take(1)) for r in live] == [["alice/alice"], ["carol/carol"]]

        replayed = await connect(app, "a", authorization="dave", last_event_id="a:0")
        assert texts((await replayed.take(2))[1:]) == ["dave/dave"]

        # Published while the connection still waits for another channel's authorization.
        queued = await connect(app, "b,held", authorization="erin")
        await until(lambda: "b" in app._hub._channels)
        await asyncio.sleep(0.01)  # its seq is read
        await bob_publishes("b")
        gate.set()
        assert texts((await queued.take(4))[3:]) == ["erin/erin"]
        app.drain_streams()

    run(main())


def test_expansion_failures_follow_2_2_2() -> None:
    async def main() -> None:
        lines = Lines()
        app = stream_app(lines, mode="development")

        @app.section("broken", varies=[])
        def broken(ctx: Any) -> Any:
            raise RuntimeError("nope")

        r = await connect(app, "order%2F1")
        await r.take(2)
        await app.publish(
            "order/1",
            [
                ops.replace(section("broken", id="a", fallback=Text(id="a", text="-"))),
                ops.replace(section("broken", id="b")),
            ],
        )
        msg = (await r.take(1))[0]
        assert msg["ops"] == [
            {
                "op": "replace",
                "id": "a",
                "node": {"type": "Text", "id": "a", "props": {"text": "-"}},
            }
        ]
        await app.publish("order/1", [ops.replace(section("broken", id="b"))])
        assert (await r.take(1))[0] == {"channel": "order/1", "seq": 2, "ops": []}
        assert any('channel "order/1" seq 1 variant {' in ln for ln in lines)
        app.drain_streams()

    run(main())


@pytest.mark.parametrize("via", ["ref", "ctx.section"])
def test_nested_varies_split_groups_and_widen_later_publishes(via: str) -> None:
    async def main() -> None:
        lines = Lines()
        app = stream_app(lines, mode="development")
        renders: list[str] = []

        @app.section("greeting")
        def greeting(ctx: Any) -> Any:
            renders.append(str(ctx.user))
            return Text(text=f"hi {ctx.user}")

        @app.section("card", varies=["catalog"])
        async def card(ctx: Any) -> Any:
            inner = section("greeting") if via == "ref" else await ctx.section("greeting")
            return Stack(id="card", children=[inner])

        rs = [await connect(app, "order%2F1", Authorization=u) for u in ("u1", "u2", "u1")]
        for r in rs:
            await r.take(2)
        for _n in range(2):
            await app.publish("order/1", [ops.replace(section("card", id="card"))])
            got = [(await r.take(1))[0] for r in rs]
            texts = [m["ops"][0]["node"]["children"][0]["props"]["text"] for m in got]
            assert texts == ["hi u1", "hi u2", "hi u1"]
        assert sorted(renders) == ["u1", "u1", "u2", "u2"]
        assert sum("declares varies" in ln for ln in lines) == 1
        app.drain_streams()

    run(main())


def test_published_root_ops_expand_per_subscriber_and_keep_null() -> None:
    async def main() -> None:
        app, _ = status_app()
        s = await TestClient(app).stream(
            channels=["order/1"], client={"locale": "fr"}, headers={"authorization": "u1"}
        )
        await s.next()
        await app.publish(
            "order/1",
            [ops.root(section("orderStatus", {"status": "ok"}, id="st")), ops.root(None)],
        )
        msg = await s.next()
        assert msg["ops"][0]["op"] == "root"
        assert msg["ops"][0]["node"]["props"]["text"] == "fr: ok"
        assert msg["ops"][1] == {"op": "root", "node": None}
        await s.aclose()

    run(main())


def test_plans_do_not_outlive_their_batches() -> None:
    async def main() -> None:
        backend = MemoryBackend(replay_batches=1, replay_seconds=0)
        app = any_channel_app(backend=backend)
        ex = await open_stream(app.asgi())
        r = SseReader(ex)
        await r.take(2)
        for n in range(5):
            await app.publish("a", [ops.update("s", props={"n": n})])
        await r.take(5)
        gc.collect()
        assert len(app._hub._plans) <= 1
        app.drain_streams()

    run(main())


def test_on_delivered_and_render_warning() -> None:
    async def main() -> None:
        lines = Lines()
        seen: list[Any] = []
        app = stream_app(
            lines,
            mode="development",
            on_delivered=seen.append,
            max_connections_per_user=100,
        )

        @app.section("byLocale", varies=["locale"])
        def by_locale(ctx: Any) -> Any:
            return Text(text=ctx.client.locale)

        locales = [f"{a}{b}" for a in "abcdefgh" for b in "abcdefgh"][:51]
        rs = [await connect(app, "order%2F1", Viewdat_Locale=loc) for loc in locales]
        for r in rs:
            await r.take(2)
        await app.publish("order/1", [ops.replace(section("byLocale", id="t"))])
        for r in rs:
            await r.take(1)
        assert (seen[0].renders, seen[0].variants, seen[0].subscribers) == (51, 51, 51)
        assert any("rendered 51 variants" in ln for ln in lines)
        app.drain_streams()

    run(main())


# ── publish ─────────────────────────────────────────────────────────────────


def test_publish_warns_about_inline_strings_awaits_defers_and_validates() -> None:
    async def main() -> None:
        lines = Lines()
        app = stream_app(lines, mode="development")
        await app.publish("order/1", [ops.replace(Text(id="t", text="Shipped", tone="info"))])
        assert sum("inline nodes" in ln and "Text.text" in ln for ln in lines) == 1
        assert not any("Text.tone" in ln for ln in lines)
        await app.publish("order/1", [ops.update("t", props={"text": "x"})])
        assert sum("inline nodes" in ln for ln in lines) == 1

        async def later() -> Any:
            return section("orderStatus", {"status": "x"})

        await app.publish("order/2", [ops.replace("d", defer("own", Text(text="..."), later))])
        stored = await app.backend.replay("order/2", 0)
        assert stored is not None
        assert _json.loads(stored[0].ops) == [
            {
                "op": "replace",
                "id": "d",
                "node": {"section": "orderStatus", "params": {"status": "x"}, "id": "d"},
            }
        ]
        with pytest.raises(TypeError):
            await app.publish("", [])
        with pytest.raises(TypeError):
            await app.publish("x" * 257, [])
        with pytest.raises(TypeError):
            await app.publish("ok", "nope")  # type: ignore[arg-type]

    run(main())


def test_a_hung_section_holds_its_channel_up_only_so_long(monkeypatch: Any) -> None:
    monkeypatch.setattr("viewdat._expand.CHANNEL_SECTION_TIMEOUT", 0.05)

    async def main() -> None:
        lines = Lines()
        app = stream_app(lines)

        @app.section("hung", varies=[])
        async def hung(ctx: Any, params: dict) -> Any:
            await asyncio.Event().wait()

        r = await connect(app, "order/1")
        await r.take(2)
        await app.publish(
            "order/1",
            [ops.replace(section("hung", {}, id="h")), ops.update("s", props={"n": 1})],
        )
        await app.publish("order/1", [ops.update("s", props={"n": 2})])
        update = {"op": "update", "id": "s"}
        assert [m["ops"][-1] for m in await r.take(2)] == [
            {**update, "props": {"n": 1}},
            {**update, "props": {"n": 2}},
        ]
        app.drain_streams()

    run(main())


def test_publish_threadsafe() -> None:
    async def main() -> None:
        app = any_channel_app()
        with pytest.raises(RuntimeError, match="no running event loop"):
            app.publish_threadsafe("a", [])
        async with app.lifespan():
            with pytest.raises(RuntimeError, match="event loop's thread"):
                app.publish_threadsafe("a", [])
            seq = await asyncio.to_thread(
                lambda: app.publish_threadsafe("a", [ops.update("s", props={})]).result(2)
            )
            assert seq == 1

    run(main())


def test_publish_threadsafe_after_the_loop_changes() -> None:
    app = App(SHOP_CATALOG, mode="production", logger=Lines())
    app.route("/s").view(lambda ctx: doc())

    async def serve() -> int:
        await app.handle(req("GET", "/s"))
        return await asyncio.to_thread(
            lambda: app.publish_threadsafe("a", [ops.update("x", props={"n": 1})]).result(2)
        )

    assert run(serve()) == 1
    assert run(serve()) == 2


# ── The stream test helper ──────────────────────────────────────────────────


def test_test_stream_helper() -> None:
    async def main() -> None:
        app, _ = status_app()
        s = await TestClient(app).stream(
            channels=["order/1"], client={"locale": "fr"}, headers={"authorization": "u1"}
        )
        assert await s.next() == {"channel": "order/1", "seq": 0, "ops": []}
        await app.publish(
            "order/1", [ops.replace(section("orderStatus", {"status": "ok"}, id="st"))]
        )
        msg = await s.next()
        assert msg["ops"][0]["node"]["props"]["text"] == "fr: ok"
        await s.aclose()
        assert app.stream_metrics().connections == 0
        with pytest.raises(EOFError):
            await s.next()

    run(main())
