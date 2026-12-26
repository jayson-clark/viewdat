"""Rewriting a platform's output into the remote's namespace, within limits (sections §8.2)."""

from __future__ import annotations

import contextlib
from collections.abc import Collection, Mapping, Sequence
from dataclasses import dataclass
from typing import Any
from urllib.parse import quote

from .._encode import OPTIMISTIC_OPS, sends_event
from .._errors import ViewdatError
from .._http import dumps
from .._sse import valid_channel
from .._walk import below
from .errors import failed


def _obj(v: Any) -> bool:
    return isinstance(v, dict)  # parsed JSON; several times faster than asking for a Mapping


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


def _check_depth(v: Any, what: str) -> None:
    level = [v]
    for _ in range(MAX_DEPTH):
        level = [
            x
            for c in level
            for x in (c.values() if type(c) is dict else c)
            if type(x) is dict or type(x) is list
        ]
        if not level:
            return
    raise failed(f"the platform's output is malformed ({what} nested more than {MAX_DEPTH} deep)")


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
    for c in below(n):
        _measure(c, size, ids, depth + 1)


class Rewriter:
    """Rewrites platform output into namespace ``ns``, for actions that post to platform path
    ``path``."""

    __slots__ = ("ns", "path", "_bytes")

    def __init__(self, ns: str, path: str) -> None:
        self.ns = ns
        self.path = path
        #: The least the output so far comes to, so that the walk stops soon after a limit: a huge
        #: answer mustn't hold up the event loop, nor a small one be made into a huge one (every
        #: action gets the path).
        self._bytes = 0

    def _spend(self, n: int) -> None:
        self._bytes += n
        if self._bytes > MAX_BYTES:
            raise _too_large(f"{MAX_BYTES} bytes")

    def _key(self, k: str) -> str:
        return f"{self.ns}/{k}"

    def _name(self, v: Any, what: str) -> str:
        """The platform's name for something of its own (an id, a key, an event, a channel), in
        the namespace."""
        if not isinstance(v, str):
            raise _malformed(what, v)
        return self._key(v)

    def _keys(self, lst: Any, what: str) -> list[str]:
        self._spend(3 * len(_list(lst, what)))
        return [self._name(k, what) for k in lst]

    def _props(self, v: Any) -> dict[str, Any]:
        self._spend(5 * len(_fields(v, "props")))
        return {k: self.value(x) for k, x in v.items()}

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
            self._spend(2 * len(v))  # an item is a character and a comma at least
            return [self._walk(x, literal, actions) for x in v]
        if not _obj(v):
            return v
        self._spend(1 + 5 * len(v))  # and so is a member, with its quotes and colon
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
        self._spend(5 * len(m))
        return {self._key(k): self.value(v) for k, v in m.items()}

    def node(self, n: Any) -> dict[str, Any] | None:
        """A node and everything in it, or ``None`` for anything that isn't one. Only nodes pass:
        the platform's output is wire output, so a section reference (or a defer) in it would have
        the host render its own sections with the visitor's context. Only a node's own fields are
        kept."""
        if not _obj(n) or not isinstance(n.get("type"), str):
            return None
        self._spend(11)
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
            self._spend(5 * len(slots))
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
        self._spend(5 * len(a))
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
            self._spend(len(self.path))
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
        self._spend(9)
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
        return self._fits(self.ops(lst))

    def salvage(self, lst: Sequence[Any]) -> list[Any]:
        """The ops of an error answer: malformed ones are left out, and all of them when together
        they are too much."""
        ops: list[Any] = []
        for o in lst[:MAX_OPS]:
            with contextlib.suppress(ViewdatError):
                ops += self.ops([o])
        if self._bytes > MAX_BYTES:
            return []
        try:
            return self._fits(ops)
        except ViewdatError:
            return []

    def _fits(self, ops: list[Any]) -> list[Any]:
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
            for c in _list(doc["channels"], "channels"):
                if isinstance(c, str) and self._key(c) in channels:
                    continue
                channels[self._channel(c)] = None
                if len(channels) > MAX_CHANNELS:
                    break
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
