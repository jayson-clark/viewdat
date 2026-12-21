"""Remote sections' internals (spec/sections.md §8): rewriting a platform's output into the
remote's namespace, platform paths, and what a request's remote sections add to its response.
The public API is in ``viewdat.remote``."""

from __future__ import annotations

import asyncio
import re
from collections.abc import Mapping, Sequence
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any
from urllib.parse import unquote_to_bytes

from ._encode import OPTIMISTIC_OPS
from ._errors import ViewdatError
from ._types import Dimension, Op

if TYPE_CHECKING:
    from .remote import RemoteResponse, Transport

# ── Rewriting (sections §8.2) ───────────────────────────────────────────────


def _obj(v: Any) -> bool:
    return isinstance(v, Mapping)


#: The field an action of each built-in kind can't do without.
_REQUIRED = {
    "server": "event",
    "setState": "values",
    "toggleState": "key",
    "navigate": "to",
    "openUrl": "url",
    "apply": "ops",
    "sequence": "actions",
}


def _malformed(what: str, got: Any) -> ViewdatError:
    return failed(f"the platform's output is malformed ({what}): {got!r:.200}")


def _list(v: Any, what: str) -> list[Any]:
    if not isinstance(v, list):
        raise _malformed(what, v)
    return v


class Rewriter:
    """Rewrites platform output into namespace ``ns``, for actions that post to platform path
    ``path``."""

    __slots__ = ("ns", "path")

    def __init__(self, ns: str, path: str) -> None:
        self.ns = ns
        self.path = path

    def _key(self, k: str) -> str:
        return f"{self.ns}/{k}"

    def _name(self, v: Any, what: str) -> str:
        """The platform's name for something of its own (an id, a key, an event, a channel), in
        the namespace."""
        if not isinstance(v, str):
            raise _malformed(what, v)
        return self._key(v)

    def _keys(self, lst: Any, what: str) -> list[str]:
        return [self._name(k, what) for k in _list(lst, what)]

    def _props(self, v: Any) -> Any:
        if not _obj(v):
            raise _malformed("props", v)
        return self.value(v)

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
            raise _malformed("values", m)
        return {self._key(k): self.value(v) for k, v in m.items()}

    def node(self, n: Any) -> dict[str, Any] | None:
        """A node and everything in it, or ``None`` for anything that isn't one. Only nodes pass:
        the platform's output is wire output, so a section reference (or a defer) in it would have
        the host render its own sections with the visitor's context."""
        if not _obj(n) or not isinstance(n.get("type"), str):
            return None
        out: dict[str, Any] = {}
        for k, v in n.items():
            if k == "$src":
                continue
            if k == "id":
                out["id"] = self._name(v, "id")
            elif k == "props":
                out["props"] = self._props(v)
            elif k == "visible":
                out["visible"] = self.value(v)
            elif k == "on":
                out["on"] = self._handlers(v)
            elif k == "children":
                out["children"] = self._nodes(v)
            elif k == "slots":
                if not _obj(v):
                    raise _malformed("slots", v)
                out["slots"] = {s: self._nodes(lst) for s, lst in v.items()}
            elif k == "fallback":
                f = self.node(v)
                if f is not None:
                    out["fallback"] = f
            else:
                out[k] = v
        return out

    def _nodes(self, lst: Any) -> list[dict[str, Any]]:
        nodes = (self.node(c) for c in _list(lst, "a list of nodes"))
        return [r for r in nodes if r is not None]

    def _handlers(self, on: Any) -> Any:
        if not _obj(on):
            raise _malformed("on", on)
        return {e: None if a is None else self.action(a) for e, a in on.items()}

    def action(self, a: Any) -> Any:
        """An action and everything in it."""
        if not _obj(a) or not isinstance(a.get("do"), str):
            raise _malformed("an action", a)
        kind = a["do"]
        required = _REQUIRED.get(kind)
        if required is not None and required not in a:
            raise _malformed(f"a {kind} action without {required}", a)
        out = {k: self._action_field(kind, k, v) for k, v in a.items()}
        if kind == "server":
            # ``seal`` asks the server that writes an action to seal it: on the wire it means
            # nothing, and here it would be the host's key.
            out.pop("seal", None)
            sid = a.get("sectionId")
            out["sectionId"] = f"{self.path}#{sid}" if isinstance(sid, str) else self.path
        return out

    def _action_field(self, kind: Any, k: str, v: Any) -> Any:
        """One field of an action of kind ``kind``: names it holds are namespaced, ops and
        actions rewritten, the rest are Values."""
        if k == "do" or k == "once":
            return v
        if kind == "server":
            if k == "event" or k == "pending":
                return self._name(v, k)
            if k == "send":
                return v if isinstance(v, str) else self._keys(v, k)
            if k == "optimistic":
                for o in _list(v, k):
                    if not _obj(o) or o.get("op") not in OPTIMISTIC_OPS:
                        raise _malformed("an optimistic op", o)
                return self.ops(v)
            if k == "onError":
                return self.action(v)
            if k in ("sealed", "concurrency", "concurrencyKey", "debounce", "sectionId"):
                return v
        elif kind == "setState":
            if k == "values":
                return self._values(v)
        elif kind == "toggleState":
            if k == "key":
                return self._name(v, k)
        elif kind == "refresh":
            if k == "keep":
                return self._keys(v, k)
            if k == "within":
                return v
        elif kind == "apply":
            if k == "ops":
                return self.ops(_list(v, k))
        elif kind == "sequence":
            if k == "actions":
                return [self.action(x) for x in _list(v, k)]
        return self.value(v)

    def _at(self, at: Any) -> Any:
        if not _obj(at):
            return at
        if isinstance(at.get("before"), str):
            return {"before": self._key(at["before"])}
        if isinstance(at.get("after"), str):
            return {"after": self._key(at["after"])}
        return at

    def op(self, o: Any) -> Any:
        """One op; ``None`` for the ops the host owns (``meta``, ``theme``, ``root``) and for a
        ``replace`` whose node isn't one."""
        if not _obj(o) or not isinstance(o.get("op"), str):
            raise _malformed("an op", o)
        out = dict(o)
        kind = o["op"]
        if kind in ("meta", "theme", "root"):
            return None
        if kind not in _OP_NAMES:
            raise _malformed("an op", o)
        for name in _OP_NAMES[kind]:
            out[name] = self._name(o.get(name), name)
        if kind == "replace":
            out["node"] = self.node(o.get("node"))
            if out["node"] is None:
                return None
        elif kind == "update":
            if "props" in o:
                out["props"] = self._props(o["props"])
            if "visible" in o:
                out["visible"] = self.value(o["visible"])
            if "on" in o:
                out["on"] = self._handlers(o["on"])
        elif kind == "insert":
            if "at" in o:
                out["at"] = self._at(o["at"])
            out["nodes"] = self._nodes(o.get("nodes"))
        elif kind == "move":
            if "at" in o:
                out["at"] = self._at(o["at"])
        elif kind == "setState":
            out["values"] = self._values(o.get("values"))
        elif kind == "run":
            out["action"] = self.action(o.get("action"))
            if out["action"]["do"] == "server":
                raise _malformed("a run op with a server action", o)
        return out

    def ops(self, lst: Sequence[Any]) -> list[Any]:
        """A list of ops, without the ones the host owns."""
        return [r for r in (self.op(o) for o in lst) if r is not None]

    def document(self, doc: Mapping[str, Any]) -> dict[str, Any]:
        """The parts of a document the host keeps: ``{"root", "state", "channels"}``. The root is
        ``None`` for an empty view, or a root that isn't a node."""
        state = self._values(doc["state"]) if _obj(doc.get("state")) else {}
        chs = doc.get("channels")
        channels = (
            [self._key(c) for c in chs if isinstance(c, str)] if isinstance(chs, list) else []
        )
        return {"root": self.node(doc.get("root")), "state": state, "channels": channels}


