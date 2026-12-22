"""Remote sections (spec/sections.md §8): a view of another Viewdat server, the platform, loaded
server to server and shown as a section of this one, the host. The platform's ids, state keys,
events, and channels are put in the remote's namespace on the way out, and its events and channel
batches are forwarded back.

On the host::

    acme = app.remote("acme", base_url="https://menu.acme.com/ui", part="acme-menu",
                      headers=lambda ctx: {"Authorization": f"Bearer {mint(ctx.user)}"},
                      publish_keys=[RemoteKey("k1", os.environ["ACME_PUBLISH_KEY"])])

    @app.section("menu")
    async def menu(ctx, params: MenuParams):
        return await acme.view(ctx, f"/menu/{params.store}")

On the platform, ``App(..., forward_publishes=[ForwardTarget(url=..., key=...)])`` posts every
batch it publishes on a channel the host takes to the host, signed.

Requests to the other server go through a ``Transport``. The default one uses the standard
library (``urllib``, in a small pool of worker threads of its own), so remote sections need no
dependency; it opens a connection per request. In production, pass your own (wrapping an
``httpx.AsyncClient`` or ``aiohttp`` session) for connection pooling and proxies."""

from __future__ import annotations

import asyncio
import base64
import contextlib
import functools
import hashlib
import hmac
import http.client
import inspect
import re
import socket
import time
import urllib.error
import urllib.request
from collections.abc import Awaitable, Callable, Iterable, Mapping, Sequence
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from http.client import HTTPResponse
from typing import TYPE_CHECKING, Any, NamedTuple
from urllib.parse import urlsplit

from . import _json
from ._errors import ViewdatError
from ._http import CONTENT_TYPE, dumps
from ._probe import unguarded
from ._remote import (
    MAX_OPS,
    RemoteSink,
    Rewriter,
    Size,
    check_channels,
    failed,
    invalid,
    is_platform_path,
    note_caching,
    send_request,
    split_section_id,
)
from ._sse import valid_channel
from ._types import Op

if TYPE_CHECKING:
    from ._catalog import CatalogInfo
    from ._request import Context

#: A remote's namespace: ``acme`` puts the platform's ids, state keys, events, and channels
#: under ``acme/``.
REMOTE_NAMESPACE = re.compile(r"[a-z][a-z0-9-]*")

#: Seconds a publish signature's ``t`` may differ from this server's clock (sections §8.4).
SIGNATURE_WINDOW = 300

#: Default seconds a request to the other server may take.
DEFAULT_TIMEOUT = 10.0

#: The largest answer the default transport reads: 16 MiB.
MAX_ANSWER_BYTES = 16 * 1024 * 1024


class RemoteKey(NamedTuple):
    """A key for publish signatures (sections §8.4): ``kid`` names it in ``Viewdat-Signature``.
    A plain ``(kid, secret)`` tuple works too."""

    kid: str
    secret: str


@dataclass(slots=True)
class RemoteResponse:
    """What a ``Transport`` answers: the status, the headers (lower-case names), and the body."""

    status: int
    headers: Mapping[str, str] = field(default_factory=dict)
    body: bytes = b""


#: Sends one request to the other server: ``transport(method, url, headers, body)`` returns a
#: ``RemoteResponse`` for any status (raising only when there is no answer). The SDK applies the
#: timeout around it.
Transport = Callable[[str, str, Mapping[str, str], bytes | None], Awaitable[RemoteResponse]]


def default_transport(timeout: float = DEFAULT_TIMEOUT) -> Transport:
    """The default ``Transport``: the standard library's ``urllib``, with ``timeout`` seconds per
    request. Redirects aren't followed (a ``3xx`` is the answer: the visitor's credentials stay
    with the platform), and an answer over 16 MiB fails. It runs in a bounded pool of worker
    threads per server (so a slow one can't hold up the others, or the rest of the app) and
    opens a connection per request: in production, pass a ``Transport`` with a connection pool."""

    async def send(
        method: str, url: str, headers: Mapping[str, str], body: bytes | None
    ) -> RemoteResponse:
        call = _Call(timeout)
        run = functools.partial(call.run, method, url, dict(headers), body)
        try:
            async with asyncio.timeout(timeout):
                loop = asyncio.get_running_loop()
                return await loop.run_in_executor(_pool(urlsplit(url).netloc), run)
        finally:
            call.stop()

    return send


