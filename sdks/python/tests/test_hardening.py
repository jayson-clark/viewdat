"""Production hardening: error messages, identity, type
hints, threads, stream limits, retention, shutdown, and the ASGI adapter's edge cases."""

from __future__ import annotations

import asyncio
import gc
import threading
import uuid
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

import orjson
import pytest
from asgi_driver import SseReader, request
from conftest import SHOP_CATALOG, Lines
from pydantic import BaseModel
from shop_components import Text

from viewdat import (
    App,
    Document,
    MemoryBackend,
    Request,
    StreamOptions,
    ViewdatError,
    defer,
    ops,
)
from viewdat._app import IdentityError, default_identity
from viewdat.testing import TestClient

if TYPE_CHECKING:
    from viewdat import Context  # only for annotations: never resolved at runtime


def run(coro: Any) -> Any:
    return asyncio.run(coro)


def doc(text: str = "hi") -> Document:
    return Document(root=Text(id="t", text=text))


def get(path: str, **headers: str) -> Request:
    return Request("GET", path, headers={"viewdat-protocol": "1.0", **headers})


# ── No 5xx messages in production ───────────────────────────────────────


@pytest.mark.parametrize("mode", ["production", "development"])
def test_5xx_messages_only_in_development(mode: str) -> None:
    lines = Lines()
    app = App(SHOP_CATALOG, mode=mode, logger=lines)  # type: ignore[arg-type]

    def boom(ctx: Any) -> Any:
        raise RuntimeError("password=hunter2 at db.internal:5432")

    app.route("/boom").view(boom)
    app.section("bad")(lambda ctx: (_ for _ in ()).throw(RuntimeError("secret")))
    app.route("/sec").view(lambda ctx: Document(root={"section": "bad"}))
    app.route("/teapot").view(
        lambda ctx: (_ for _ in ()).throw(ViewdatError("t", "short", status=418))
    )
    app.route("/503").view(
        lambda ctx: (_ for _ in ()).throw(ViewdatError("down", "x=1", status=503))
    )
    for path, status in [("/boom", 500), ("/teapot", 418), ("/503", 503)]:
        r = run(app.handle(get(path)))
        err = orjson.loads(r.body)["error"]
        assert r.status == status
        assert ("message" in err) == (mode == "development" or status < 500), (path, err)
    # The text is logged, with method and path.
    assert any("GET /boom" in ln and "hunter2" in ln for ln in lines)
    if mode == "development":
        r = run(app.handle(get("/sec")))
        assert r.status == 500 and "message" in orjson.loads(r.body)["error"]


def test_event_failures_are_logged_with_the_event_name() -> None:
    lines = Lines()
    app = App(SHOP_CATALOG, mode="production", logger=lines)
    app.route("/").event("x.go")(lambda ctx: (_ for _ in ()).throw(RuntimeError("db down")))
    req = Request(
        "POST",
        "/",
        headers={"viewdat-protocol": "1.0", "content-type": "application/json"},
        body=b'{"event":"x.go"}',
    )
    r = run(app.handle(req))
    assert r.status == 500 and orjson.loads(r.body) == {"error": {"code": "internal"}}
    assert any('POST / (event "x.go")' in ln and "db down" in ln for ln in lines)


# ── Identity ────────────────────────────────────────────────────────────


@dataclass
class WithId:
    id: Any


@dataclass
class NoId:
    name: str


def test_default_identity() -> None:
    u = uuid.uuid4()
    assert default_identity(WithId("u1")) == "u1"
    assert default_identity(WithId(5)) == "5"
    assert default_identity(WithId(u)) == str(u)
    assert default_identity({"sub": "auth0|x", "iat": 1}) == "auth0|x"
    assert default_identity({"id": 7, "sub": "s"}) == "7"
    assert default_identity("alice") == "alice" and default_identity(42) == "42"
    for bad in [NoId("x"), {"iat": 1}, WithId(True), WithId({"x": 1}), 1.5, object()]:
        with pytest.raises(IdentityError, match="identity"):
            default_identity(bad)


def test_unidentifiable_user_is_a_500_configuration_error_in_every_mode() -> None:
    for mode in ("production", "development"):
        lines = Lines()
        app = App(SHOP_CATALOG, mode=mode, logger=lines, auth=lambda r: NoId("x"))  # type: ignore[arg-type]
        app.route("/s").view(lambda ctx: doc(), version=lambda ctx: "v1")
        r = run(app.handle(get("/s")))
        assert r.status == 500 and orjson.loads(r.body)["error"]["code"] == "internal"
        assert any("App(identity=" in ln for ln in lines)


