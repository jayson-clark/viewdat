"""Tree diffing (spec/diff.md): the ops that turn one rendering of a node into another."""

from __future__ import annotations

from bisect import bisect_left
from collections.abc import Mapping
from typing import Any

from ._encode import Encoder
from ._jcs import _utf16_key
from ._types import Node, Op, Source

__all__ = ["diff"]

_EMPTY: list[Any] = []
_NO_SLOTS: dict[str, list[Any]] = {}


def diff(before: Source, after: Source) -> list[Op]:
    """The ops that turn ``before`` into ``after``: targeted ``update``, ``insert``, ``remove``,
    and ``move`` ops where child lists are keyed by id, a ``replace`` where they can't be, and a
    ``replace`` of the deepest node containing every id that moved to another parent or slot
    (diff.md).

    ``before`` must have an ``id`` and ``after``'s must be absent or equal to it, else
    ``ValueError``. Both may contain section references, which are compared as opaque values.
    """
    root = before.get("id")
    if not isinstance(root, str) or not root:
        raise ValueError("diff(before, after): before has no id")
    if after.get("id", root) != root:
        raise ValueError(f"diff(before, after): the roots' ids differ ({root!r}, {after['id']!r})")
    enc = Encoder(mode="production")
    b = _canon(before, enc)
    a = _canon(after, enc)
    a["id"] = root
    pb: dict[str, tuple[str, str]] = {}
    pa: dict[str, tuple[str, str]] = {}
    _places(b, root, None, pb)
    _places(a, root, None, pa)
    olds: list[str] = []
    news: list[str] = []
    for k, v in pa.items():
        w = pb.get(k)
        if w is not None and w != v:
            olds.append(w[0])
            news.append(v[0])
    whole: str | None = None
    if olds:
        in_after = set(_common_chain(news, pa))
        whole = next((x for x in reversed(_common_chain(olds, pb)) if x in in_after), root)
    out: list[Op] = []
    _Diff(out, whole).visit(b, a)
    return out


def _canon(n: Mapping[str, Any], enc: Encoder) -> Node:
    """The canonical form of a node (protocol §1): defaults and empties omitted. Section
    references stay as they are."""
    if "type" not in n:
        fb = n.get("fallback")
        return {**n, "fallback": _canon(fb, enc)} if fb else dict(n)
    out: Node = {"type": n["type"]}
    if (v := n.get("id")) is not None:
        out["id"] = v
    if props := n.get("props"):
        props = {k: v for k, v in props.items() if v is not None}
        if props:
            out["props"] = props
    if children := n.get("children"):
        out["children"] = [_canon(c, enc) for c in children]
    if slots := n.get("slots"):
        s = {name: [_canon(c, enc) for c in lst] for name, lst in slots.items() if lst}
        if s:
            out["slots"] = s
    if on := n.get("on"):
        h: dict[str, Any] = {}
        for e, act in on.items():
            if act and (enc_act := enc.action(act)) is not None:
                h[e] = enc_act
        if h:
            out["on"] = h
    if (v := n.get("visible")) is not None and v is not True:
        out["visible"] = v
    if fb := n.get("fallback"):
        out["fallback"] = _canon(fb, enc)
    return out


def _places(n: Node, parent: str, slot: str | None, out: dict[str, tuple[str, str]]) -> None:
    """Maps each id below ``n`` to its place (diff.md §2): its nearest ancestor with an id, and
    the slot it is under there (a fallback's root: ``"fallback"``). ``parent`` is that ancestor
    for ``n``'s children, and ``slot`` the branch an id-less ``n`` is in."""

    def place(c: Node, s: str) -> None:
        at = slot or s
        if (cid := c.get("id")) is not None:
            out[cid] = (parent, at)
            _places(c, cid, None, out)
        else:
            _places(c, parent, at, out)

    if fb := n.get("fallback"):
        place(fb, "fallback")
    if "type" in n:
        for c in n.get("children", _EMPTY):
            place(c, "children")
        for name, lst in n.get("slots", _NO_SLOTS).items():
            for c in lst:
                place(c, name)


def _common_chain(ids: list[str], places: dict[str, tuple[str, str]]) -> list[str]:
    """The ids from the root down to the deepest common ancestor of ``ids``."""
    chain: list[str] | None = None
    for x in ids:
        path: list[str] = []
        cur: str | None = x
        while cur is not None:
            path.append(cur)
            p = places.get(cur)
            cur = p[0] if p else None
        path.reverse()
        if chain is None:
            chain = path
        else:
            k = 0
            while k < len(chain) and k < len(path) and chain[k] == path[k]:
                k += 1
            del chain[k:]
    return chain or []


def _eq(x: Any, y: Any) -> bool:
    """Equality of canonical JSON values (``True`` is not ``1``)."""
    if x is y:
        return True
    tx = type(x)
    if tx is dict:
        if type(y) is not dict or len(x) != len(y):
            return False
        for k, v in x.items():
            if k not in y or not _eq(v, y[k]):
                return False
        return True
    if tx is list:
        if type(y) is not list or len(x) != len(y):
            return False
        return all(_eq(p, q) for p, q in zip(x, y, strict=True))
    if tx is bool or type(y) is bool:
        return tx is type(y) and x == y
    return bool(x == y)


