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
library (``urllib``, in a worker thread), so remote sections need no dependency; pass your own
(an ``httpx.AsyncClient``, ``aiohttp``, a test double) for connection pooling or proxies."""

from __future__ import annotations

import asyncio
import base64
import hashlib
import hmac
import inspect
import re
import time
import urllib.error
import urllib.request
from collections.abc import Awaitable, Callable, Mapping, Sequence
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any, NamedTuple

from . import _json
from ._errors import ViewdatError
from ._http import dumps
from ._probe import unguarded
from ._types import Dimension, Op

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
    """The default ``Transport``: the standard library's ``urllib``, run in a worker thread, with
    ``timeout`` seconds per request. It keeps no connections open between requests."""

    async def send(
        method: str, url: str, headers: Mapping[str, str], body: bytes | None
    ) -> RemoteResponse:
        return await asyncio.to_thread(_urlopen, method, url, dict(headers), body, timeout)

    return send


def _urlopen(
    method: str, url: str, headers: dict[str, str], body: bytes | None, timeout: float
) -> RemoteResponse:
    req = urllib.request.Request(url, data=body, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return RemoteResponse(r.status, _lower(r.headers.items()), r.read())
    except urllib.error.HTTPError as e:  # a non-2xx answer is still an answer
        with e:
            return RemoteResponse(e.code, _lower(e.headers.items()), e.read())


def _lower(items: Any) -> dict[str, str]:
    out: dict[str, str] = {}
    for k, v in items:
        k = k.lower()
        out[k] = v if k not in out else f"{out[k]}, {v}"
    return out


@dataclass(slots=True)
class ForwardTarget:
    """Where a platform's channel batches go (``App(forward_publishes=[...])``, sections §8.4).

    ``url`` is the host's publish endpoint (``https://shop.example.com/ui/_viewdat/remote/acme/
    publish``); ``key`` is the key to sign with, which the host lists in the remote's
    ``publish_keys``. ``channels`` says which channels to forward: names, or prefixes ending in
    ``*`` (default: every channel). ``path(channel)`` is the platform path actions in a forwarded
    batch post to (default ``"/"``). ``transport`` sends the request (default:
    ``default_transport()``)."""

    url: str
    key: RemoteKey | tuple[str, str]
    channels: Sequence[str] | None = None
    path: Callable[[str], str] | None = None
    transport: Transport | None = None

    def takes(self, channel: str) -> bool:
        """Whether this target takes ``channel``: listed by name, or by a prefix ending in
        ``*``."""
        if self.channels is None:
            return True
        return any(
            channel.startswith(p[:-1]) if p.endswith("*") else p == channel for p in self.channels
        )


# ── Rewriting (sections §8.2) ───────────────────────────────────────────────


def _obj(v: Any) -> bool:
    return isinstance(v, Mapping)


class Rewriter:
    """Rewrites platform output into namespace ``ns``, for actions that post to platform path
    ``path``."""

    __slots__ = ("ns", "path")

    def __init__(self, ns: str, path: str) -> None:
        self.ns = ns
        self.path = path

    def _key(self, k: str) -> str:
        return f"{self.ns}/{k}"

    def value(self, v: Any) -> Any:
        """A Value: ``$state`` keys, recursively; ``$literal`` and ``$env`` untouched."""
        if isinstance(v, list):
            return [self.value(x) for x in v]
        if not _obj(v):
            return v
        if "$literal" in v or "$env" in v:
            return v
        if isinstance(v.get("$state"), str):
            return {**v, "$state": self._key(v["$state"])}
        return {k: self.value(x) for k, x in v.items()}

    def _values(self, m: Any) -> Any:
        if not _obj(m):
            return m
        return {self._key(k): self.value(v) for k, v in m.items()}

    def node(self, n: Any) -> Any:
        """A node and everything in it."""
        if not _obj(n):
            return n
        out: dict[str, Any] = {}
        for k, v in n.items():
            if k == "$src":
                continue
            if k == "id" and isinstance(v, str):
                out["id"] = self._key(v)
            elif k == "props" or k == "visible":
                out[k] = self.value(v)
            elif k == "on":
                out["on"] = self._handlers(v)
            elif k == "children":
                out["children"] = [self.node(c) for c in v] if isinstance(v, list) else v
            elif k == "slots" and _obj(v):
                out["slots"] = {
                    s: [self.node(c) for c in lst] if isinstance(lst, list) else lst
                    for s, lst in v.items()
                }
            elif k == "fallback":
                out["fallback"] = self.node(v)
            else:
                out[k] = v
        return out

    def _handlers(self, on: Any) -> Any:
        if not _obj(on):
            return on
        return {e: None if a is None else self.action(a) for e, a in on.items()}

    def action(self, a: Any) -> Any:
        """An action and everything in it."""
        if not _obj(a):
            return a
        out: dict[str, Any] = {k: v if k == "do" else self.value(v) for k, v in a.items()}
        d = a.get("do")
        if d == "server":
            if isinstance(a.get("event"), str):
                out["event"] = self._key(a["event"])
            send = a.get("send")
            if isinstance(send, list):
                out["send"] = [self._key(k) if isinstance(k, str) else k for k in send]
            elif "send" in a:
                out["send"] = send
            if isinstance(a.get("pending"), str):
                out["pending"] = self._key(a["pending"])
            sid = a.get("sectionId")
            out["sectionId"] = f"{self.path}#{sid}" if isinstance(sid, str) else self.path
            if isinstance(a.get("optimistic"), list):
                out["optimistic"] = self.ops(a["optimistic"])
            if "onError" in a:
                out["onError"] = self.action(a["onError"])
            for k in ("sealed", "concurrency", "concurrencyKey", "debounce", "once"):
                if k in a:
                    out[k] = a[k]
        elif d == "setState":
            out["values"] = self._values(a.get("values"))
        elif d == "toggleState":
            if isinstance(a.get("key"), str):
                out["key"] = self._key(a["key"])
        elif d == "refresh":
            if isinstance(a.get("keep"), list):
                out["keep"] = [self._key(k) if isinstance(k, str) else k for k in a["keep"]]
            if "within" in a:
                out["within"] = a["within"]
        elif d == "apply":
            if isinstance(a.get("ops"), list):
                out["ops"] = self.ops(a["ops"])
        elif d == "sequence":
            if isinstance(a.get("actions"), list):
                out["actions"] = [self.action(x) for x in a["actions"]]
        if "once" in a:
            out["once"] = a["once"]
        return out

    def _at(self, at: Any) -> Any:
        if not _obj(at):
            return at
        if isinstance(at.get("before"), str):
            return {"before": self._key(at["before"])}
        if isinstance(at.get("after"), str):
            return {"after": self._key(at["after"])}
        return at

    def op(self, o: Any) -> Any:
        """One op; ``None`` for the ops the host owns (``meta``, ``theme``, ``root``)."""
        if not _obj(o):
            return o
        out = dict(o)
        kind = o.get("op")
        if kind in ("meta", "theme", "root"):
            return None
        if kind == "replace":
            out["id"] = self._key(_str(o.get("id")))
            out["node"] = self.node(o.get("node"))
        elif kind == "update":
            out["id"] = self._key(_str(o.get("id")))
            if "props" in o:
                out["props"] = self.value(o["props"])
            if "visible" in o:
                out["visible"] = self.value(o["visible"])
            if "on" in o:
                out["on"] = self._handlers(o["on"])
        elif kind == "insert":
            out["parent"] = self._key(_str(o.get("parent")))
            if "at" in o:
                out["at"] = self._at(o["at"])
            if isinstance(o.get("nodes"), list):
                out["nodes"] = [self.node(n) for n in o["nodes"]]
        elif kind == "remove":
            out["id"] = self._key(_str(o.get("id")))
        elif kind == "move":
            out["id"] = self._key(_str(o.get("id")))
            out["parent"] = self._key(_str(o.get("parent")))
            if "at" in o:
                out["at"] = self._at(o["at"])
        elif kind == "setState":
            out["values"] = self._values(o.get("values"))
        elif kind == "run":
            out["action"] = self.action(o.get("action"))
        elif kind == "subscribe" or kind == "unsubscribe":
            out["channel"] = self._key(_str(o.get("channel")))
        return out

    def ops(self, lst: Sequence[Any]) -> list[Any]:
        """A list of ops, without the ones the host owns."""
        return [r for r in (self.op(o) for o in lst) if r is not None]

    def document(self, doc: Mapping[str, Any]) -> dict[str, Any]:
        """The parts of a document the host keeps: ``{"root", "state", "channels"}``."""
        state = self._values(doc["state"]) if _obj(doc.get("state")) else {}
        chs = doc.get("channels")
        channels = (
            [self._key(c) for c in chs if isinstance(c, str)] if isinstance(chs, list) else []
        )
        root = doc.get("root")
        return {
            "root": None if root is None else self.node(root),
            "state": state,
            "channels": channels,
        }


def _str(v: Any) -> str:
    return v if isinstance(v, str) else "undefined" if v is None else str(v)


_BAD_PATH = re.compile(r"[\\#\x00-\x1f\x7f]")


def parse_envelope(section_id: Any) -> tuple[str, str | None]:
    """Splits the ``sectionId`` of a forwarded event into the platform path and the platform's
    own sectionId (sections §8.3). Raises ``400 invalid_request`` for anything else."""
    if not isinstance(section_id, str):
        raise _invalid(
            "a remote event carries its platform path in sectionId, and this one has none"
        )
    path, hash_, sid = section_id.partition("#")
    if not path.startswith("/") or path.startswith("//") or _BAD_PATH.search(path):
        raise _invalid(
            'a remote event\'s platform path must start with a single "/" and hold no "#", "\\", '
            "or control characters"
        )
    return path, sid if hash_ else None


def _invalid(message: str) -> ViewdatError:
    return ViewdatError("invalid_request", message, status=400)


def _failed(message: str) -> ViewdatError:
    return ViewdatError("remote_failed", message, status=502)


# ── What a request's remote sections add (sections §8.1) ────────────────────


@dataclass(slots=True)
class RemoteSink:
    """Collected on the request context while sections render; merged into the response once
    they have."""

    state: dict[str, Any] = field(default_factory=dict)
    channels: list[str] = field(default_factory=list)
    no_store: bool = False
    #: The smallest ``max-age`` of the platform answers; 0 for ``no-cache`` or none. ``None``
    #: until one was loaded.
    max_age: int | None = None
    varies: list[Dimension] = field(default_factory=list)
    #: The state keys and channels already in the response (``s:key``, ``c:channel``).
    sent: set[str] = field(default_factory=set)

    @property
    def used(self) -> bool:
        """Whether a platform answered while rendering (its caching applies)."""
        return self.max_age is not None or self.no_store

    def drain(self) -> tuple[dict[str, Any], list[str]]:
        """The state and channels not yet in the response, marked as sent."""
        state: dict[str, Any] = {}
        for k, v in self.state.items():
            if f"s:{k}" not in self.sent:
                self.sent.add(f"s:{k}")
                state[k] = v
        channels = [c for c in self.channels if f"c:{c}" not in self.sent]
        for c in channels:
            self.sent.add(f"c:{c}")
        return state, channels


def sink_ops(sink: RemoteSink | None) -> list[Op]:
    """The ops a sink adds after an event answer, published batch, or deferred part: state,
    then channels."""
    if sink is None:
        return []
    state, channels = sink.drain()
    out: list[Op] = []
    if state:
        out.append({"op": "setState", "values": state})
    for channel in channels:
        out.append({"op": "subscribe", "channel": channel})
    return out


def with_sink[D: Mapping[str, Any]](doc: D, sink: RemoteSink | None) -> D:
    """Merges a sink's state and channels into a document (the document's own keys win)."""
    if sink is None:
        return doc
    state, channels = sink.drain()
    if not state and not channels:
        return doc
    out = dict(doc)
    if state:
        out["state"] = {**state, **(doc.get("state") or {})}
    own = list(doc.get("channels") or ())
    if channels:
        out["channels"] = [*own, *(c for c in channels if c not in own)]
    return out  # type: ignore[return-value]


_HEADER_DIMENSION: dict[str, Dimension] = {
    "viewdat-locale": "locale",
    "viewdat-timezone": "timezone",
    "viewdat-platform": "platform",
    "viewdat-catalog": "catalog",
    "authorization": "user",
    "cookie": "user",
}
_MAX_AGE = re.compile(r"(?:^|,)\s*max-age=(\d+)")
_AGES = re.compile(r"\b(s-maxage|max-age)=(\d+)", re.I)


def _note_caching(sink: RemoteSink, headers: Mapping[str, str]) -> None:
    """Folds a platform answer's caching into the sink: no more shareable than the answer."""
    cc = (headers.get("cache-control") or "").lower()
    directives = [d.strip() for d in cc.split(",")]
    if "no-store" in directives:
        sink.no_store = True
    if "private" in directives and "user" not in sink.varies:
        sink.varies.append("user")
    m = _MAX_AGE.search(cc)
    age = 0 if "no-cache" in directives or m is None else int(m.group(1))
    sink.max_age = age if sink.max_age is None else min(sink.max_age, age)
    for h in (headers.get("vary") or "").split(","):
        d = _HEADER_DIMENSION.get(h.strip().lower())
        if d is not None and d not in sink.varies:
            sink.varies.append(d)