#: The ops of a platform the host keeps, with the fields of each that name an id or channel.
_OP_NAMES: dict[Any, tuple[str, ...]] = {
    "replace": ("id",),
    "update": ("id",),
    "insert": ("parent",),
    "remove": ("id",),
    "move": ("id", "parent"),
    "subscribe": ("channel",),
    "unsubscribe": ("channel",),
    "setState": (),
    "run": (),
}


# ── Platform paths (sections §8) ────────────────────────────────────────────

_BAD_PATH = re.compile(r"[\\#\x00-\x1f\x7f]")
#: A ``%`` that doesn't start an escape: refused, as a strict decoder would.
_BAD_ESCAPE = re.compile(r"%(?![0-9A-Fa-f]{2})")
_SEGMENTS = re.compile(r"[/\\]")


def is_platform_path(path: Any) -> bool:
    """Whether ``path`` is a platform path (sections §8): it starts with a single ``/``, holds no
    ``#``, ``\\``, or control character, and no segment of it is ``.`` or ``..``, percent-encoded
    or not, so the host's requests never leave the platform's base URL."""
    if (
        not isinstance(path, str)
        or not path.startswith("/")
        or path.startswith("//")
        or _BAD_PATH.search(path)
    ):
        return False
    p = path.partition("?")[0]
    if _BAD_ESCAPE.search(p):
        return False
    try:
        decoded = unquote_to_bytes(p).decode("utf-8")
    except UnicodeDecodeError:
        return False
    return not any(s == "." or s == ".." for s in _SEGMENTS.split(decoded))


