"""Helpers several test modules share."""

from __future__ import annotations

import asyncio
import json
from collections.abc import Awaitable, Mapping
from typing import Any

from asgi_driver import SseReader, request
from conftest import SHOP_CATALOG, Lines
from shop_components import Text

from viewdat import App, Document, Request, StreamOptions, _json
from viewdat._encode import Encoder
from viewdat._request import Response
from viewdat._types import as_source_document


def canonicalize(value: Any, as_: str = "Node") -> Any:
    """Canonical wire form of a source value, with no catalog checks: defaults and empties
    omitted (protocol §1). ``as_`` is ``"Node"``, ``"Document"``, ``"Op"``, ``"Batch"``, or
    ``"Action"``."""
    e = Encoder(mode="development")
    if as_ == "Document":
        return e.document(as_source_document(value))
    if as_ == "Op":
        out = e.ops([value])
        return out[0] if out else None
    if as_ == "Batch":
        return {"ops": e.ops(value["ops"] if isinstance(value, Mapping) else value)}
    if as_ == "Action":
        return e.action(value)
    return e.node(value)


def run(coro: Awaitable[Any]) -> Any:
    return asyncio.run(coro)  # type: ignore[arg-type]


def doc(text: str = "hi") -> Document:
    return Document(root=Text(id="t", text=text))


def shop_app(**kw: Any) -> App:
    return App(SHOP_CATALOG, logger=Lines(), **kw)  # type: ignore[arg-type]


# ── Requests ────────────────────────────────────────────────────────────────


def req(
    method: str, path: str, headers: Mapping[str, str] | None = None, body: Any = None
) -> Request:
    """A request of protocol 1.0, with a JSON body: bytes and text as they are, anything else
    encoded. ``path`` may have a query string."""
    h = {"Viewdat-Protocol": "1.0"}
    if body is not None:
        h["Content-Type"] = "application/json"
        if isinstance(body, str):
            body = body.encode()
        elif not isinstance(body, bytes):
            body = _json.dumps(body)
    path, _, query = path.partition("?")
    return Request(method, path, query_string=query, headers={**h, **(headers or {})}, body=body)


def js(r: Response) -> Any:
    """The JSON of a response's body."""
    return json.loads(r.body)


async def call(
    app: App, method: str, path: str, body: Any = None, **headers: str
) -> tuple[int, dict[str, str], Any]:
    """The status, headers (by lowercase name), and JSON of the app's response."""
    r = await app.handle(req(method, path, headers, body))
    return r.status, {k.lower(): v for k, v in r.headers}, js(r) if r.body else None


# ── Streams ─────────────────────────────────────────────────────────────────


def stream_app(lines: Lines | None = None, **opts: Any) -> App:
    backend = opts.pop("backend", None)
    mode = opts.pop("mode", "production")
    app = App(
        SHOP_CATALOG,
        mode=mode,
        logger=lines if lines is not None else Lines(),
        auth=lambda req: req.headers.get("authorization") or "u1",
        stream=StreamOptions(backend=backend, **opts),
        sync_handlers="inline",
    )
    app.channel("order/:id")(lambda ctx, id: id != "denied")
    return app


def any_channel_app(**opts: Any) -> App:
    """An app whose channels take anyone. ``opts`` are its ``StreamOptions``."""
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


async def until(cond: Any, ex: Any = None, timeout: float = 5.0) -> None:
    """Waits until ``cond()`` holds: re-checked whenever ``ex`` receives more of its body (or
    every loop turn without one). Event-driven, so a slow machine only takes longer."""
    async with asyncio.timeout(timeout):
        while not cond():
            if ex is not None:
                await ex.changed(timeout)
            else:
                await asyncio.sleep(0)


async def connect(app: App, channels: str = "", **headers: str) -> SseReader:
    h = {"Accept": "text/event-stream", **{k.replace("_", "-"): v for k, v in headers.items()}}
    ex = await request(
        app.asgi(), "GET", "/_viewdat/stream", query=f"channels={channels}", headers=h
    )
    assert ex.status == 200, ex.body()
    return SseReader(ex)


async def open_stream(asgi: Any, **h: str) -> Any:
    return await request(
        asgi,
        "GET",
        "/_viewdat/stream",
        query="channels=a",
        headers={"accept": "text/event-stream", **h},
    )
