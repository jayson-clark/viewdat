"""The default transport, against a real server."""

from __future__ import annotations

import asyncio
import time
from typing import Any

import pytest

from viewdat._remote.transport import _pool
from viewdat.remote import default_transport


@pytest.mark.anyio
async def test_the_default_transport_answers_every_status() -> None:
    import threading
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

    class Handler(BaseHTTPRequestHandler):
        def do_POST(self) -> None:
            n = int(self.headers["content-length"])
            data = self.rfile.read(n)
            if self.path == "/silent":
                time.sleep(3)
                return
            if self.path == "/drip-headers":
                self.wfile.write(b"HTTP/1.1 200 OK\r\nX-Slow: ")
                for _ in range(60):
                    self.wfile.write(b"a")
                    time.sleep(0.05)
                return
            if self.path == "/drip":
                self.send_response(200)
                self.end_headers()
                for _ in range(100):
                    self.wfile.write(b" ")
                    time.sleep(0.05)
                return
            if self.path == "/short":
                self.send_response(200)
                self.send_header("Content-Length", "10")
                self.end_headers()
                self.wfile.write(b"{}")
                return
            status = 200 if self.path == "/ok" else 409
            self.send_response(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("X-Got", self.headers["x-in"])
            self.end_headers()
            self.wfile.write(data)

        def log_message(self, format: str, *args: Any) -> None:
            pass

    server_ = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server_.serve_forever, daemon=True).start()
    try:
        send = default_transport(5)
        base = f"http://127.0.0.1:{server_.server_address[1]}"
        ok = await send("POST", f"{base}/ok", {"X-In": "a"}, b'{"x":1}')
        assert (ok.status, ok.headers["x-got"], ok.body) == (200, "a", b'{"x":1}')
        no = await send("POST", f"{base}/no", {"X-In": "b"}, b"{}")
        assert (no.status, no.headers["x-got"], no.body) == (409, "b", b"{}")
        with pytest.raises(ValueError, match="cut off"):
            await send("POST", f"{base}/short", {}, b"{}")
        # Giving up (the timeout, or the caller's) also frees the thread, whatever the server drips.
        for path in ("/drip", "/drip-headers", "/silent"):
            started = time.monotonic()
            with pytest.raises(TimeoutError):
                await default_transport(0.2)("POST", f"{base}{path}", {}, b"{}")
            with pytest.raises(TimeoutError):
                async with asyncio.timeout(0.2):
                    await default_transport(30)("POST", f"{base}{path}", {}, b"{}")
            assert time.monotonic() - started < 2
        together = threading.Barrier(16)  # passed only if all 16 threads are free
        pool = _pool(f"127.0.0.1:{server_.server_address[1]}")
        for f in [pool.submit(together.wait, 1) for _ in range(16)]:
            f.result()
    finally:
        server_.shutdown()
        server_.server_close()


@pytest.mark.anyio
async def test_the_default_transport_doesnt_follow_redirects() -> None:
    import threading
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

    hits: list[str] = []

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            hits.append(self.path)
            self.send_response(302 if self.path == "/from" else 200)
            self.send_header("Location", "/to")
            self.send_header("Content-Length", "2")
            self.end_headers()
            self.wfile.write(b"{}")

        def log_message(self, format: str, *args: Any) -> None:
            pass

    server_ = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server_.serve_forever, daemon=True).start()
    try:
        base = f"http://127.0.0.1:{server_.server_address[1]}"
        res = await default_transport(5)("GET", f"{base}/from", {"Authorization": "x"}, None)
        assert (res.status, res.headers["location"], hits) == (302, "/to", ["/from"])
    finally:
        server_.shutdown()
        server_.server_close()
