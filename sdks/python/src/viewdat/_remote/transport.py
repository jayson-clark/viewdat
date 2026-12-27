"""Requests to another server (sections §8): the ``Transport`` an app may pass, and the default
one, on the standard library."""

from __future__ import annotations

import asyncio
import contextlib
import functools
import http.client
import re
import socket
import urllib.error
import urllib.request
from collections.abc import Awaitable, Callable, Iterable, Mapping
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from http.client import HTTPResponse
from typing import Any
from urllib.parse import quote, urlsplit

from .errors import failed

#: Default seconds a request to the other server may take.
DEFAULT_TIMEOUT = 10.0

#: The largest answer of the other server that is read, as in the other SDKs: 4 MiB. Parsing holds
#: up every other request, so it is only some times the 768 KiB of output a response may show
#: (sections §8.2): enough for indentation, ``\\u`` escapes, and members that are dropped.
MAX_ANSWER_BYTES = 4 * 1024 * 1024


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
    with the platform), and an answer over 4 MiB fails. It runs in a bounded pool of worker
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
def shared_transport(timeout: float) -> Transport:
    """The default transport of the targets and remotes with this timeout that don't name their
    own."""
    return default_transport(timeout)


_AUTHORITY = re.compile(r"[a-z]+://[^/?#]*", re.I)


def encoded(url: str) -> str:
    """``url`` with what its path and query can't hold percent-encoded, as JavaScript's ``fetch``
    sends it: spaces, non-ASCII characters (urllib refuses both), and a few more. Escapes it has
    are left alone."""
    m = _AUTHORITY.match(url)
    start = m.end() if m else 0
    path, mark, query = url[start:].partition("?")
    safe = "%!$&()*+,/:;=@[]|#"
    return url[:start] + quote(path, safe=safe + "'") + mark + quote(query, safe=safe + "?^`{}")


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
        req = _Request(encoded(url), data=body, headers=headers, method=method)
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


async def send_request(
    transport: Transport,
    timeout: float,
    method: str,
    url: str,
    headers: Mapping[str, str],
    body: bytes | None,
    what: str | None = None,
) -> RemoteResponse:
    """Sends a request with ``transport`` within ``timeout`` seconds; no answer is ``502
    remote_failed``. ``what`` names the request in the error (default: ``url``)."""
    try:
        async with asyncio.timeout(timeout):
            return await transport(method, url, headers, body)
    except TimeoutError:
        raise failed(f"{method} {what or url} failed: no answer within {timeout:g} s") from None
    except Exception as e:
        why = str(e) or type(e).__name__
        raise failed(f"{method} {what or url} failed: {why}") from e