def test_identity_option_and_etags_never_use_str_of_the_user() -> None:
    def app_with(identity: Any) -> App:
        app = App(
            SHOP_CATALOG,
            mode="production",
            logger=Lines(),
            auth=lambda r: NoId(r.headers.get("authorization", "")),
            identity=identity,
        )
        app.route("/s").view(lambda ctx: doc(), version=lambda ctx: "v1")
        return app

    app = app_with(lambda u: u.name)
    a = run(app.handle(get("/s", authorization="a"))).header("etag")
    a2 = run(app.handle(get("/s", authorization="a"))).header("etag")
    b = run(app.handle(get("/s", authorization="b"))).header("etag")
    assert a == a2 and a != b
    bad = app_with(lambda u: u)
    assert run(bad.handle(get("/s"))).status == 500


# ── Type hints that don't resolve ──────────────────────────────────────


def test_unresolvable_args_annotation_raises_at_registration() -> None:
    class Local(BaseModel):  # not visible to the module's globals
        sku: str

    app = App(SHOP_CATALOG, mode="production", logger=Lines())

    ns: dict[str, Any] = {}
    exec(  # a string annotation naming a type nobody can find
        "def handler(ctx, args: 'Missing'):\n    return []\n", ns
    )
    with pytest.raises(TypeError, match='event "x.go": the type annotation of "args"'):
        app.route("/").event("x.go")(ns["handler"])
    with pytest.raises(TypeError, match='section "s"'):
        app.section("s")(ns["handler"])

    def view(ctx: Context) -> Any:
        return doc()

    app.route("/s").view(view)
    assert asyncio.run(TestClient(app).view("/s")).status == 200


# ── Sync auth and dedupe stores in a thread ───────────────────────────


@pytest.mark.parametrize("mode", ["thread", "inline"])
def test_sync_auth_and_dedupe_run_in_a_thread(mode: str) -> None:
    seen: list[str] = []
    main_thread = threading.get_ident()

    def where() -> str:
        return "loop" if threading.get_ident() == main_thread else "thread"

    def auth(req: Any) -> str:
        seen.append(f"auth:{where()}")
        return "u1"

    class Store:
        def get(self, idempotency_key: str, ctx: Any) -> Any:
            seen.append(f"get:{where()}")
            return None

        def set(self, idempotency_key: str, ctx: Any, body: bytes) -> None:
            seen.append(f"set:{where()}")

    app = App(
        SHOP_CATALOG,
        mode="production",
        logger=Lines(),
        auth=auth,
        dedupe=Store(),
        sync_handlers=mode,  # type: ignore[arg-type]
    )

    async def go(ctx: Any) -> list[Any]:
        return []

    app.route("/").event("x.go")(go)
    req = Request(
        "POST",
        "/",
        headers={
            "viewdat-protocol": "1.0",
            "content-type": "application/json",
            "viewdat-idempotency-key": "e1",
        },
        body=b'{"event":"x.go"}',
    )
    assert run(app.handle(req)).status == 200
    want = "thread" if mode == "thread" else "loop"
    assert seen == [f"auth:{want}", f"get:{want}", f"set:{want}"]


# ── Stream limits ───────────────────────────────────────────────────────


def limits_app(**opts: Any) -> App:
    app = App(
        SHOP_CATALOG,
        mode="production",
        logger=Lines(),
        auth=lambda r: r.headers.get("authorization") or None,
        stream=StreamOptions(**opts),
        sync_handlers="inline",
    )
    app.channel("*")(lambda ctx, params: True)
    return app


async def open_stream(asgi: Any, **h: str) -> Any:
    return await request(
        asgi,
        "GET",
        "/_viewdat/stream",
        query="channels=a",
        headers={"accept": "text/event-stream", **h},
    )


def test_connections_per_user_and_per_process() -> None:
    async def main() -> None:
        app = limits_app(max_connections_per_user=2, max_connections=4)
        asgi = app.asgi()
        a = [await open_stream(asgi, authorization="alice") for _ in range(2)]
        assert all(e.status == 200 for e in a)
        third = await open_stream(asgi, authorization="alice")
        await third.done()
        assert third.status == 429
        assert orjson.loads(third.body())["error"]["code"] == "too_many_connections"
        # Anonymous connections count only toward the process cap.
        anon = [await open_stream(asgi) for _ in range(2)]
        assert all(e.status == 200 for e in anon)
        over = await open_stream(asgi, authorization="bob")
        await over.done()
        assert over.status == 503 and over.headers["retry-after"] == "5"
        assert orjson.loads(over.body())["error"]["code"] == "overloaded"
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
        app = limits_app(max_connection_age=0.05)
        ex = await open_stream(app.asgi(), authorization="alice")
        async with asyncio.timeout(5):
            await ex.done()  # ended by the server: the client reconnects and re-authorizes
        m = app.stream_metrics()
        assert ex.ended and m.connections == 0 and m.age_closed == 1

    run(main())


