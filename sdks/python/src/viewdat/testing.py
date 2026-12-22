"""Test helpers: render views, send events, and open stream connections in-process, with
full output validation. Async-first (use them from ``async def`` tests; with pytest, mark them
``@pytest.mark.anyio`` or use your async plugin)::

    from viewdat.testing import TestClient, TestClientInfo

    async def test_cart():
        t = TestClient(app)
        res = await t.view("/cart", user=User("u1"), client=TestClientInfo(locale="fr-CA"))
        assert res.find("cart-total")["props"]["text"] == "47,00 $US"
        ops = await t.event("/cart", "cart.remove", args={"sku": "mug"}, user=User("u1"))

Errors are raised as ``ViewdatError``. The requests go through the app's own pipelines, so
authentication is skipped only where you pass ``user``."""

from __future__ import annotations

import asyncio
import zlib
from collections import deque
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Any
from urllib.parse import quote

from . import _json
from ._app import App
from ._expand import expand_document
from ._http import CONTENT_TYPE, NDJSON_CONTENT_TYPE
from ._nodes import find_node
from ._plan import UNSET
from ._request import Request, Response
from ._types import Document, Node, Op, as_source_document


@dataclass(slots=True)
class TestClientInfo:
    """The client a test request pretends to be: the ``Viewdat-*`` headers it sends."""

    __test__ = False  # not a pytest test class

    #: Catalog version, or ``"name@version"``.
    catalog: int | str | None = None
    protocol: str | None = None
    platform: str | None = None
    app_version: str | None = None
    locale: str | None = None
    timezone: str | None = None


@dataclass(slots=True)
class TestView:
    """A view load made by ``TestClient.view``: the status, ``ETag``, headers, and document."""

    __test__ = False  # not a pytest test class
    status: int
    etag: str
    headers: dict[str, str]
    #: ``None`` for a 304.
    document: dict[str, Any] | None

    def find(self, id: str) -> Node | None:
        """Finds a node by id anywhere in the tree (children, slots, fallbacks)."""
        root = self.document.get("root") if self.document else None
        return find_node(root, id) if root else None


@dataclass(slots=True)
class TestProgressive:
    """A progressive view load made by ``TestClient.progressive``: the NDJSON lines as sent."""

    __test__ = False  # not a pytest test class
    status: int
    headers: dict[str, str]
    #: ``application/vnd.viewdat+ndjson``, or the plain JSON type when nothing was deferred.
    content_type: str
    #: The parsed lines: the document (with ``deferred``) and then one batch per deferred
    #: part, in completion order. A plain JSON response is one line.
    lines: list[Any]


class TestStream:
    """A stream connection opened by ``TestClient.stream``: the real ``GET /_viewdat/stream``
    response, read in the background."""

    __test__ = False  # not a pytest test class

    def __init__(self, response: Response) -> None:
        self._response = response
        self.status: int = response.status
        self._raw: list[str] = []
        self._messages: deque[Any] = deque()
        self._waiter: asyncio.Future[None] | None = None
        self._ended = False
        gz = response.header("content-encoding") == "gzip"
        self._z = zlib.decompressobj(31) if gz else None
        self._task = asyncio.ensure_future(self._read())
        #: The hello message (``{}`` or ``{"recoveryWindow": ms}``).
        self.hello: dict[str, Any] = {}

    async def _read(self) -> None:
        buf = ""
        stream = self._response.stream
        assert stream is not None
        try:
            async for chunk in stream:
                if self._z is not None:
                    chunk = self._z.decompress(chunk)
                text = chunk.decode()
                self._raw.append(text)
                buf += text
                while (at := buf.find("\n\n")) >= 0:
                    block, buf = buf[:at], buf[at + 2 :]
                    for ln in block.split("\n"):
                        if ln.startswith("data: "):
                            self._messages.append(_json.loads(ln[6:]))
                self._wake()
        finally:
            self._ended = True
            self._wake()

    def _wake(self) -> None:
        w = self._waiter
        if w is not None:
            self._waiter = None
            if not w.done():
                w.set_result(None)

    @property
    def raw(self) -> str:
        """Every byte received so far, decoded (for framing assertions)."""
        return "".join(self._raw)

    async def next(self, timeout: float = 1.0) -> Any:
        """The next channel message; raises ``TimeoutError`` after ``timeout`` seconds."""
        async with asyncio.timeout(timeout):
            while not self._messages:
                if self._ended:
                    raise EOFError("the stream ended")
                w = self._waiter = asyncio.get_running_loop().create_future()
                await w
        return self._messages.popleft()

    async def take(self, n: int, timeout: float = 1.0) -> list[Any]:
        """The next ``n`` channel messages."""
        return [await self.next(timeout) for _ in range(n)]

    def drain(self) -> list[Any]:
        """Messages already received and not yet taken."""
        out = list(self._messages)
        self._messages.clear()
        return out

    def close(self) -> None:
        """Disconnects."""
        if self._response.close is not None:
            self._response.close()

    async def aclose(self) -> None:
        """Closes the connection and waits for the background reader to finish."""
        self.close()
        await asyncio.gather(self._task, return_exceptions=True)

    async def __aenter__(self) -> TestStream:
        return self

    async def __aexit__(self, *exc: object) -> None:
        await self.aclose()


