"""The ASGI adapter. It has no dependencies, so it works with FastAPI (``app.mount``), Starlette
(``Mount``), and any ASGI server."""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable, MutableMapping
from typing import TYPE_CHECKING, Any
from urllib.parse import quote

from ._errors import ViewdatError
from ._request import Headers, Request, Response, too_large

if TYPE_CHECKING:
    from ._app import App

Scope = MutableMapping[str, Any]
Receive = Callable[[], Awaitable[MutableMapping[str, Any]]]
Send = Callable[[MutableMapping[str, Any]], Awaitable[None]]


def _rel(scope: Scope) -> str:
    """The request path below the mount point, percent-encoded when the server gives
    ``raw_path``. Starlette mounts keep the full ``path`` and set ``root_path``; the mount is
    found in the decoded ``path`` (where ``root_path`` is comparable) and removed from the
    encoded one by whole segments, so a non-ASCII mount and ``/application`` under ``/app``
    both come out right."""
    root = (scope.get("root_path") or "").rstrip("/")
    decoded = scope.get("path") or "/"
    raw = scope.get("raw_path")
    # Without raw_path, scope["path"] is already decoded: encode it again so the app always
    # sees one form (percent-encoded).
    path = raw.decode("latin-1") if raw else quote(decoded, safe="/:@!$&'()*+,;=~-._")
    if root and decoded.startswith(root) and decoded[len(root) : len(root) + 1] in ("", "/"):
        i = 0
        for _ in range(root.count("/")):
            i = path.find("/", i + 1)
            if i < 0:
                i = len(path)
                break
        path = path[i:]
    return path or "/"


def _request(
    scope: Scope, method: str, reader: Callable[[int], Awaitable[bytes]] | None
) -> Request:
    headers = Headers.from_raw(scope.get("headers") or ())
    host = headers.get("host")
    server = scope.get("server")
    if host is None and server:
        host = f"{server[0]}:{server[1]}" if server[1] else server[0]
    return Request(
        method,
        _rel(scope),
        query_string=(scope.get("query_string") or b"").decode("latin-1"),
        headers=headers,
        reader=reader,
        scheme=scope.get("scheme") or "http",
        host=host or "localhost",
        scope=scope,
    )


def asgi_app(app: App) -> Callable[[Scope, Receive, Send], Awaitable[None]]:
    async def asgi(scope: Scope, receive: Receive, send: Send) -> None:
        kind = scope["type"]
        if kind == "lifespan":
            # Served directly (not mounted): the server's lifespan reaches the app. Mounted under
            # FastAPI or Starlette it doesn't; use `lifespan=viewdat_app.lifespan` there.
            lifespan = app.lifespan()
            while True:
                msg = await receive()
                if msg["type"] == "lifespan.startup":
                    try:
                        await lifespan.__aenter__()
                    except Exception as e:  # noqa: BLE001 - the server reports it and exits
                        await send({"type": "lifespan.startup.failed", "message": str(e)})
                        return
                    await send({"type": "lifespan.startup.complete"})
                elif msg["type"] == "lifespan.shutdown":
                    await lifespan.__aexit__(None, None, None)
                    await send({"type": "lifespan.shutdown.complete"})
                    return
        if kind == "websocket":
            await send({"type": "websocket.close", "code": 1008})
            return
        if kind != "http":
            return

        async def read(max_bytes: int) -> bytes:
            chunks: list[bytes] = []
            total = 0
            while True:
                msg = await receive()
                if msg["type"] == "http.disconnect":
                    # The body ended early: never hand a truncated body to the app.
                    raise ViewdatError(
                        "invalid_request", "the client disconnected mid-body", status=400
                    )
                chunk = msg.get("body") or b""
                total += len(chunk)
                if total > max_bytes:
                    raise too_large(max_bytes)
                chunks.append(chunk)
                if not msg.get("more_body"):
                    break
            return b"".join(chunks)

        request = _request(scope, scope["method"], read)
        response = await app.handle(request)
        if response.stream is not None:
            await _send_stream(response, receive, send)
            return
        headers = [(k.lower().encode("latin-1"), v.encode("latin-1")) for k, v in response.headers]
        status = response.status
        # HEAD has no body (its length would be the GET's, which isn't computed), and neither
        # does a 304 (RFC 9110 §8.6).
        if status != 304 and status >= 200 and status != 204 and request.method != "HEAD":
            headers.append((b"content-length", str(len(response.body)).encode()))
        await send({"type": "http.response.start", "status": status, "headers": headers})
        await send({"type": "http.response.body", "body": response.body})

    return asgi


async def _send_stream(response: Response, receive: Receive, send: Send) -> None:
    """Streams a response chunk by chunk (NDJSON documents, SSE). A disconnect, seen by a
    watcher on ``receive`` or as a failing ``send``, calls ``response.close()``. An aborted
    stream (a client that stopped reading) cancels the pump even while ``send`` is blocked on
    that client, and returns without completing the response, which makes the server close
    the connection (uvicorn logs "returned without completing response")."""
    stream = response.stream
    assert stream is not None
    close = response.close or _noop

    async def watch() -> None:
        while True:
            msg = await receive()
            if msg["type"] == "http.disconnect":
                close()
                return

    async def pump() -> None:
        await send(
            {
                "type": "http.response.start",
                "status": response.status,
                "headers": [
                    (k.lower().encode("latin-1"), v.encode("latin-1")) for k, v in response.headers
                ],
            }
        )
        async for chunk in stream:
            await send({"type": "http.response.body", "body": chunk, "more_body": True})
        await send({"type": "http.response.body", "body": b"", "more_body": False})

    watcher = asyncio.ensure_future(watch())
    task = asyncio.ensure_future(pump())
    aborted = False

    def abort() -> None:
        nonlocal aborted
        aborted = True
        task.cancel()

    if response.set_abort_handler is not None:
        response.set_abort_handler(abort)
    try:
        await task
    except OSError:
        pass  # the client went away (servers raise an OSError subclass on send)
    except asyncio.CancelledError:
        t = asyncio.current_task()
        if not aborted or (t is not None and t.cancelling()):
            raise  # this coroutine itself was cancelled
        # Aborted: dropped without completing the response.
    finally:
        watcher.cancel()
        if not task.done():
            task.cancel()
        close()
        aclose = getattr(stream, "aclose", None)
        if aclose is not None:
            try:
                await aclose()
            except RuntimeError:
                pass  # the generator was still running in the cancelled pump


def _noop() -> None:
    pass
