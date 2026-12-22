"""Remote sections' internals (spec/sections.md §8): rewriting a platform's output into the
remote's namespace, platform paths, and what a request's remote sections add to its response.
The public API is in ``viewdat.remote``."""

from __future__ import annotations

import asyncio
import re
from collections.abc import Awaitable, Callable, Collection, Container, Mapping, Sequence
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any, TypeGuard
from urllib.parse import quote, unquote_to_bytes

from ._encode import OPTIMISTIC_OPS, sends_event
from ._errors import Logger, ViewdatError
from ._http import dumps
from ._sse import valid_channel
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


#: How far a document or an op may nest (its objects and lists): deeper ones would overflow a
#: stack somewhere down the line.
MAX_DEPTH = 120

#: What a platform's output may come to (sections §8.2). A client refuses a whole document or
#: batch past its own limits (protocol §11), so these leave the host room for its part of the
#: page. Those of nodes, bytes, and channels hold for all the remote sections of a response
#: together.
MAX_NODES = 7500
MAX_BYTES = 768 * 1024
MAX_TREE_DEPTH = 32
MAX_OPS = 1000
#: Channels, and their length percent-encoded: a page has one stream, whose URL names the host's
#: too.
MAX_CHANNELS = 50
MAX_CHANNEL_BYTES = 4096
#: In UTF-8 bytes. A platform path is copied into every action of its view.
MAX_PATH = 2048


@dataclass(slots=True)
class Size:
    """What a platform's output comes to."""

    nodes: int = 0
    bytes: int = 0

    def __add__(self, other: Size) -> Size:
        return Size(self.nodes + other.nodes, self.bytes + other.bytes)

    def check(self) -> None:
        if self.nodes > MAX_NODES:
            raise _too_large(f"{MAX_NODES} nodes")
        if self.bytes > MAX_BYTES:
            raise _too_large(f"{MAX_BYTES} bytes")


def _too_large(limit: str) -> ViewdatError:
    return failed(f"the platform's output has more than {limit}")


def check_channels(channels: Collection[str]) -> None:
    """Refuses more (distinct) channels than remote sections may add to a page's stream."""
    if len(channels) > MAX_CHANNELS:
        raise _too_large(f"{MAX_CHANNELS} channels")
    if sum(len(quote(c, safe="!~*'()")) for c in channels) > MAX_CHANNEL_BYTES:
        raise _too_large(f"{MAX_CHANNEL_BYTES} bytes of channel names")


#: The members each kind of reference may have (protocol §4), itself included.
_REFERENCES: tuple[tuple[str, frozenset[str]], ...] = (
    ("$literal", frozenset(("$literal",))),
    ("$state", frozenset(("$state", "eq", "not"))),
    ("$env", frozenset(("$env", "eq", "not", "min"))),
)


def _is_reference(v: Mapping[str, Any]) -> bool:
    """Whether ``v``, an object with a ``$`` key, is a reference or a literal as protocol §4
    defines them."""
    for kind, members in _REFERENCES:
        if kind in v:
            return (kind == "$literal" or isinstance(v[kind], str)) and members.issuperset(v)
    return False


def _list(v: Any, what: str) -> list[Any]:
    if not isinstance(v, list):
        raise _malformed(what, v)
    return v


def _fields(v: Any, what: str) -> Mapping[str, Any]:
    """An object whose members are named (props, handlers, slots, an action): a ``$`` key would
    make it a reference."""
    if not _obj(v) or any(k.startswith("$") for k in v):
        raise _malformed(what, v)
    return v


def _typed(v: Any, types: type | tuple[type, ...], what: str) -> Any:
    if not isinstance(v, types) or (types is not bool and isinstance(v, bool)):
        raise _malformed(what, v)
    return v


def _check_depth(v: Any, what: str, left: int = MAX_DEPTH) -> None:
    if isinstance(v, (dict, list)):
        if left == 0:
            raise failed(
                f"the platform's output is malformed ({what} nested more than {MAX_DEPTH} deep)"
            )
        for x in v.values() if isinstance(v, dict) else v:
            _check_depth(x, what, left - 1)


