"""The default transport, against a real server."""

from __future__ import annotations

import asyncio
import time
from typing import Any

import pytest

from viewdat._remote.transport import _pool, encoded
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


@pytest.mark.parametrize(
    ("url", "sent"),
    [
        ("http://h/a%20b/%zz?q=%C3%A9&r=a+b", "http://h/a%20b/%zz?q=%C3%A9&r=a+b"),
        ("http://h/café x?q=é 🍵", "http://h/caf%C3%A9%20x?q=%C3%A9%20%F0%9F%8D%B5"),
        ("http://h:80/a\"'<>^`{}|[]~", "http://h:80/a%22'%3C%3E%5E%60%7B%7D|[]~"),
        ("http://h?a\"'<>^`{}|[]~?", "http://h?a%22%27%3C%3E^`{}|[]~?"),
        ("https://café.test/ é", "https://café.test/%20%C3%A9"),
    ],
)
def test_encodes_a_url_as_fetch_does(url: str, sent: str) -> None:
    assert encoded(url) == sent


@pytest.mark.anyio
async def test_the_default_transport_sends_paths_with_spaces_and_non_ascii_characters() -> None:
    lines: list[bytes] = []

    async def serve(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        lines.append(await reader.readline())
        await reader.readuntil(b"\r\n\r\n")
        writer.write(b"HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n")
        writer.close()

    async with await asyncio.start_server(serve, "127.0.0.1", 0) as server:
        port = server.sockets[0].getsockname()[1]
        url = f"http://127.0.0.1:{port}/café/a b%2Fc?q=ü"
        assert (await default_transport(5)("GET", url, {}, None)).status == 204
    assert lines == [b"GET /caf%C3%A9/a%20b%2Fc?q=%C3%BC HTTP/1.1\r\n"]