def test_shutting_down_refuses_new_streams() -> None:
    async def main() -> None:
        app = limits_app()
        asgi = app.asgi()
        open_ = await open_stream(asgi)
        async with app.lifespan():
            assert app._loop is asyncio.get_running_loop()
        assert app._closing
        await open_.done()  # closed by the lifespan exit
        ex = await open_stream(asgi)
        await ex.done()
        assert ex.status == 503 and ex.headers["retry-after"] == "1"
        assert orjson.loads(ex.body())["error"]["code"] == "shutting_down"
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


# ── MemoryBackend retention; plan cache lifetime ───────────────────────


class Clock:
    def __init__(self) -> None:
        self.t = 1000.0

    def __call__(self) -> float:
        return self.t


def test_memory_backend_forgets_idle_channels() -> None:
    async def main() -> None:
        clock = Clock()
        b = MemoryBackend(clock=clock, wall_clock=lambda: 1_700_000_000.0, seq_max=2)
        # Listened to but never published: gone at once.
        un = await b.listen("never", lambda batch: None)
        un()
        assert b.stats()["channels"] == 0 and b.stats()["seqs"] == 0
        # Published without listeners: batches kept for the window, then only the seq.
        for _ in range(3):
            await b.publish("idle", "[]")
        b.sweep()
        assert b.stats()["retained"] == 3
        clock.t += 121
        b.sweep()
        assert b.stats() | {} == {**b.stats(), "channels": 0, "seqs": 1, "retained": 0}
        assert await b.seq("idle") == 3 and await b.replay("idle", 1) is None
        assert await b.publish("idle", "[]") == 4  # seq kept across eviction of the log
        # Never seen: 0 while nothing has been forgotten.
        assert await b.seq("new") == 0
        # Overflow the seq LRU: unknown channels then start at the Unix time in ms.
        for ch in ("x", "y", "z"):
            await b.publish(ch, "[]")
        clock.t += 121
        b.sweep()
        assert b.stats()["seqs"] == 2
        start = 1_700_000_000_000
        assert await b.seq("x") == start  # forgotten: a gap for any client holding seq 1
        assert await b.seq("brand-new") == start
        assert await b.publish("x", "[]") == start + 1

    run(main())


def test_listened_channels_keep_the_last_batches() -> None:
    async def main() -> None:
        clock = Clock()
        b = MemoryBackend(clock=clock, replay_batches=2)
        un = await b.listen("c", lambda batch: None)
        for _ in range(5):
            await b.publish("c", "[]")
        clock.t += 500
        b.sweep()
        assert b.stats()["retained"] == 5  # younger than replay_seconds at publish time
        await b.publish("c", "[]")
        assert b.stats()["retained"] == 2  # the last two survive while listened to
        un()
        clock.t += 500
        b.sweep()
        assert b.stats()["channels"] == 0 and b.stats()["seqs"] == 1

    run(main())


def test_plans_do_not_outlive_their_batches() -> None:
    async def main() -> None:
        backend = MemoryBackend(replay_batches=1, replay_seconds=0)
        app = limits_app(backend=backend)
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


# ── Defer placeholder ids ───────────────────────────────────────────────


def test_defer_rejects_a_placeholder_with_another_id() -> None:
    with pytest.raises(ValueError, match='the placeholder has the id "other"'):
        defer("recs", Text(id="other", text="..."), lambda: Text(text="x"))
    defer("recs", Text(id="recs", text="..."), lambda: Text(text="x"))
    defer("recs", Text(text="..."), lambda: Text(text="x"))


# ── Headers, ASGI edge cases, helpers ──────────────────────────────────


def test_bounded_digits_in_version_headers() -> None:
    app = App(SHOP_CATALOG, mode="production", logger=Lines())
    app.route("/").view(lambda ctx: doc())
    for h in [
        {"viewdat-catalog": "shop@" + "9" * 5000},
        {"viewdat-protocol": "1" * 5000 + ".0"},
        {"viewdat-catalog": "shop@1234567890"},
    ]:
        r = run(app.handle(Request("GET", "/", headers=h)))
        assert r.status == 400, h