@functools.cache
def _pool(server: str) -> ThreadPoolExecutor:
    """The default transport's threads for one server: requests past these wait for one."""
    return ThreadPoolExecutor(max_workers=16, thread_name_prefix="viewdat-remote")


@functools.cache
def shared_transport() -> Transport:
    """The one default transport of targets and remotes that don't name their own."""
    return default_transport()


class _NoRedirects(urllib.request.HTTPRedirectHandler):
    def redirect_request(
        self,
        req: urllib.request.Request,
        fp: Any,
        code: int,
        msg: str,
        headers: Any,
        newurl: str,
    ) -> None:
        return None  # the 3xx is answered as itself (an HTTPError)


class _Call:
    """One request of the default transport, on one of its threads.

    urllib's timeout is per read, so a server that sends a byte at a time, headers included, could
    hold the thread (and the process's exit) long after the SDK gave up: ``stop`` cuts the
    connection, which ends whatever read the thread is in."""

    def __init__(self, timeout: float) -> None:
        self.timeout = timeout
        self.connection: http.client.HTTPConnection | None = None
        self.sock: socket.socket | None = None
        self.stopped = False

    def stop(self) -> None:
        self.stopped = True
        sock = self.sock or (self.connection and self.connection.sock)
        if sock:
            with contextlib.suppress(OSError):  # closed: the answer was read
                socket.socket.shutdown(sock, socket.SHUT_RDWR)  # under TLS too, without a goodbye

    def run(
        self, method: str, url: str, headers: dict[str, str], body: bytes | None
    ) -> RemoteResponse:
        req = _Request(url, data=body, headers=headers, method=method)
        req.call = self
        try:
            with _OPENER.open(req, timeout=self.timeout) as r:
                return RemoteResponse(r.status, _lower(r.headers.items()), _read(r))
        except urllib.error.HTTPError as e:  # a non-2xx answer is still an answer
            with e:
                return RemoteResponse(e.code, _lower(e.headers.items()), _read(e))


class _Request(urllib.request.Request):
    call: _Call


class _Connection(http.client.HTTPConnection):
    """A connection its ``_Call`` can cut at any point: connected, in a handshake, or answering."""

    call: _Call

    def connect(self) -> None:
        self.call.connection = self
        super().connect()
        self.call.sock = self.sock  # urllib lets go of it once it has the headers
        if self.call.stopped:
            raise TimeoutError("the request was given up")


class _TLSConnection(_Connection, http.client.HTTPSConnection):
    pass


def _connection(cls: type[_Connection], call: _Call) -> Any:
    def make(host: str, **kwargs: Any) -> _Connection:
        c = cls(host, **kwargs)
        c.call = call
        return c

    return make


class _HTTP(urllib.request.HTTPHandler):
    def http_open(self, req: Any) -> HTTPResponse:
        return self.do_open(_connection(_Connection, req.call), req)


class _HTTPS(urllib.request.HTTPSHandler):
    def https_open(self, req: Any) -> HTTPResponse:
        return self.do_open(_connection(_TLSConnection, req.call), req)


_OPENER = urllib.request.build_opener(_NoRedirects, _HTTP, _HTTPS)


def _read(r: HTTPResponse | urllib.error.HTTPError) -> bytes:
    data = bytearray()
    while chunk := r.read1(65536):
        data += chunk
        if len(data) > MAX_ANSWER_BYTES:
            raise ValueError(f"the answer is larger than {MAX_ANSWER_BYTES} bytes")
    if r.length:
        raise ValueError("the answer was cut off")
    return bytes(data)


def _lower(items: Iterable[tuple[str, str]]) -> dict[str, str]:
    out: dict[str, str] = {}
    for k, v in items:
        k = k.lower()
        out[k] = v if k not in out else f"{out[k]}, {v}"
    return out