class TestClient:
    """Drives an app in-process. ``user`` bypasses the app's ``auth`` hook; without it the hook
    runs on the synthetic request."""

    __test__ = False  # not a pytest test class

    def __init__(self, app: App) -> None:
        self.app = app

    def _request(
        self,
        method: str,
        path: str,
        client: TestClientInfo | Mapping[str, Any] | None,
        headers: Mapping[str, str] | None,
    ) -> Request:
        d = client if isinstance(client, TestClientInfo) else TestClientInfo(**(client or {}))
        h: dict[str, str] = {"accept": CONTENT_TYPE}
        if d.protocol:
            h["viewdat-protocol"] = d.protocol
        if d.catalog is not None:
            h["viewdat-catalog"] = (
                f"{self.app.info.name}@{d.catalog}" if isinstance(d.catalog, int) else d.catalog
            )
        if d.platform:
            h["viewdat-platform"] = d.platform
        if d.app_version:
            h["viewdat-app-version"] = d.app_version
        if d.locale:
            h["viewdat-locale"] = d.locale
        if d.timezone:
            h["viewdat-timezone"] = d.timezone
        for k, v in (headers or {}).items():
            h[k.lower()] = v
        p, _, q = path.partition("?")
        return Request(
            method, self.app.base_path + p, query_string=q, headers=h, host="viewdat.test"
        )

    async def view(
        self,
        path: str,
        *,
        user: Any = UNSET,
        client: TestClientInfo | Mapping[str, Any] | None = None,
        headers: Mapping[str, str] | None = None,
    ) -> TestView:
        """Renders the view at ``path``."""
        req = self._request("GET", path, client, headers)
        r = await self.app._pipeline.run_view(req, user, True)
        return TestView(r.status, r.etag, r.headers, r.document)

    async def event(
        self,
        path: str,
        event: str,
        *,
        args: Mapping[str, Any] | None = None,
        state: Mapping[str, Any] | None = None,
        section_id: str | None = None,
        user: Any = UNSET,
        client: TestClientInfo | Mapping[str, Any] | None = None,
        headers: Mapping[str, str] | None = None,
        idempotency_key: str | None = None,
    ) -> list[Op]:
        """Sends ``event`` to the view at ``path`` and returns the encoded ops."""
        req = self._request("POST", path, client, headers)
        body: dict[str, Any] = {"event": event}
        if args is not None:
            body["args"] = dict(args)
        if state is not None:
            body["state"] = dict(state)
        if section_id is not None:
            body["sectionId"] = section_id
        ops, _ = await self.app._pipeline.run_event(req, body, user, idempotency_key, True)
        return ops

    async def progressive(
        self,
        path: str,
        *,
        user: Any = UNSET,
        client: TestClientInfo | Mapping[str, Any] | None = None,
        headers: Mapping[str, str] | None = None,
    ) -> TestProgressive:
        """Loads a view as a client that accepts NDJSON and returns every line once the
        response ends (deferred parts in completion order)."""
        h = {"accept": f"{NDJSON_CONTENT_TYPE}, {CONTENT_TYPE};q=0.9"}
        for k, v in (headers or {}).items():
            h[k.lower()] = v
        req = self._request("GET", path, client, h)
        r = await self.app._pipeline.run_view(req, user, True, True)
        hs = dict(r.headers)
        if r.etag:
            hs["ETag"] = r.etag
        if r.status == 304 or r.status == 204:
            return TestProgressive(r.status, hs, CONTENT_TYPE, [])
        if r.parts is None:
            return TestProgressive(200, hs, CONTENT_TYPE, [r.document])
        lines: list[Any] = [r.document]
        try:
            async for line in r.parts:
                lines.append(_json.loads(line))
        finally:
            if r.cancel is not None:
                r.cancel()
        return TestProgressive(200, hs, NDJSON_CONTENT_TYPE, lines)

    async def stream(
        self,
        *,
        channels: Sequence[str] = (),
        last_event_id: str | Mapping[str, int] | None = None,
        user: Any = UNSET,
        client: TestClientInfo | Mapping[str, Any] | None = None,
        headers: Mapping[str, str] | None = None,
    ) -> TestStream:
        """Opens a stream connection through the real endpoint (streaming §2.2) and returns it
        once the hello has arrived. ``last_event_id`` is the raw header or a map of channel to
        seq."""
        h = {"accept": "text/event-stream"}
        if last_event_id is not None:
            h["last-event-id"] = (
                last_event_id
                if isinstance(last_event_id, str)
                else ",".join(f"{quote(c, safe='')}:{n}" for c, n in last_event_id.items())
            )
        for k, v in (headers or {}).items():
            h[k.lower()] = v
        q = "?channels=" + ",".join(quote(c, safe="") for c in channels) if channels else ""
        req = self._request("GET", f"/_viewdat/stream{q}", client, h)
        s = TestStream(await self.app._pipeline.open_stream(req, user))
        s.hello = await s.next()
        return s

    async def expand(
        self,
        doc: Document | Mapping[str, Any],
        *,
        user: Any = UNSET,
        client: TestClientInfo | Mapping[str, Any] | None = None,
    ) -> dict[str, Any]:
        """Expands the section references in a source document without encoding it."""
        src = as_source_document(doc)
        pipeline = self.app._pipeline
        req = self._request("GET", src.get("path") or "/", client, None)
        _, env = await pipeline.context(req, pipeline.rel_path(req.path), {}, user)
        return await expand_document(src, env)