def test_no_content_length_on_head_or_304_and_websocket_is_closed() -> None:
    async def main() -> None:
        app = App(SHOP_CATALOG, mode="production", logger=Lines())
        app.route("/").view(lambda ctx: doc())
        asgi = app.asgi()
        ex = await request(asgi, "GET", "/")
        await ex.done()
        assert "content-length" in ex.headers
        etag = ex.headers["etag"]
        head = await request(asgi, "HEAD", "/")
        await head.done()
        assert head.status == 200 and "content-length" not in head.headers and not head.chunks
        nm = await request(asgi, "GET", "/", headers={"if-none-match": etag})
        await nm.done()
        assert nm.status == 304 and "content-length" not in nm.headers

        sent: list[Any] = []

        async def receive() -> Any:
            return {"type": "websocket.connect"}

        async def send(msg: Any) -> None:
            sent.append(msg)

        await asgi({"type": "websocket", "path": "/"}, receive, send)
        assert sent == [{"type": "websocket.close", "code": 1008}]

    run(main())


def test_mid_body_disconnect_never_reaches_the_handler() -> None:
    async def main() -> None:
        app = App(SHOP_CATALOG, mode="production", logger=Lines())
        calls: list[Any] = []
        app.route("/").event("x.go")(lambda ctx: calls.append(1) or [])
        msgs = iter(
            [
                {"type": "http.request", "body": b'{"event":', "more_body": True},
                {"type": "http.disconnect"},
            ]
        )
        sent: list[Any] = []

        async def receive() -> Any:
            return next(msgs)

        async def send(msg: Any) -> None:
            sent.append(msg)

        scope = {
            "type": "http",
            "method": "POST",
            "path": "/",
            "query_string": b"",
            "headers": [(b"content-type", b"application/json"), (b"viewdat-protocol", b"1.0")],
        }
        await app.asgi()(scope, receive, send)
        assert sent[0]["status"] == 400 and not calls

    run(main())


def test_payload_too_large_message() -> None:
    app = App(SHOP_CATALOG, mode="production", logger=Lines(), max_body_bytes=10)
    req = Request(
        "POST",
        "/",
        headers={"viewdat-protocol": "1.0", "content-type": "application/json"},
        body=b"x" * 20,
    )
    r = run(app.handle(req))
    assert r.status == 413
    assert orjson.loads(r.body)["error"]["message"] == "request bodies are limited to 10 bytes"


def test_validators_are_cached_on_the_catalog() -> None:
    pytest.importorskip("jsonschema")
    app = App(SHOP_CATALOG, mode="development", logger=Lines())
    app.route("/").view(lambda ctx: doc())
    assert asyncio.run(TestClient(app).view("/")).status == 200
    assert app.info._validators  # held by the catalog, gone with it


def test_publish_threadsafe() -> None:
    async def main() -> None:
        app = limits_app()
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


# ── identity edge cases, eager identity, label, channel caps, loops ──


def test_default_identity_edge_cases() -> None:
    u = uuid.uuid4()
    # A non-scalar, boolean, or empty `id` falls through to `sub`, and only then raises.
    assert default_identity({"id": {"x": 1}, "sub": "s"}) == "s"
    assert default_identity({"id": True, "sub": "s"}) == "s"
    assert default_identity({"id": "", "sub": "s"}) == "s"
    assert default_identity({"id": 1.5, "sub": 9}) == "9"
    assert default_identity({"id": u}) == str(u)
    # Safe integers only: |v| < 2**53.
    assert default_identity({"id": 2**53 - 1}) == str(2**53 - 1)
    for bad in [
        {"id": ""},
        {"id": "", "sub": ""},
        {"id": True},
        {"id": 2**53},
        {"id": -(2**53)},
        {"id": 10**5000},  # str() of this would raise ValueError
        "",
        10**5000,
    ]:
        with pytest.raises(IdentityError):
            default_identity(bad)


def test_identity_option_must_return_a_non_empty_string() -> None:
    for bad in ["", 5, None, b"x", uuid.uuid4()]:
        app = App(
            SHOP_CATALOG,
            mode="production",
            logger=Lines(),
            auth=lambda r: "u",
            identity=lambda u, b=bad: b,
        )  # type: ignore[misc]
        app.route("/s").view(lambda ctx: (ctx.identity, doc())[1])  # identity is lazy
        assert run(app.handle(get("/s"))).status == 500, bad
    ok = App(
        SHOP_CATALOG, mode="production", logger=Lines(), auth=lambda r: "u", identity=lambda u: "k"
    )
    ok.route("/s").view(lambda ctx: doc())
    assert run(ok.handle(get("/s"))).status == 200