def _check_plain(v: Any) -> None:
    """Refuses a reference in a document's ``state``, which is plain JSON (protocol §5)."""
    if isinstance(v, list):
        for x in v:
            _check_plain(x)
    elif _obj(v) and "$literal" not in v:
        if "$state" in v or "$env" in v:
            raise _malformed("a reference in state", v)
        for x in v.values():
            _check_plain(x)


def _measure(n: Mapping[str, Any], size: Size, ids: set[str] | None, depth: int = 1) -> None:
    """Counts the nodes of ``n`` into ``size``. With ``ids``, one used twice is refused
    (protocol §3.2)."""
    if depth > MAX_TREE_DEPTH:
        raise _too_large(f"{MAX_TREE_DEPTH} levels of nodes")
    size.nodes += 1
    if ids is not None and "id" in n:
        if n["id"] in ids:
            raise _malformed("a duplicate id", n["id"])
        ids.add(n["id"])
    for c in n.get("children", ()):
        _measure(c, size, ids, depth + 1)
    for lst in n.get("slots", {}).values():
        for c in lst:
            _measure(c, size, ids, depth + 1)
    if "fallback" in n:
        _measure(n["fallback"], size, ids, depth + 1)


class RemoteIds:
    """The remote ids (``ns/...``) one response shows (sections §8.2): a client refuses a whole
    page, or an answer's ops, that has one twice."""

    __slots__ = ("_remotes", "_logger", "_shown", "_free", "_mine", "_placeholder")

    def __init__(
        self,
        remotes: Container[str],
        logger: Logger,
        shown: set[str] | None = None,
        placeholder: Callable[[], Awaitable[list[str]]] | None = None,
    ) -> None:
        self._remotes = remotes
        self._logger = logger
        self._shown: set[str] = set() if shown is None else shown
        #: For a deferred part: the ids of the placeholder it replaces, which it may use too.
        self._free: set[str] = set()
        #: The ids this document, answer, or part has taken.
        self._mine: set[str] = set()
        self._placeholder = placeholder

    def over(self, placeholder: Callable[[], Awaitable[list[str]]]) -> RemoteIds:
        """For the part of a progressive response that replaces a placeholder with the ids
        ``placeholder`` gives: it may use those too."""
        return RemoteIds(self._remotes, self._logger, self._shown, placeholder)

    async def ready(self) -> None:
        """Before a part takes ids: the document has taken its own, so what it shows never
        depends on how fast the part is."""
        if self._placeholder is not None:
            ids = await self._placeholder()
            self._placeholder = None
            self._free.update(ids)

    def replaced(self) -> None:
        """The part is sent: what only its placeholder showed is gone."""
        self._shown -= self._free - self._mine
        self._free.clear()

    def dropped(self) -> None:
        """What the part rendered isn't shown after all: its placeholder still is, or its
        fallback comes next."""
        self._release(set(self._mine))

    def _take(self, ids: Collection[str]) -> None:
        self._shown.update(ids)
        self._mine.update(ids)

    def _release(self, ids: set[str]) -> None:
        self._mine -= ids
        self._shown -= ids - self._free

    def remote(self, nid: Any) -> TypeGuard[str]:
        return isinstance(nid, str) and "/" in nid and nid.partition("/")[0] in self._remotes

    def _taken(self, nid: str) -> bool:
        return nid in self._shown and (nid in self._mine or nid not in self._free)

    def within(self, out: Any) -> list[str]:
        """The remote ids in ``out``. What a section reference or a defer in it shows isn't
        there yet."""
        if not isinstance(out, Mapping) or "type" not in out:
            return []
        ids = [out["id"]] if self.remote(out.get("id")) else []
        for c in out.get("children") or ():
            ids += self.within(c)
        for lst in (out.get("slots") or {}).values():
            for c in lst or ():
                ids += self.within(c)
        return ids + self.within(out.get("fallback"))

    def claim(self, out: Any) -> Callable[[], None]:
        """Takes the ids in the output of a section or a deferred part, which fails when one of
        them is shown already. Returns how to give them back, for output that isn't shown after
        all."""
        ids: set[str] = set()
        for nid in self.within(out):
            if nid in ids or self._taken(nid):
                raise failed(f'another remote section of this response already has the id "{nid}"')
            ids.add(nid)
        self._take(ids)
        return lambda: self._release(ids)

    def own(self, n: Any, name: str | None = None) -> Any:
        """Takes the ids in nodes the host wrote itself, with what ``ctx.section()`` or
        ``remote.view()`` returned among them. There is no fallback to show in place of an id that
        comes again, so that node goes without one. ``name``: the id a ``replace`` is for, which
        its node has to have."""
        if not isinstance(n, Mapping) or "type" not in n:
            return n
        out: Any = n
        nid = n.get("id")
        if name is not None and nid != name and self.remote(name if nid is None else nid):
            out = {**n, "id": name}
            nid = name
        if self.remote(nid):
            if self._taken(nid):
                self._logger.error(
                    f'two nodes of one response have the remote id "{nid}": the second is sent '
                    "without it"
                )
                out = {k: v for k, v in out.items() if k != "id"}
            else:
                self._take((nid,))
        if n.get("children") and (c := self._own_all(n["children"])) is not n["children"]:
            out = {**out, "children": c}
        if slots := n.get("slots"):
            owned = {k: self._own_all(v) if v else v for k, v in slots.items()}
            if any(owned[k] is not slots[k] for k in slots):
                out = {**out, "slots": owned}
        if (fb := n.get("fallback")) and (f := self.own(fb)) is not fb:
            out = {**out, "fallback": f}
        return out

    def own_ops(self, ops: Sequence[Any]) -> list[Any]:
        """``own`` for the ops of a batch, in their order: an id is free again once an op took
        away the node that had it."""
        # Of each id the batch puts in the page, the id around it, and the other way round.
        around: dict[str, str | None] = {}
        inside: dict[str | None, list[str]] = {}

        def put(nid: str, parent: str | None) -> None:
            around[nid] = parent
            inside.setdefault(parent, []).append(nid)

        def place(n: Any, parent: str | None) -> None:
            if not isinstance(n, Mapping) or "type" not in n:
                return
            if (nid := n.get("id")) is not None:
                put(nid, parent)
                parent = nid
            for c in n.get("children") or ():
                place(c, parent)
            for lst in (n.get("slots") or {}).values():
                for c in lst or ():
                    place(c, parent)
            place(n.get("fallback"), parent)

        def gone(ids: list[str]) -> None:
            while ids:
                nid = ids.pop()
                lst = inside.pop(nid, ())
                around.pop(nid, None)
                self._release({nid})
                ids += [c for c in lst if c in around and around[c] == nid]

        out: list[Any] = []
        for o in ops:
            kind, target = o.get("op"), o.get("id")
            if kind == "insert":
                o = {**o, "nodes": [self.own(n) for n in o["nodes"]]}
                for n in o["nodes"]:
                    place(n, o.get("parent"))
            elif kind == "replace":
                parent = around.get(target) if target is not None else None
                if target is not None:
                    gone([target])
                node = self.own(o["node"], target)
                o = {**o, "node": node}
                if target is not None and isinstance(node, Mapping) and "type" in node:
                    node = {**node, "id": target}
                place(node, parent)
            elif kind == "root":
                gone(list(around))
                if o.get("node") is not None:
                    o = {**o, "node": self.own(o["node"])}
                    place(o["node"], None)
            elif kind == "remove" and target is not None:
                gone([target])
            elif kind == "move" and target in around:
                put(target, o.get("parent"))
            out.append(o)
        return out

    def _own_all(self, lst: Any) -> Any:
        out = [self.own(c) for c in lst]
        return lst if all(a is b for a, b in zip(out, lst, strict=True)) else out