def merged_cache(cache: str | None, sink: RemoteSink) -> str | None:
    """The host's ``Cache-Control`` value after its remote sections (sections §8.1)."""
    if sink.no_store:
        return "no-store"
    if not cache:
        return cache
    limit = sink.max_age or 0
    if limit == 0:
        return None  # the platform's answer is revalidated every time: so is the host's
    return _AGES.sub(lambda m: f"{m.group(1)}={min(int(m.group(2)), limit)}", cache)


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
        self._transport = transport if transport is not None else default_transport(timeout)
        self._info = info

    async def view(self, ctx: Context, path: str) -> dict[str, Any] | None:
        """Loads the platform view at ``path`` and returns it as the section's output (sections
        §8.1), or ``None`` when there is nothing to show: the platform view is empty, or the
        visitor's app doesn't have the platform's catalog part. A failure raises
        ``502 remote_failed`` (the reference's ``fallback`` applies)."""
        # What the host's response varies on comes from the platform's answer (its ``Vary``),
        # not from what is forwarded.
        ctx = unguarded(ctx)
        if not path.startswith("/") or path.startswith("//"):
            raise ValueError(f'remote "{self.ns}": a path starts with a single "/"')
        headers = await self._request_headers(ctx)
        if headers is None:
            return None
        res = await self._send(
            "GET", f"{self.base_url}{path}", {**headers, "Accept": "application/json"}, None
        )
        if res.status != 200 and res.status != 204:
            raise _failed(f"GET {path} answered {res.status}")
        # Only an answer that is shown counts: a failure's fallback is the host's own.
        sink: RemoteSink | None = ctx._remote_sink
        if sink is not None:
            _note_caching(sink, res.headers)
        if res.status == 204:
            return None
        try:
            doc = _json.loads(res.body)
        except ValueError:
            raise _failed(f"GET {path} answered something that isn't JSON") from None
        if not isinstance(doc, dict) or "root" not in doc:
            raise _failed(f"GET {path} answered something that isn't a document")
        p = doc.get("path")
        rewritten = Rewriter(self.ns, p if isinstance(p, str) else path).document(doc)
        if sink is not None:
            for k, v in rewritten["state"].items():
                sink.state.setdefault(k, v)
            for ch in rewritten["channels"]:
                if ch not in sink.channels:
                    sink.channels.append(ch)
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
        self, method: str, url: str, headers: Mapping[str, str], body: bytes | None
    ) -> RemoteResponse:
        try:
            async with asyncio.timeout(self.timeout):
                return await self._transport(method, url, headers, body)
        except Exception as e:
            why = str(e) or type(e).__name__
            raise _failed(f"{method} {url} failed: {why}") from e

    async def forward(
        self, ctx: Context, req: Mapping[str, Any], idempotency_key: str | None
    ) -> list[Op]:
        """Forwards an event of this remote (``ns/event``) to the platform and answers with its
        ops, rewritten (sections §8.3). Errors are raised as the platform answered them."""
        ctx = unguarded(ctx)
        path, sid = parse_envelope(req.get("sectionId"))
        headers = await self._request_headers(ctx)
        if headers is None:
            raise ViewdatError(
                "unknown_event", f"this app version doesn't have {self.part}", status=400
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
        h = {**headers, "Content-Type": "application/json"}
        if idempotency_key:
            h["Viewdat-Idempotency-Key"] = idempotency_key
        res = await self._send("POST", f"{self.base_url}{path}", h, dumps(body))
        try:
            answer = _json.loads(res.body)
        except ValueError:
            raise _failed(
                f"POST {path} answered {res.status} with something that isn't JSON"
            ) from None
        rw = Rewriter(self.ns, path)
        ops = (
            rw.ops(answer["ops"])
            if isinstance(answer, dict) and isinstance(answer.get("ops"), list)
            else None
        )
        if 200 <= res.status < 300:
            if ops is None:
                raise _failed(f"POST {path} answered without ops")
            return ops
        error = answer.get("error") if isinstance(answer, dict) else None
        error = error if isinstance(error, dict) else {}
        code = error.get("code")
        message = error.get("message")
        raise ViewdatError(
            code if isinstance(code, str) else f"http_{res.status}",
            message if isinstance(message, str) else f"the platform answered {res.status}",
            status=res.status,
            ops=ops,
        )

    def received(self, signature: str | None, body: bytes) -> tuple[str, list[Op]]:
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
            raise _invalid("the batch isn't JSON") from None
        if (
            not isinstance(batch, dict)
            or not isinstance(batch.get("channel"), str)
            or not isinstance(batch.get("ops"), list)
        ):
            raise _invalid("a batch is { channel, ops, path? }")
        path = batch["path"] if isinstance(batch.get("path"), str) else "/"
        parse_envelope(path)  # the same rules as an event's platform path
        return f"{self.ns}/{batch['channel']}", Rewriter(self.ns, path).ops(batch["ops"])

    def __repr__(self) -> str:
        return f"<Remote {self.ns} {self.base_url}>"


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
