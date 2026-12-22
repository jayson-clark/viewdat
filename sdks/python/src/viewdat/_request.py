"""Requests, responses, and the context handlers receive."""

from __future__ import annotations

from collections.abc import AsyncIterator, Awaitable, Callable, Iterable, Iterator, Mapping
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any, cast
from urllib.parse import parse_qsl

from ._client import ClientInfo
from ._errors import ViewdatError
from ._types import Mode, Node

if TYPE_CHECKING:
    from ._expand import ExpandEnv
    from ._remote.sink import RemoteSink


class Headers(Mapping[str, str]):
    """Case-insensitive, read-only request headers. Repeated ones are joined with ``, ``,
    except ``Cookie`` (HTTP/2 splits it), joined with ``; ``."""

    __slots__ = ("_d",)

    def __init__(self, items: Mapping[str, str] | Iterable[tuple[str, str]] = ()) -> None:
        d: dict[str, str] = {}
        pairs = cast(
            Iterable[tuple[str, str]], items.items() if isinstance(items, Mapping) else items
        )
        for k, v in pairs:
            k = k.lower()
            d[k] = v if k not in d else f"{d[k]}; {v}" if k == "cookie" else f"{d[k]}, {v}"
        self._d = d

    @classmethod
    def from_raw(cls, raw: Iterable[tuple[bytes, bytes]]) -> Headers:
        """From ASGI-style ``(name, value)`` byte pairs, in one pass."""
        d: dict[str, str] = {}
        for kb, vb in raw:
            k = kb.decode("latin-1").lower()
            v = vb.decode("latin-1")
            d[k] = v if k not in d else f"{d[k]}; {v}" if k == "cookie" else f"{d[k]}, {v}"
        h = cls.__new__(cls)
        h._d = d
        return h

    def __getitem__(self, key: str) -> str:
        return self._d[key.lower()]

    def get(self, key: str, default: Any = None) -> Any:  # type: ignore[override]
        return self._d.get(key.lower(), default)

    def __contains__(self, key: object) -> bool:
        return isinstance(key, str) and key.lower() in self._d

    def __iter__(self) -> Iterator[str]:
        return iter(self._d)

    def __len__(self) -> int:
        return len(self._d)

    def __repr__(self) -> str:
        return f"Headers({self._d!r})"


def not_found(path: str) -> ViewdatError:
    return ViewdatError("not_found", f"no view at {path}", status=404)


def method_not_allowed(method: str, allow: str) -> ViewdatError:
    return ViewdatError(
        "method_not_allowed", f"{method} is not allowed", status=405, headers={"Allow": allow}
    )


def too_large(max_bytes: int) -> ViewdatError:
    return ViewdatError(
        "payload_too_large", f"request bodies are limited to {max_bytes} bytes", status=413
    )


class Request:
    """A framework-agnostic HTTP request. ``path`` is percent-encoded and includes any mount
    prefix (``base_path``); ``scope`` is the ASGI scope when served through ``App.asgi()``.

    ``user`` skips the app's ``auth`` hook for this request (in-process callers and tests)."""

    __slots__ = (
        "method",
        "path",
        "query_string",
        "headers",
        "scheme",
        "host",
        "scope",
        "_body",
        "_reader",
        "_cookies",
    )

    def __init__(
        self,
        method: str,
        path: str,
        *,
        query_string: str = "",
        headers: Headers | Mapping[str, str] | Iterable[tuple[str, str]] = (),
        body: bytes | None = None,
        reader: Callable[[int], Awaitable[bytes]] | None = None,
        scheme: str = "http",
        host: str = "localhost",
        scope: Mapping[str, Any] | None = None,
    ) -> None:
        self.method: str = method.upper()
        #: Percent-encoded, with the mount prefix.
        self.path: str = path
        self.query_string: str = query_string
        self.headers: Headers = headers if isinstance(headers, Headers) else Headers(headers)
        self.scheme: str = scheme
        self.host: str = host
        #: The ASGI scope when served through ``App.asgi()``.
        self.scope: Mapping[str, Any] | None = scope
        self._body = body
        self._reader = reader
        self._cookies: dict[str, str] | None = None

    @property
    def url(self) -> str:
        q = f"?{self.query_string}" if self.query_string else ""
        return f"{self.scheme}://{self.host}{self.path}{q}"

    @property
    def cookies(self) -> dict[str, str]:
        """The request's cookies, parsed on first use."""
        c = self._cookies
        if c is None:
            c = self._cookies = {}
            for pair in (self.headers.get("cookie") or "").split(";"):
                name, eq, value = pair.partition("=")
                name = name.strip()
                if eq and name:
                    value = value.strip()
                    if len(value) > 1 and value[0] == value[-1] == '"':
                        value = value[1:-1]
                    c.setdefault(name, value)
        return c

    async def body(self, max_bytes: int = 1 << 20) -> bytes:
        """The body, failing with 413 past ``max_bytes``."""
        if self._body is None:
            self._body = await self._reader(max_bytes) if self._reader else b""
        if len(self._body) > max_bytes:
            raise too_large(max_bytes)
        return self._body

    def detached(self) -> Request:
        """A copy that holds no connection: no body reader and no ASGI scope. Long-lived
        contexts (stream connections) keep this instead of the request."""
        r = Request(
            self.method,
            self.path,
            query_string=self.query_string,
            headers=self.headers,
            body=self._body,
            scheme=self.scheme,
            host=self.host,
        )
        r._cookies = self._cookies
        return r