class Rewriter:
    """Rewrites platform output into namespace ``ns``, for actions that post to platform path
    ``path``."""

    __slots__ = ("ns", "path", "_added")

    def __init__(self, ns: str, path: str) -> None:
        self.ns = ns
        self.path = path
        #: What the path has added so far, so that a small answer can't be made into a huge one.
        self._added = 0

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

    def _props(self, v: Any) -> dict[str, Any]:
        return {k: self.value(x) for k, x in _fields(v, "props").items()}

    def value(self, v: Any) -> Any:
        """A Value. Every ``$state`` in it is put in the namespace, and everything a component
        could dispatch (an object with a ``do``) is rewritten as the action it is. Both inside
        ``$literal`` too: a client resolves an action held in a prop when it renders and again
        when it is dispatched, so a literal's content may still be read as a reference."""
        return self._walk(v, False, True)

    def _walk(self, v: Any, literal: bool, actions: bool) -> Any:
        """``literal``: inside a ``$literal``, where other ``$`` keys are data. ``actions``:
        whether an object with a ``do`` is an action."""
        if isinstance(v, list):
            return [self._walk(x, literal, actions) for x in v]
        if not _obj(v):
            return v
        reference = not literal and any(k.startswith("$") for k in v)
        if reference:
            if not _is_reference(v):
                raise _malformed("a reference", v)
            if "$literal" in v:
                return {"$literal": self._walk(v["$literal"], True, actions)}
        if actions and "do" in v:
            do = v["do"]
            if isinstance(do, str):
                return self.action(v)
            # It could resolve to a string, and make this an action nobody rewrote.
            if isinstance(do, (dict, list)):
                raise _malformed("an action", v)
        out: dict[str, Any] = {}
        for k, x in v.items():
            if k == "$state":
                out[k] = self._name(x, k)
            elif reference and k == "eq":
                out[k] = x  # compared with, never resolved
            else:
                out[k] = self._walk(x, literal, actions)
        return out

    def _values(self, m: Any) -> Any:
        if not _obj(m):
            raise _malformed("values", m)
        return {self._key(k): self.value(v) for k, v in m.items()}

    def node(self, n: Any) -> dict[str, Any] | None:
        """A node and everything in it, or ``None`` for anything that isn't one. Only nodes pass:
        the platform's output is wire output, so a section reference (or a defer) in it would have
        the host render its own sections with the visitor's context. Only a node's own fields are
        kept."""
        if not _obj(n) or not isinstance(n.get("type"), str):
            return None
        out: dict[str, Any] = {"type": n["type"]}
        if "id" in n:
            out["id"] = self._name(n["id"], "id")
        if "props" in n:
            out["props"] = self._props(n["props"])
        if "visible" in n:
            out["visible"] = self.value(n["visible"])
        if "on" in n:
            out["on"] = self._handlers(n["on"])
        if "children" in n:
            out["children"] = self._nodes(n["children"])
        if "slots" in n:
            slots = _fields(n["slots"], "slots")
            out["slots"] = {s: self._nodes(lst) for s, lst in slots.items()}
        if "fallback" in n:
            f = self.node(n["fallback"])
            if f is not None:
                out["fallback"] = f
        return out

    def _nodes(self, lst: Any) -> list[dict[str, Any]]:
        nodes = (self.node(c) for c in _list(lst, "a list of nodes"))
        return [r for r in nodes if r is not None]

    def _handlers(self, on: Any, cleared: bool = False) -> Any:
        """``cleared``: whether ``null`` is allowed, which removes a handler in an ``update``."""
        return {
            e: None if cleared and a is None else self.action(a)
            for e, a in _fields(on, "on").items()
        }

    def action(self, a: Any) -> Any:
        """An action and everything in it."""
        if not _obj(a) or not isinstance(a.get("do"), str):
            raise _malformed("an action", a)
        kind = a["do"]
        required = _REQUIRED.get(kind)
        if required is not None and required not in a:
            raise _malformed(f"a {kind} action without {required}", a)
        out = {
            k: self._action_field(kind, k, v)
            for k, v in _fields(a, "an action").items()
            # ``seal`` asks the server that writes an action to seal it: on the wire it means
            # nothing, and here it would be the host's key.
            if not (kind == "server" and k == "seal")
        }
        if kind == "server":
            sid = a.get("sectionId")
            out["sectionId"] = f"{self.path}#{sid}" if isinstance(sid, str) else self.path
            self._added += len(self.path)
            if self._added > MAX_BYTES:
                raise _too_large(f"{MAX_BYTES} bytes")
        return out

    def _action_field(self, kind: str, k: str, v: Any) -> Any:
        """One field of an action of kind ``kind``: names it holds are namespaced, ops and
        actions rewritten, the rest are Values. What is kept as it is must have its plain type: a
        reference there would be resolved with the props around it."""
        if k == "do":
            return v
        if k == "once":
            return _typed(v, bool, k)
        if kind == "server":
            if k == "event" or k == "pending":
                return self._name(v, k)
            if k == "send":
                return v if isinstance(v, str) else self._keys(v, k)
            if k == "args":
                # They go back to the platform as they are: data, never dispatched.
                return self._walk(v, False, False)
            if k == "optimistic":
                for o in _list(v, k):
                    if (
                        not _obj(o)
                        or not isinstance(o.get("op"), str)
                        or o["op"] not in OPTIMISTIC_OPS
                    ):
                        raise _malformed("an optimistic op", o)
                return self.ops(v)
            if k == "onError":
                return self.action(v)
            if k in ("sealed", "concurrency", "concurrencyKey", "sectionId"):
                return _typed(v, str, k)
            if k == "debounce":
                return _typed(v, (int, float), k)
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
                return _typed(v, (int, float), k)
        elif kind == "apply":
            if k == "ops":
                return self.ops(_list(v, k))
        elif kind == "sequence":
            if k == "actions":
                return [self.action(x) for x in _list(v, k)]
        return self.value(v)

    def _at(self, at: Any) -> Any:
        if at == "start" or at == "end":
            return at
        if _obj(at):
            for side in ("before", "after"):
                if isinstance(at.get(side), str):
                    return {side: self._key(at[side])}
        raise _malformed("at", at)

    def op(self, o: Any) -> Any:
        """One op; ``None`` for the ops the host owns (``meta``, ``theme``, ``root``) and for a
        ``replace`` whose node isn't one. Only the op's own fields are kept: anything else in it
        (a ``do``, say) was never rewritten."""
        if not _obj(o) or not isinstance(o.get("op"), str):
            raise _malformed("an op", o)
        _check_depth(o, "an op")
        kind = o["op"]
        if kind in ("meta", "theme", "root"):
            return None
        if kind not in _OP_NAMES:
            raise _malformed("an op", o)
        out: dict[str, Any] = {"op": kind}
        for name in _OP_NAMES[kind]:
            v = o.get(name)
            out[name] = self._channel(v) if name == "channel" else self._name(v, name)
        if kind == "setState":
            out["values"] = self._values(o.get("values"))
            return out
        if kind == "run":
            out["action"] = self.action(o.get("action"))
            if sends_event(o["action"]):
                raise _malformed("a run op with a server action", o)
            return out
        if kind == "subscribe" or kind == "unsubscribe":
            return out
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
                out["on"] = self._handlers(o["on"], cleared=True)
        elif kind == "insert" or kind == "move":
            if "slot" in o:
                out["slot"] = _typed(o["slot"], str, "slot")
            if "at" in o:
                out["at"] = self._at(o["at"])
            if kind == "insert":
                out["nodes"] = self._nodes(o.get("nodes"))
        if "ifExists" in o:
            out["ifExists"] = _typed(o["ifExists"], bool, "ifExists")
        if "animate" in o:
            out["animate"] = self.value(o["animate"])
        return out

    def ops(self, lst: Sequence[Any]) -> list[Any]:
        """A list of ops, without the ones the host owns."""
        return [r for r in (self.op(o) for o in lst) if r is not None]

    def batch(self, lst: Sequence[Any]) -> list[Any]:
        """The ops of an answer or a batch, within the limits of one."""
        if len(lst) > MAX_OPS:
            raise _too_large(f"{MAX_OPS} ops")
        return self.fits(self.ops(lst))

    def fits(self, ops: list[Any]) -> list[Any]:
        """``ops`` themselves (rewritten ones), refused past the limits."""
        size = Size()
        for o in ops:
            for n in (o["node"],) if o["op"] == "replace" else o.get("nodes", ()):
                _measure(n, size, None)
        check_channels({o["channel"] for o in ops if o["op"] == "subscribe"})
        size.bytes = len(dumps(ops))
        size.check()
        return ops

    def document(self, doc: Mapping[str, Any], size: Size | None = None) -> dict[str, Any]:
        """The parts of a document the host keeps: ``{"root", "state", "channels"}``. The root is
        ``None`` for an empty view, or a root that isn't a node. What they come to is put in
        ``size``. What a client would refuse the whole page for is refused here: a duplicate id,
        a reference in ``state``, or too much of anything."""
        size = Size() if size is None else size
        _check_depth(doc, "a document")
        state: dict[str, Any] = {}
        if _obj(doc.get("state")):
            state = self._values(doc["state"])
            # Also as the client will read it: putting a key in the namespace can make a literal
            # an ordinary object.
            for v in (*doc["state"].values(), *state.values()):
                _check_plain(v)
        channels: dict[str, None] = {}
        if "channels" in doc:
            channels = dict.fromkeys(self._channel(c) for c in _list(doc["channels"], "channels"))
            check_channels(channels)
        root = self.node(doc.get("root"))
        if root is not None:
            _measure(root, size, set())
        out = {"root": root, "state": state, "channels": list(channels)}
        size.bytes = len(dumps(out))
        size.check()
        return out

    def _channel(self, v: Any) -> str:
        """A channel's name: one the page's stream can't ask for would stop the host's channels
        too."""
        c = self._name(v, "channel")
        try:
            c.encode()
        except UnicodeEncodeError:
            c = ""
        if v == "" or not valid_channel(c):
            raise _malformed("a channel", v)
        return c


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
    """Whether ``path`` is a platform path (sections §8): it has at most 2,048 bytes, starts with
    a single ``/``, holds no ``#``, ``\\``, or control character, and no segment of it is ``.`` or
    ``..``, percent-encoded or not, so the host's requests never leave the platform's base URL."""
    if (
        not isinstance(path, str)
        or len(path) > MAX_PATH
        or len(path.encode("utf-8", "surrogatepass")) > MAX_PATH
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
    channels: dict[str, None] = field(default_factory=dict)  # a set, in order
    no_store: bool = False
    #: The smallest ``max-age`` of the platform answers; 0 for ``no-cache`` or none. ``None``
    #: until one was loaded.
    max_age: int | None = None
    varies: list[Dimension] = field(default_factory=list)
    #: What the platform answers loaded so far come to.
    size: Size = field(default_factory=Size)

    @property
    def used(self) -> bool:
        """Whether the sink holds anything for the response's caching."""
        return self.max_age is not None or self.no_store or bool(self.varies)

    @property
    def personal(self) -> bool:
        """Whether a platform answer was for one visitor only."""
        return self.no_store or "user" in self.varies

    def vary(self, d: Dimension) -> None:
        if d not in self.varies:
            self.varies.append(d)

    def take(self) -> tuple[dict[str, Any], list[str]]:
        """Takes the state and channels the sink holds, so each goes into the response once."""
        taken = self.state, list(self.channels)
        self.state = {}
        self.channels = {}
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
    if "private" in directives:
        sink.vary("user")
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
        if d is not None:
            sink.vary(d)


def merged_cache(cache: str | None, sink: RemoteSink) -> str | None:
    """The host's ``Cache-Control`` value after its remote sections (sections §8.1)."""
    if sink.no_store:
        return "no-store"
    # Without an answer (the visitor's app doesn't have the part), there is nothing to cap it by.
    if not cache or sink.max_age is None:
        return cache
    limit = sink.max_age
    if limit == 0:
        return None  # the platform's answer is revalidated every time: so is the host's
    return _AGES.sub(lambda m: f"{m.group(1)}={min(int(m.group(2)), limit)}", cache)