def test_identity_is_computed_once_per_request_for_every_kind() -> None:
    calls: list[Any] = []

    def identity(user: Any) -> str:
        calls.append(user)
        return user.name

    app = App(
        SHOP_CATALOG,
        mode="production",
        logger=Lines(),
        auth=lambda r: NoId("a") if r.headers.get("authorization") else None,
        identity=identity,
    )
    app.route("/s").view(lambda ctx: Document(root={"section": "sec"}), version=lambda ctx: "v1")
    app.section("sec")(lambda ctx: Text(id="t", text="x"))
    app.route("/s").event("x.go")(lambda ctx: [])
    run(app.handle(get("/s", authorization="1")))
    assert len(calls) == 1  # view + etag + section: once
    post = Request(
        "POST",
        "/s",
        headers={
            "viewdat-protocol": "1.0",
            "content-type": "application/json",
            "authorization": "1",
        },
        body=b'{"event":"x.go"}',
    )
    assert run(app.handle(post)).status == 200
    assert len(calls) == 1  # lazy: the event handler never read ctx.identity
    run(app.handle(get("/s")))  # anonymous: the option isn't asked
    assert len(calls) == 1


@pytest.mark.parametrize("kind", ["view", "event", "section-event"])
def test_unidentifiable_user_fails_every_request_kind(kind: str) -> None:
    lines = Lines()
    app = App(SHOP_CATALOG, mode="production", logger=lines, auth=lambda r: NoId("x"))
    # Identity is lazy: it fails where a handler (or etag, dedupe, cache key) reads it.
    app.route("/s").view(lambda ctx: (ctx.identity, doc())[1])
    app.route("/s").event("x.go")(lambda ctx: [ctx.identity] and [])
    app.section("sec")(lambda ctx: Text(id="t", text=ctx.identity))
    if kind == "view":
        r = run(app.handle(get("/s")))
    else:
        body = b'{"event":"x.go"}' if kind == "event" else b'{"event":"x.go","sectionId":"sec"}'
        r = run(
            app.handle(
                Request(
                    "POST",
                    "/s",
                    headers={"viewdat-protocol": "1.0", "content-type": "application/json"},
                    body=body,
                )
            )
        )
    assert r.status == 500 and orjson.loads(r.body) == {"error": {"code": "internal"}}
    assert any("App(identity=" in ln for ln in lines)


def test_no_auth_hook_or_no_user_is_anonymous() -> None:
    plain = App(SHOP_CATALOG, mode="production", logger=Lines())
    plain.route("/s").view(lambda ctx: doc())
    assert run(plain.handle(get("/s"))).status == 200
    anon = App(SHOP_CATALOG, mode="production", logger=Lines(), auth=lambda r: None)
    anon.route("/s").view(lambda ctx: doc(), version=lambda ctx: "v")
    assert run(anon.handle(get("/s"))).status == 200
    assert plain.identity_of(None) == ""


def test_5xx_log_names_the_section_of_an_event() -> None:
    lines = Lines()
    app = App(SHOP_CATALOG, mode="production", logger=lines)
    app.route("/").event("x.go")(lambda ctx: (_ for _ in ()).throw(RuntimeError("db down")))
    req = Request(
        "POST",
        "/",
        headers={"viewdat-protocol": "1.0", "content-type": "application/json"},
        body=b'{"event":"x.go","sectionId":"cart"}',
    )
    assert run(app.handle(req)).status == 500
    assert any('(event "x.go" section "cart")' in ln and "db down" in ln for ln in lines)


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


def test_memory_backend_sweep_survives_a_new_event_loop() -> None:
    backend = MemoryBackend(sweep_interval=0.02, replay_seconds=0.0, replay_batches=0)

    async def first() -> None:
        await backend.publish("a", "[]")  # arms the sweeper on this loop, which then closes

    async def second() -> None:
        await backend.publish("b", "[]")
        await asyncio.sleep(0.15)
        assert not backend._logs  # idle channels were swept on the new loop

    run(first())
    run(second())


def test_publish_threadsafe_after_the_loop_changes() -> None:
    app = App(SHOP_CATALOG, mode="production", logger=Lines())
    app.route("/s").view(lambda ctx: doc())

    async def serve() -> int:
        await app.handle(get("/s"))
        return await asyncio.to_thread(
            lambda: app.publish_threadsafe("a", [ops.update("x", props={"n": 1})]).result(2)
        )

    assert run(serve()) == 1
    assert run(serve()) == 2
