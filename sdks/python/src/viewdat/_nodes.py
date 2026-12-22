from __future__ import annotations

from collections.abc import Awaitable, Callable, Iterable, Mapping
from typing import Any

from ._types import Action, Child, Node, Op, SectionRef, Source


def to_ops(items: Iterable[Any]) -> list[Op]:
    """The ops of a list: falsy entries dropped, and each action wrapped in a ``run`` op
    (protocol §6.9)."""
    out: list[Op] = []
    for o in items:
        if not o:
            continue
        if "do" not in o:
            out.append(o)
        elif o["do"] == "server":
            raise ValueError("a server action can't be run by the server (protocol §6.9)")
        else:
            out.append({"op": "run", "action": o})
    return out


def flatten(child: Any, out: list[Source] | None = None) -> list[Source]:
    """Flattens a child or a (nested) list of children into a list of nodes, dropping ``None``
    and booleans (so ``cond and Text(...)`` works)."""
    if out is None:
        out = []
    if child is None or child is True or child is False:
        return out
    tc = type(child)
    if tc is dict:
        out.append(child)
        return out
    if tc is list or tc is tuple:
        # The common case (a list of nodes) without a call per item.
        for c in child:
            if type(c) is dict:
                out.append(c)
            elif c is not None and c is not True and c is not False:
                flatten(c, out)
        return out
    if isinstance(child, Mapping):
        out.append(dict(child))
        return out
    if isinstance(child, (str, bytes)):
        raise TypeError(
            f"Viewdat nodes have no text children; got {child!r} (use a Text component)"
        )
    try:
        items = iter(child)
    except TypeError:
        raise TypeError(f"not a node: {child!r}") from None
    for c in items:
        flatten(c, out)
    return out


def node(
    type: str,
    *,
    id: str | None = None,
    props: Mapping[str, Any] | None = None,
    children: Child = None,
    slots: Mapping[str, Child] | None = None,
    on: Mapping[str, Action | None] | None = None,
    visible: Any = None,
    fallback: Source | None = None,
) -> Node:
    """Untyped node builder, in wire field names::

    node("Text", id="t", props={"text": "Hi"})

    ``None`` props and handlers are dropped. Generated modules have typed builders.
    """
    return build_node(
        type=type,
        props=props or {},
        on=on,
        id=id,
        visible=visible,
        fallback=fallback,
        slots=slots,
        children=children,
    )


def build_node(
    *,
    type: str,
    props: Mapping[str, Any],
    on: Mapping[str, Action | None] | None,
    id: str | None,
    visible: Any,
    fallback: Source | None,
    slots: Mapping[str, Any] | None = None,
    children: Child = None,
) -> Node:
    """The node a generated component builder returns. ``props`` and ``on`` are in wire names, and
    ``None`` anywhere means "not set"."""
    n: Node = {"type": type}
    if id is not None:
        n["id"] = id
    p = {k: v for k, v in props.items() if v is not None}
    if p:
        n["props"] = p
    if children is not None:
        lst = flatten(children)
        if lst:
            n["children"] = lst
    if slots:
        s: dict[str, list[Source]] = {}
        for name, c in slots.items():
            lst = flatten(c)
            if lst:
                s[name] = lst
        if s:
            n["slots"] = s
    if on:
        h = {k: v for k, v in on.items() if v is not None}
        if h:
            n["on"] = h
    if visible is not None:
        n["visible"] = visible
    if fallback is not None:
        n["fallback"] = fallback
    return n


def section(
    name: str,
    params: Mapping[str, Any] | None = None,
    *,
    id: str | None = None,
    fallback: Node | None = None,
) -> SectionRef:
    """A section reference (sections §1), usable anywhere a node goes::

    section("recommendedProducts", {"limit": 6}, id="recs")
    """
    ref: SectionRef = {"section": name}
    if params is not None:
        ref["params"] = dict(params)
    if id is not None:
        ref["id"] = id
    if fallback is not None:
        ref["fallback"] = fallback
    return ref


def defer(
    id: str,
    placeholder: Source,
    render: Callable[[], Any] | Awaitable[Any],
    *,
    fallback: Source | None = None,
    timeout: float | None = None,
) -> dict[str, Any]:
    """A deferred part of a progressive document (streaming §1.3), usable anywhere a node goes::

        defer("recs", Skeleton(lines=2), lambda: recommendations(ctx.user),
              fallback=Text(text="Recommendations are unavailable"))

    ``render`` is a coroutine function (or any callable returning a node or an awaitable of
    one), or a coroutine object, which is awaited once. Clients that accept NDJSON get
    ``placeholder`` at once and the rendered node later; others get the rendered node inline.
    The render runs as its own task: it is cancelled (``asyncio.CancelledError``) when it
    passes ``timeout`` (seconds; default: the app's ``defer_timeout``, 30 s) or the client goes
    away. If it raises or times out, ``fallback`` replaces it when given. The placeholder and
    the rendered node get ``id`` when they have none. A placeholder that already has a
    different id raises ``ValueError``: the client replaces the placeholder by the defer id."""
    if not isinstance(id, str) or not id:
        raise ValueError("defer: the id must be a non-empty string")
    pid = placeholder.get("id") if isinstance(placeholder, Mapping) else None
    if pid is not None and pid != id:
        raise ValueError(
            f'defer("{id}"): the placeholder has the id "{pid}"; give it the defer\'s id or none'
        )
    d: dict[str, Any] = {"defer": id, "placeholder": placeholder, "render": render}
    if fallback is not None:
        d["fallback"] = fallback
    if timeout is not None:
        d["timeout"] = timeout
    return d


def find_node(n: Mapping[str, Any], id: str) -> Node | None:
    """Finds a node by id anywhere in a tree (children, slots, fallbacks)."""
    if n.get("id") == id:
        return n  # type: ignore[return-value]
    for c in n.get("children") or ():
        f = find_node(c, id)
        if f is not None:
            return f
    for lst in (n.get("slots") or {}).values():
        for c in lst:
            f = find_node(c, id)
            if f is not None:
                return f
    fb = n.get("fallback")
    return find_node(fb, id) if fb else None