class _Diff:
    def __init__(self, out: list[Op], whole: str | None) -> None:
        self.out = out
        self.whole = whole  # the node replaced whole (diff.md §2), if any
        # (id(b), id(a)) -> whether two nodes are equal; keeps nested equality checks linear.
        self.memo: dict[tuple[int, int], bool] = {}

    def same(self, b: Node, a: Node) -> bool:
        key = (id(b), id(a))
        r = self.memo.get(key)
        if r is None:
            if "type" not in b or "type" not in a:
                r = _eq(b, a)
            else:
                r = (
                    b["type"] == a["type"]
                    and _eq(b.get("id"), a.get("id"))
                    and _eq(b.get("props"), a.get("props"))
                    and _eq(b.get("on"), a.get("on"))
                    and _eq(b.get("visible"), a.get("visible"))
                    and _eq(b.get("fallback"), a.get("fallback"))
                    and self.lists_same(b.get("children", _EMPTY), a.get("children", _EMPTY))
                    and self.slots_same(b.get("slots", _NO_SLOTS), a.get("slots", _NO_SLOTS))
                )
            self.memo[key] = r
        return r

    def lists_same(self, bl: list[Node], al: list[Node]) -> bool:
        if len(bl) != len(al):
            return False
        return all(self.same(p, q) for p, q in zip(bl, al, strict=True))

    def slots_same(self, bs: dict[str, list[Node]], as_: dict[str, list[Node]]) -> bool:
        if len(bs) != len(as_):
            return False
        for name, bl in bs.items():
            al = as_.get(name)
            if al is None or not self.lists_same(bl, al):
                return False
        return True

    def visit(self, b: Node, a: Node) -> None:
        out = self.out
        bid: str = b["id"]
        if bid == self.whole:
            out.append({"op": "replace", "id": bid, "node": a})
            return
        if (
            "type" not in b
            or "type" not in a
            or b["type"] != a["type"]
            or not _eq(b.get("fallback"), a.get("fallback"))
        ):
            if not self.same(b, a):
                out.append({"op": "replace", "id": bid, "node": a})
            return
        bs, as_ = b.get("slots", _NO_SLOTS), a.get("slots", _NO_SLOTS)
        names = sorted(bs.keys() | as_.keys(), key=_utf16_key)
        lists = [("children", b.get("children", _EMPTY), a.get("children", _EMPTY))]
        lists += [(s, bs.get(s, _EMPTY), as_.get(s, _EMPTY)) for s in names]
        changed: list[tuple[str, list[Node], list[Node]]] = []
        for item in lists:
            if not self.lists_same(item[1], item[2]):
                if not (_keyed(item[1]) and _keyed(item[2])):
                    out.append({"op": "replace", "id": bid, "node": a})
                    return
                changed.append(item)
        self.update(bid, b, a)
        for s, bl, al in changed:
            self.keyed(bid, s, bl, al)
        for _, bl, al in changed:
            by_id = {n["id"]: n for n in bl}
            for n in al:
                m = by_id.get(n["id"])
                if m is not None and not self.same(m, n):
                    self.visit(m, n)

    def update(self, bid: str, b: Node, a: Node) -> None:
        op: Op = {"op": "update", "id": bid}
        if (props := _delta(b.get("props"), a.get("props"))) is not None:
            op["props"] = props
        if (on := _delta(b.get("on"), a.get("on"))) is not None:
            op["on"] = on
        av = a.get("visible", True)
        if not _eq(b.get("visible", True), av):
            op["visible"] = av
        if len(op) > 2:
            self.out.append(op)

    def keyed(self, p: str, slot: str, bl: list[Node], al: list[Node]) -> None:
        out = self.out
        where: dict[str, Any] = {"parent": p} if slot == "children" else {"parent": p, "slot": slot}
        a_ids = {n["id"] for n in al}
        r: dict[str, int] = {}
        for n in bl:
            nid = n["id"]
            if nid in a_ids:
                r[nid] = len(r)
            else:
                out.append({"op": "remove", "id": nid})
        # The longest strictly increasing run of positions (spec §4: the smallest j whose tail
        # is >= the position, so every SDK picks the same one).
        ks = [n["id"] for n in al if n["id"] in r]
        tails: list[int] = []
        tail_pos: list[int] = []
        prev = [-1] * len(ks)
        for i, k in enumerate(ks):
            pos = r[k]
            j = bisect_left(tail_pos, pos)
            if j:
                prev[i] = tails[j - 1]
            if j == len(tails):
                tails.append(i)
                tail_pos.append(pos)
            else:
                tails[j] = i
                tail_pos[j] = pos
        stable: set[str] = set()
        i = tails[-1] if tails else -1
        while i >= 0:
            stable.add(ks[i])
            i = prev[i]
        run: list[Node] | None = None
        for i, n in enumerate(al):
            nid = n["id"]
            if nid not in r:
                if run is None:
                    run = [n]
                    at: Any = "start" if i == 0 else {"after": al[i - 1]["id"]}
                    out.append({"op": "insert", **where, "at": at, "nodes": run})
                else:
                    run.append(n)
                continue
            run = None
            if nid not in stable:
                at = "start" if i == 0 else {"after": al[i - 1]["id"]}
                out.append({"op": "move", "id": nid, **where, "at": at})


def _keyed(lst: list[Node]) -> bool:
    for n in lst:
        if "id" not in n:
            return False
    return True


def _delta(b: dict[str, Any] | None, a: dict[str, Any] | None) -> dict[str, Any] | None:
    """The members of ``a`` that differ from ``b`` (``None`` for those ``a`` lacks), keys in
    UTF-16 order; ``None`` if nothing differs."""
    b = b or {}
    a = a or {}
    d: dict[str, Any] = {}
    for k, v in a.items():
        if k not in b or not _eq(b[k], v):
            d[k] = v
    for k in b:
        if k not in a:
            d[k] = None
    if not d:
        return None
    return {k: d[k] for k in sorted(d, key=_utf16_key)}