@dataclass(frozen=True, slots=True)
class ForwardTarget:
    """Where a platform's channel batches go (``App(forward_publishes=[...])``, sections §8.4).

    ``url`` is the host's publish endpoint (``https://shop.example.com/ui/_viewdat/remote/acme/
    publish``); ``key`` is the key to sign with, which the host lists in the remote's
    ``publish_keys``. ``channels`` says which channels to forward: names, or prefixes ending in
    ``*`` (default: every channel). ``path(channel)`` is the platform path actions in a forwarded
    batch post to (default ``"/"``). ``timeout`` is the seconds a post may take (default 10).
    ``transport`` sends the request (default: the standard library's, see
    ``default_transport``)."""

    url: str
    key: RemoteKey | tuple[str, str]
    channels: Sequence[str] | None = None
    path: Callable[[str], str] | None = None
    timeout: float = DEFAULT_TIMEOUT
    transport: Transport | None = None

    def takes(self, channel: str) -> bool:
        """Whether this target takes ``channel``: listed by name, or by a prefix ending in
        ``*``."""
        if self.channels is None:
            return True
        return any(
            channel.startswith(p[:-1]) if p.endswith("*") else p == channel for p in self.channels
        )


# ── The remote ──────────────────────────────────────────────────────────────


class Remote:
    """A platform registered with ``app.remote(ns, ...)`` (sections §8). Show one of its views
    from a section's render with ``await remote.view(ctx, path)``."""

    __slots__ = ("ns", "base_url", "part", "timeout", "_headers", "_keys", "_transport", "_info")

    def __init__(
        self,
        ns: str,
        *,
        base_url: str,
        part: str,
        headers: Callable[[Context], Any] | None = None,
        publish_keys: Sequence[RemoteKey | tuple[str, str]] = (),
        timeout: float = DEFAULT_TIMEOUT,
        transport: Transport | None = None,
        info: CatalogInfo,
    ) -> None:
        if not isinstance(ns, str) or not REMOTE_NAMESPACE.fullmatch(ns):
            raise ValueError(f'remote "{ns}": a namespace is a lowercase name (a-z, 0-9, -)')
        if not isinstance(base_url, str) or not re.match(r"https?://", base_url):
            raise ValueError(f'remote "{ns}": base_url must be an http(s) URL')
        #: The namespace of the platform's ids, state keys, events, and channels.
        self.ns: str = ns
        #: The platform's base URL, without a trailing slash.
        self.base_url: str = base_url.rstrip("/")
        #: The catalog part the platform's catalog is (catalog-format §4).
        self.part: str = part
        #: Seconds a request to the platform may take.
        self.timeout: float = timeout
        self._headers = headers
        self._keys = [RemoteKey(*k) for k in publish_keys]
        if transport is None:
            transport = (
                shared_transport() if timeout == DEFAULT_TIMEOUT else default_transport(timeout)
            )
        self._transport = transport
        self._info = info

    async def view(self, ctx: Context, path: str) -> dict[str, Any] | None:
        """Loads the platform view at ``path`` and returns it as the section's output (sections
        §8.1), or ``None`` when there is nothing to show: the platform view is empty, or the
        visitor's app doesn't have the platform's catalog part. A failure raises
        ``502 remote_failed`` (the reference's ``fallback`` applies)."""
        # What the host's response varies on comes from the platform's answer (its ``Vary``),
        # not from what is forwarded.
        ctx = unguarded(ctx)
        if not is_platform_path(path):
            raise ValueError(f'remote "{self.ns}": "{path}" isn\'t a platform path (sections §8)')
        headers = await self._request_headers(ctx)
        sink: RemoteSink | None = ctx._remote_sink
        if headers is None:
            if sink is not None:
                sink.vary("catalog")  # another version of the app may have the part
            return None
        res = await self._send("GET", path, {**headers, "Accept": CONTENT_TYPE}, None)
        if res.status != 200 and res.status != 204:
            raise failed(f"GET {path} answered {res.status}")
        # Only an answer that is shown counts: a failure's fallback is the host's own.
        if res.status == 204:
            if sink is not None:
                note_caching(sink, res.headers, headers)
            return None
        doc = _answer_json(res, f"GET {path}")
        if not isinstance(doc, dict) or "root" not in doc:
            raise failed(f"GET {path} answered something that isn't a document")
        # Events post to the path the platform says the view is at, which must be a platform
        # path too.
        at = doc["path"] if isinstance(doc.get("path"), str) else path
        if not is_platform_path(at):
            raise failed(f'GET {path} answered a document whose path "{at}" isn\'t a platform path')
        size = Size()
        rewritten = Rewriter(self.ns, at).document(doc, size)
        if doc["root"] is not None and rewritten["root"] is None:
            raise failed(f"GET {path} answered a document whose root isn't a node")
        if sink is not None:
            # Checked before anything is kept: a view that is too much leaves the page's other
            # sections their room.
            size += sink.size
            channels = sink.channels | dict.fromkeys(rewritten["channels"])
            size.check()
            check_channels(channels)
            sink.size = size
            sink.channels = channels
            note_caching(sink, res.headers, headers)
            for k, v in rewritten["state"].items():
                sink.state.setdefault(k, v)
        return rewritten["root"]

    async def _request_headers(self, ctx: Context) -> dict[str, str] | None:
        """The headers of every request to the platform, or ``None`` when the visitor's app
        doesn't have its part."""
        client = ctx.client
        version = self._info.part_version(self.part, client.catalog.version)
        if version is None:
            return None
        out = {"Viewdat-Protocol": client.protocol, "Viewdat-Catalog": f"{self.part}@{version}"}
        if client.platform is not None:
            out["Viewdat-Platform"] = client.platform
        if client.app_version is not None:
            out["Viewdat-App-Version"] = client.app_version
        if client.locale is not None:
            out["Viewdat-Locale"] = client.locale
        if client.timezone is not None:
            out["Viewdat-Timezone"] = client.timezone
        if self._headers is not None:
            extra = self._headers(ctx)
            if inspect.isawaitable(extra):
                extra = await extra
            if extra:
                out.update(extra)
        return out

    async def _send(
        self, method: str, path: str, headers: Mapping[str, str], body: bytes | None
    ) -> RemoteResponse:
        """A request to platform path ``path``."""
        return await send_request(
            self._transport, self.timeout, method, self.base_url + path, headers, body, path
        )

    async def _forward(
        self, ctx: Context, req: Mapping[str, Any], idempotency_key: str | None
    ) -> list[Op]:
        """Forwards an event of this remote (``ns/event``) to the platform and answers with its
        ops, rewritten (sections §8.3). Errors are raised as the platform answered them, with a
        status that says nothing about the host itself (``_error_status``). A ``401`` refuses the
        host's credentials, which is the host's failure (``502 remote_failed``)."""
        ctx = unguarded(ctx)
        path, sid = split_section_id(req.get("sectionId"))
        headers = await self._request_headers(ctx)
        if headers is None:
            raise ViewdatError(
                "unknown_event",
                f'event "{req["event"]}": this app version doesn\'t have the catalog part '
                f'"{self.part}"',
                status=400,
            )
        prefix = f"{self.ns}/"
        state = {
            k[len(prefix) :]: v for k, v in (req.get("state") or {}).items() if k.startswith(prefix)
        }
        body: dict[str, Any] = {"event": req["event"][len(prefix) :], "state": state}
        if req.get("sealed") is not None:
            body["sealed"] = req["sealed"]
        elif req.get("args") is not None:
            body["args"] = req["args"]
        if sid is not None:
            body["sectionId"] = sid
        h = {**headers, "Accept": CONTENT_TYPE, "Content-Type": "application/json"}
        if idempotency_key:
            h["Viewdat-Idempotency-Key"] = idempotency_key
        res = await self._send("POST", path, h, dumps(body))
        if res.status == 401:
            raise failed(f"POST {path}: the platform refused the host's credentials (401)")
        if res.status < 200 or 300 <= res.status < 400:
            raise failed(f"POST {path} answered a redirect ({res.status}), which isn't followed")
        answer = _answer_json(res, f"POST {path} ({res.status})")
        rw = Rewriter(self.ns, path)
        lst = answer.get("ops") if isinstance(answer, dict) else None
        if 200 <= res.status < 300:
            if not isinstance(lst, list):
                raise failed(f"POST {path} answered without ops")
            return rw.batch(lst)
        # The platform's error is answered as it is: malformed ops of it are left out.
        ops: list[Op] | None = None
        if isinstance(lst, list):
            ops = []
            for o in lst[:MAX_OPS]:
                with contextlib.suppress(ViewdatError):
                    ops += rw.ops([o])
            try:
                rw.fits(ops)
            except ViewdatError:
                ops = []
        error = answer.get("error") if isinstance(answer, dict) else None
        error = error if isinstance(error, dict) else {}
        code = error.get("code")
        message = error.get("message")
        raise ViewdatError(
            code if isinstance(code, str) else f"http_{res.status}",
            message if isinstance(message, str) else f"the platform answered {res.status}",
            status=_error_status(res.status),
            ops=ops,
        )

    def _receive_batch(self, signature: str | None, body: bytes) -> tuple[str, list[Op]]:
        """Checks a forwarded batch's signature and rewrites it (sections §8.4): the host's
        channel and the ops to publish on it."""
        if not verify_signature(signature, body, self._keys):
            raise ViewdatError(
                "invalid_signature",
                "the batch isn't signed with a key of this remote, or the signature is too old",
                status=401,
            )
        try:
            batch = _json.loads(body)
        except ValueError:
            raise invalid("the batch isn't JSON") from None
        if (
            not isinstance(batch, dict)
            or not isinstance(batch.get("channel"), str)
            or not isinstance(batch.get("ops"), list)
        ):
            raise invalid("a batch is { channel, ops, path? }")
        channel = f"{self.ns}/{batch['channel']}"
        if not valid_channel(channel):
            raise invalid(f'the channel "{channel}" is longer than 256 characters')
        path = batch.get("path", "/")
        if not is_platform_path(path):
            raise invalid(f'"{path}" isn\'t a platform path (sections §8.3)')
        try:
            return channel, Rewriter(self.ns, path).batch(batch["ops"])
        except ViewdatError as e:
            raise invalid(f"the batch's ops: {e.message}") from None

    def __repr__(self) -> str:
        return f"<Remote {self.ns} {self.base_url}>"


