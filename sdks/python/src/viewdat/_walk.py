"""Walks over source and wire nodes. What is directly in a node, and in which order, is defined
once, in ``below``."""

from __future__ import annotations

from collections.abc import Callable, Coroutine, Iterator, Mapping, Sequence
from typing import Any

from ._tasks import gather
from ._types import Node, is_node, is_ref


def below(n: Mapping[str, Any]) -> list[Any]:
    """What is directly in a node, in document order: its children, its slots by name, its
    fallback."""
    out = list(n.get("children") or ())
    if slots := n.get("slots"):
        for name in sorted(slots):
            out += slots[name] or ()
    if fallback := n.get("fallback"):
        out.append(fallback)
    return out


def walk(root: Any) -> Iterator[Node]:
    """Every node of the tree ``root``, in document order. A section reference isn't one, but what
    its fallback holds is; a defer is neither yielded nor entered."""
    left = [root]
    while left:
        n = left.pop()
        if is_node(n):
            yield n
            left += reversed(below(n))
        elif is_ref(n):
            left.append(n.get("fallback"))


def find_node(root: Any, id: str) -> Node | None:
    """The first node of the tree ``root`` with this id."""
    return next((n for n in walk(root) if n.get("id") == id), None)


def map_same(lst: Sequence[Any], f: Callable[[Any], Any]) -> Sequence[Any]:
    """Maps ``lst`` with ``f``, returning ``lst`` itself if nothing changed."""
    out = [f(x) for x in lst]
    return lst if all(a is b for a, b in zip(out, lst, strict=True)) else out


def map_children(n: Mapping[str, Any], f: Callable[[Any], Any]) -> Any:
    """A copy of ``n`` whose children, slot entries, and fallback went through ``f`` (which
    recurses if it wants to), or ``n`` itself if nothing changed."""
    new: dict[str, Any] = {}
    if children := n.get("children"):
        new["children"] = map_same(children, f)
    if slots := n.get("slots"):
        new["slots"] = _same_slots(slots, {k: map_same(v, f) if v else v for k, v in slots.items()})
    if fallback := n.get("fallback"):
        new["fallback"] = f(fallback)
    return _changed(n, new)


async def map_children_async(
    n: Mapping[str, Any], f: Callable[[Any], Coroutine[Any, Any, Any]]
) -> Any:
    """``map_children`` for an async ``f`` that may drop an entry (``None``): the entries of a list
    run side by side."""

    async def each(lst: Sequence[Any]) -> Sequence[Any]:
        out = await gather(*(f(x) for x in lst))
        if all(a is b for a, b in zip(out, lst, strict=True)):
            return lst
        return [x for x in out if x is not None]

    new: dict[str, Any] = {}
    if children := n.get("children"):
        new["children"] = await each(children)
    if slots := n.get("slots"):
        new["slots"] = _same_slots(slots, {k: await each(v) for k, v in slots.items()})
    if fallback := n.get("fallback"):
        new["fallback"] = await f(fallback)
    return _changed(n, new)


def _same_slots(slots: Mapping[str, Any], new: dict[str, Any]) -> Mapping[str, Any]:
    return slots if all(new[k] is slots[k] for k in slots) else new


def _changed(n: Mapping[str, Any], new: Mapping[str, Any]) -> Any:
    """``n`` with the fields in ``new`` (one that is ``None`` is dropped), or ``n`` itself if they
    are the ones it has."""
    if all(v is n[k] for k, v in new.items()):
        return n
    return {k: v for k, v in {**n, **new}.items() if v is not None or k not in new}
