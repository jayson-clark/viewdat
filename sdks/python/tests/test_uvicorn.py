"""The ASGI adapter under a real uvicorn server, over real sockets: a FastAPI mount with
``lifespan=app.lifespan``, graceful shutdown with an open stream, and a slow client dropped
without the server waiting for it."""

from __future__ import annotations

import http.client
import socket
import threading
import time
from collections.abc import Callable, Iterator
from typing import Any

import orjson
import pytest
from conftest import SHOP_CATALOG, Lines
from shop_components import Text

from viewdat import App, Document, StreamOptions, ops

uvicorn = pytest.importorskip("uvicorn")
fastapi = pytest.importorskip("fastapi")


def make_app(**stream: Any) -> App:
    app = App(
        SHOP_CATALOG,
        mode="production",
        logger=Lines(),
        stream=StreamOptions(**stream),
    )
    app.route("/").view(lambda ctx: Document(root=Text(id="t", text="hello")))
    app.channel("*")(lambda ctx, params: True)
    return app


class Running:
    def __init__(self, app: App) -> None:
        api = fastapi.FastAPI(lifespan=app.lifespan)
        api.mount("/ui", app.asgi())
        config = uvicorn.Config(api, host="127.0.0.1", port=0, log_level="critical", lifespan="on")
        self.app = app
        self.server = uvicorn.Server(config)
        self.thread = threading.Thread(target=self.server.run, daemon=True)
        self.thread.start()
        deadline = time.monotonic() + 10
        while not self.server.started:
            assert time.monotonic() < deadline, "uvicorn didn't start"
            time.sleep(0.01)
        self.port: int = self.server.servers[0].sockets[0].getsockname()[1]

    def get(self, path: str, **headers: str) -> tuple[int, bytes]:
        c = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5)
        c.request("GET", path, headers={"Viewdat-Protocol": "1.0", **headers})
        r = c.getresponse()
        out = r.status, r.read()
        c.close()
        return out

    def stream(self, channels: str, rcvbuf: int | None = None) -> socket.socket:
        s = socket.socket()
        if rcvbuf is not None:
            s.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, rcvbuf)
        s.settimeout(5)
        s.connect(("127.0.0.1", self.port))
        s.sendall(
            f"GET /ui/_viewdat/stream?channels={channels} HTTP/1.1\r\nHost: x\r\n"
            "Accept: text/event-stream\r\n\r\n".encode()
        )
        return s

    def stop(self) -> None:
        self.server.should_exit = True
        self.thread.join(10)


@pytest.fixture
def running() -> Iterator[Callable[..., Running]]:
    servers: list[Running] = []

    def start(app: App) -> Running:
        r = Running(app)
        servers.append(r)
        return r

    yield start
    for r in servers:
        if r.thread.is_alive():
            r.stop()


def read_until(s: socket.socket, needle: bytes) -> bytes:
    buf = b""
    while needle not in buf:
        chunk = s.recv(65536)
        assert chunk, f"EOF before {needle!r}: {buf!r}"
        buf += chunk
    return buf


def read_to_eof(s: socket.socket, timeout: float = 5.0) -> bytes:
    s.settimeout(timeout)
    buf = b""
    while chunk := s.recv(65536):
        buf += chunk
    return buf


def test_views_streams_and_graceful_shutdown(running: Callable[..., Running]) -> None:
    app = make_app()
    srv = running(app)
    status, body = srv.get("/ui/")
    assert status == 200 and orjson.loads(body)["root"]["props"]["text"] == "hello"
    s = srv.stream("orders")
    read_until(s, b'"seq":0')
    assert app.publish_threadsafe("orders", [ops.update("x", props={"n": 1})]).result(5) == 1
    read_until(s, b'"n":1')
    # The shutdown recipe: close streams when the signal arrives (any thread), then stop the server.
    app.drain_streams()
    # The chunked body ends cleanly (keep-alive may hold the socket itself open).
    read_until(s, b"0\r\n\r\n")
    status, body = srv.get("/ui/_viewdat/stream?channels=orders", Accept="text/event-stream")
    assert status == 503 and orjson.loads(body)["error"]["code"] == "shutting_down"
    started = time.monotonic()
    srv.stop()
    assert not srv.thread.is_alive() and time.monotonic() - started < 5


def test_lifespan_exit_closes_open_streams(running: Callable[..., Running]) -> None:
    app = make_app()
    srv = running(app)
    s = srv.stream("orders")
    read_until(s, b'"seq":0')
    # Without the recipe, uvicorn waits for open responses before lifespan shutdown; with a
    # graceful-shutdown timeout it gets there and the lifespan closes the streams.
    srv.server.config.timeout_graceful_shutdown = 0.5
    srv.stop()
    assert not srv.thread.is_alive()
    assert app._closing
    s.close()


def test_a_slow_client_is_dropped_over_a_real_socket(running: Callable[..., Running]) -> None:
    app = make_app(max_buffered_bytes=64 * 1024)
    srv = running(app)
    s = srv.stream("feed", rcvbuf=4096)
    read_until(s, b'"seq":0')
    # The client stops reading; the server's send blocks once the socket buffers fill.
    big = "x" * 16_000
    deadline = time.monotonic() + 20
    n = 0
    while app.stream_metrics().slow_closed == 0:
        assert time.monotonic() < deadline, "the slow client was never closed"
        app.publish_threadsafe("feed", [ops.update("x", props={"n": n, "pad": big})]).result(5)
        n += 1
    m = app.stream_metrics()
    assert m.slow_closed == 1 and m.connections == 0
    # The server drops the connection: what was already in the socket buffers drains, then EOF.
    read_to_eof(s, timeout=10)
    s.close()
    status, _ = srv.get("/ui/")
    assert status == 200  # still serving