def _error_status(status: int) -> int:
    """The status an event's error is answered with. Those about the event itself are the
    platform's; any other ``4xx`` is ``422``, since a client takes some of them to be about the
    host (``403`` its session, ``426`` the app's version); the rest is ``502``."""
    if status in (400, 404, 409, 422, 429, 503):
        return status
    return 422 if 400 <= status < 500 else 502


def _answer_json(res: RemoteResponse, what: str) -> Any:
    """A platform answer's JSON body, or ``remote_failed``."""
    try:
        return _json.loads(res.body)
    except ValueError:
        raise failed(f"{what} answered something that isn't JSON") from None


# ── Signatures (sections §8.4) ──────────────────────────────────────────────


def _hmac(secret: str, t: int, body: bytes) -> str:
    mac = hmac.new(secret.encode(), f"{t}.".encode() + body, hashlib.sha256).digest()
    return base64.urlsafe_b64encode(mac).rstrip(b"=").decode()


def _bytes(body: bytes | str) -> bytes:
    return body.encode() if isinstance(body, str) else body


def sign_batch(
    body: bytes | str, key: RemoteKey | tuple[str, str], *, now: float | None = None
) -> str:
    """``Viewdat-Signature`` for a forwarded batch: ``t=<unix seconds>,k=<kid>,v1=<base64url
    HMAC-SHA256 of "t.body">``. ``now`` is a Unix time in seconds (default: the clock)."""
    kid, secret = key
    t = int(time.time() if now is None else now)
    return f"t={t},k={kid},v1={_hmac(secret, t, _bytes(body))}"


def verify_signature(
    header: str | None,
    body: bytes | str,
    keys: Sequence[RemoteKey | tuple[str, str]],
    *,
    now: float | None = None,
) -> bool:
    """Whether ``header`` signs ``body`` with one of ``keys``, within 300 seconds of ``now``
    (Unix seconds; default: the clock)."""
    if not header:
        return False
    parts: dict[str, str] = {}
    for p in header.split(","):
        k, _, v = p.strip().partition("=")
        parts[k] = v
    t_raw, kid, v1 = parts.get("t", ""), parts.get("k"), parts.get("v1")
    secret = next((s for k, s in keys if k == kid), None)
    if secret is None or v1 is None or not re.fullmatch(r"-?[0-9]{1,15}", t_raw):
        return False
    t = int(t_raw)
    if abs((time.time() if now is None else now) - t) > SIGNATURE_WINDOW:
        return False
    return hmac.compare_digest(
        _hmac(secret, t, _bytes(body)).encode(), v1.encode("utf-8", "replace")
    )


__all__ = [
    "DEFAULT_TIMEOUT",
    "ForwardTarget",
    "Remote",
    "RemoteKey",
    "RemoteResponse",
    "Transport",
    "default_transport",
    "sign_batch",
    "verify_signature",
]