def split_section_id(section_id: Any) -> tuple[str, str | None]:
    """Splits the ``sectionId`` of a forwarded event into the platform path and the platform's
    own sectionId (sections §8.3). Raises ``400 invalid_request`` for anything else."""
    if not isinstance(section_id, str):
        raise invalid(
            "a remote event carries its platform path in sectionId, and this one has none"
        )
    path, hash_, sid = section_id.partition("#")
    if not is_platform_path(path):
        raise invalid(f'"{path}" isn\'t a platform path (sections §8.3)')
    return path, sid if hash_ else None


def invalid(message: str) -> ViewdatError:
    return ViewdatError("invalid_request", message, status=400)


def failed(message: str) -> ViewdatError:
    return ViewdatError("remote_failed", message, status=502)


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


# ── What a request's remote sections add (sections §8.1) ────────────────────


@dataclass(slots=True)
class RemoteSink:
    """Collected on the request context while sections render; merged into the response once
    they have. Set only in apps with remotes."""

    #: State and channels not yet in the response: taken by ``with_sink_ops``/``with_sink``.
    state: dict[str, Any] = field(default_factory=dict)
    channels: list[str] = field(default_factory=list)
    no_store: bool = False
    #: The smallest ``max-age`` of the platform answers; 0 for ``no-cache`` or none. ``None``
    #: until one was loaded.
    max_age: int | None = None
    varies: list[Dimension] = field(default_factory=list)

    @property
    def used(self) -> bool:
        """Whether a platform answered while rendering (its caching applies)."""
        return self.max_age is not None or self.no_store

    def take(self) -> tuple[dict[str, Any], list[str]]:
        """Takes the state and channels the sink holds, so each goes into the response once."""
        taken = self.state, self.channels
        self.state = {}
        self.channels = []
        return taken


def with_sink_ops(ops: list[Op], sink: RemoteSink | None) -> list[Op]:
    """Appends what a sink holds to the ops of an event answer, published batch, or deferred
    part: its state, then its channels. ``ops`` itself is returned when there is nothing to
    add."""
    if sink is None or (not sink.state and not sink.channels):
        return ops
    state, channels = sink.take()
    out = list(ops)
    if state:
        out.append({"op": "setState", "values": state})
    for channel in channels:
        out.append({"op": "subscribe", "channel": channel})
    return out


def with_sink[D: Mapping[str, Any]](doc: D, sink: RemoteSink | None) -> D:
    """Merges a sink's state and channels into a document (the document's own keys win)."""
    if sink is None or (not sink.state and not sink.channels):
        return doc
    state, channels = sink.take()
    out = dict(doc)
    if state:
        out["state"] = {**state, **(doc.get("state") or {})}
    own = list(doc.get("channels") or ())
    added = [c for c in channels if c not in own]
    if added:
        out["channels"] = [*own, *added]
    return out  # type: ignore[return-value]


#: ``Vary`` headers of a platform answer, as the dimensions they vary on.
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


def note_caching(sink: RemoteSink, headers: Mapping[str, str], sent: Mapping[str, str]) -> None:
    """Folds a platform answer's caching into the sink: no more shareable than the answer to the
    headers ``sent``."""
    cc = (headers.get("cache-control") or "").lower()
    directives = [d.strip().partition("=")[0] for d in cc.split(",")]
    if "no-store" in directives:
        sink.no_store = True
    if "private" in directives and "user" not in sink.varies:
        sink.varies.append("user")
    m = _MAX_AGE.search(cc)
    age = 0 if "no-cache" in directives or m is None else int(m.group(1))
    sink.max_age = age if sink.max_age is None else min(sink.max_age, age)
    # Every response of the host's varies on the protocol itself.
    custom = {k.lower() for k in sent} - {"viewdat-protocol", "accept"}
    for h in (headers.get("vary") or "").split(","):
        name = h.strip().lower()
        d = _HEADER_DIMENSION.get(name)
        if name == "*":
            sink.no_store = True  # nothing the host could name covers it
        elif d is None and name in custom:
            d = "user"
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