@dataclass(slots=True)
class Response:
    r"""A response. Streamed responses (NDJSON documents, SSE) have ``stream``: the body in
    pieces, each to be sent as soon as it's produced. A server adapter calls ``close()`` when
    the client goes away (it cancels deferred renders or closes the stream connection) and
    ``aclose()``\ s the iterator when done."""

    status: int
    headers: list[tuple[str, str]]
    body: bytes = b""
    stream: AsyncIterator[bytes] | None = None
    close: Callable[[], None] | None = None
    #: Streamed responses that can be cut short (a stream connection whose client stopped
    #: reading): the adapter passes a function that drops the connection at once, even while
    #: its ``send`` is blocked, and the SDK calls it when that happens.
    set_abort_handler: Callable[[Callable[[], None]], None] | None = None

    def header(self, name: str) -> str | None:
        n = name.lower()
        for k, v in self.headers:
            if k.lower() == n:
                return v
        return None


class Query(dict[str, str]):
    """Query parameters: the first value of each name."""

    def __init__(self, query_string: str) -> None:
        super().__init__()
        for k, v in parse_qsl(query_string, keep_blank_values=True):
            self.setdefault(k, v)


class Context:
    """The request context passed to views, events, sections, and channel authorizers."""

    __slots__ = (
        "request",
        "path",
        "params",
        "user",
        "client",
        "mode",
        "section_id",
        "event",
        "state",
        "idempotency_key",
        "_query",
        "_env",
        "_identify",
        "_identity",
        "_depth",
        "_remote_sink",
    )

    request: Request
    #: The view path relative to ``base_path``, with its query string.
    path: str
    #: Path parameters (``/p/:slug`` → ``{"slug": ...}``), percent-decoded.
    params: dict[str, str]
    #: From the ``auth`` hook; ``None`` without one.
    user: Any
    client: ClientInfo
    mode: Mode
    #: In a section's render: the innermost enclosing reference id. In an event: the
    #: ``sectionId`` field of the request (untrusted, like args).
    section_id: str | None
    #: The event name (events only).
    event: str | None
    #: The state keys the action sent, validated against the event's ``state=`` type (events
    #: only; a plain dict without one).
    state: Any
    #: ``Viewdat-Idempotency-Key`` (http.md §5).
    idempotency_key: str | None
    _env: ExpandEnv
    #: What remote sections add to the response (sections §8.1), shared by the copies each
    #: section's context is made from. ``None`` in an app without remotes.
    _remote_sink: RemoteSink | None

    def __init__(
        self,
        request: Request,
        path: str,
        params: dict[str, str],
        user: Any,
        client: ClientInfo,
        mode: Mode,
        identify: Callable[[Any], str],
    ) -> None:
        self.request = request
        self.path = path
        self.params = params
        self.user = user
        self.client = client
        self.mode = mode
        self.section_id = None
        self.event = None
        self.state = None
        self.idempotency_key = None
        self._query: Query | None = None
        self._identify = identify
        self._identity: str | None = None
        #: How many section references enclose this render.
        self._depth = 0
        self._remote_sink = None

    @property
    def query(self) -> Query:
        """The query parameters, parsed on first use."""
        q = self._query
        if q is None:
            q = self._query = Query(self.request.query_string)
        return q

    @property
    def identity(self) -> str:
        """The user's identity string (``""`` for no user), resolved on first use. A user that
        can't be identified raises ``IdentityError`` (``500 internal``) here, not before."""
        i = self._identity
        if i is None:
            i = self._identity = self._identify(self.user)
        return i

    async def section(
        self,
        name: str,
        params: Mapping[str, Any] | None = None,
        *,
        id: str | None = None,
        fallback: Node | None = None,
    ) -> Node:
        """Renders a registered section now and returns its node (sections §4). Raises if it
        fails without a fallback."""
        from ._expand import expand_one

        ref: dict[str, Any] = {"section": name}
        if params is not None:
            ref["params"] = dict(params)
        if id is not None:
            ref["id"] = id
        if fallback is not None:
            ref["fallback"] = fallback
        return await expand_one(ref, self._env, self.section_id, self._depth + 1)

    def _copy(self, section_id: str | None, depth: int = 0) -> Context:
        c = Context.__new__(Context)
        for k in Context.__slots__:
            setattr(c, k, getattr(self, k))
        c.section_id = section_id
        c._depth = depth
        return c

    def __repr__(self) -> str:
        return f"<Context {self.request.method} {self.path} user={self.user!r}>"
