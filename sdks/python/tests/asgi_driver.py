"""An in-memory ASGI driver that streams: each response chunk is available as soon as the app
sends it (httpx's ASGITransport buffers the whole body), and the client can disconnect."""

from __future__ import annotations

import asyncio
import time
import zlib
from collections.abc import Mapping
from typing import Any

from viewdat import _json


class Exchange:
    """One request in flight: status, headers, and the body chunks as they arrive."""

    def __init__(self) -> None:
        self.status = 0
        self.headers: dict[str, str] = {}
        self.chunks: list[bytes] = []
        self.times: list[float] = []
        self.ended = False
        self._started = asyncio.get_running_loop().create_future()
        self._changed: asyncio.Future[None] | None = None
        self._disconnect = asyncio.Event()
        self.task: asyncio.Task[None] | None = None

    # ASGI side
    async def receive(self, body: bytes) -> Any:
        if body is not None and not getattr(self, "_sent_body", False):
            self._sent_body = True
            return {"type": "http.request", "body": body, "more_body": False}
        await self._disconnect.wait()
        return {"type": "http.disconnect"}

    async def send(self, msg: Mapping[str, Any]) -> None:
        if msg["type"] == "http.response.start":
            self.status = msg["status"]
            self.headers = {k.decode(): v.decode() for k, v in msg["headers"]}
            self._started.set_result(None)
            return
        body = msg.get("body") or b""
        if body:
            self.chunks.append(body)
            self.times.append(time.perf_counter())
        if not msg.get("more_body"):
            self.ended = True
        self._notify()

    def _notify(self) -> None:
        w = self._changed
        if w is not None and not w.done():
            w.set_result(None)
        self._changed = None

    # client side
    async def started(self) -> None:
        await self._started

    async def changed(self, timeout: float) -> bool:
        """Waits until more of the body arrives (False on timeout or end)."""
        if self.ended:
            return False
        self._changed = asyncio.get_running_loop().create_future()
        try:
            async with asyncio.timeout(timeout):
                await self._changed
            return True
        except TimeoutError:
            return False

    def body(self) -> bytes:
        raw = b"".join(self.chunks)
        if self.headers.get("content-encoding") == "gzip":
            return zlib.decompressobj(31).decompress(raw)
        return raw

    def disconnect(self) -> None:
        self._disconnect.set()

    async def done(self) -> None:
        if self.task is not None:
            await self.task


async def request(
    asgi: Any,
    method: str,
    path: str,
    *,
    query: str = "",
    headers: Mapping[str, str] | None = None,
    body: bytes = b"",
) -> Exchange:
    """Starts a request and returns once the response has started."""
    ex = Exchange()
    scope = {
        "type": "http",
        "asgi": {"version": "3.0"},
        "http_version": "1.1",
        "method": method,
        "scheme": "http",
        "path": path,
        "raw_path": path.encode(),
        "query_string": query.encode(),
        "root_path": "",
        "headers": [(k.lower().encode(), v.encode("utf-8")) for k, v in (headers or {}).items()],
        "server": ("test", 80),
    }
    ex.task = asyncio.ensure_future(asgi(scope, lambda: ex.receive(body), ex.send))
    await ex.started()
    return ex


class SseReader:
    """Parses an SSE exchange's ``data:`` messages as they arrive."""

    def __init__(self, ex: Exchange) -> None:
        self.ex = ex
        self._z = zlib.decompressobj(31) if ex.headers.get("content-encoding") == "gzip" else None
        self._seen = 0
        self._buf = ""
        self.messages: list[Any] = []
        self.raw = ""

    def _pump(self) -> None:
        while self._seen < len(self.ex.chunks):
            chunk = self.ex.chunks[self._seen]
            self._seen += 1
            if self._z is not None:
                chunk = self._z.decompress(chunk)
            text = chunk.decode()
            self.raw += text
            self._buf += text
            while (at := self._buf.find("\n\n")) >= 0:
                block, self._buf = self._buf[:at], self._buf[at + 2 :]
                for line in block.split("\n"):
                    if line.startswith("data: "):
                        self.messages.append(_json.loads(line[6:]))

    async def take(self, n: int, wait: float = 1.0, settle: float = 0.02) -> list[Any]:
        """Waits for ``n`` messages (up to ``wait`` s), then ``settle`` s more for anything extra,
        and returns everything received."""
        end = time.monotonic() + wait
        self._pump()
        while len(self.messages) < n and time.monotonic() < end:
            await self.ex.changed(max(0.001, end - time.monotonic()))
            self._pump()
        await asyncio.sleep(settle)
        self._pump()
        out, self.messages = self.messages, []
        return out
