"""Op builders (protocol §6). Nodes may be section references; the SDK expands them before
sending. Keyword arguments are snake_case (``if_exists`` → ``ifExists``).

To run an action on the client (navigate, refresh, show a toast), put the action itself in the
list."""

from __future__ import annotations

from collections.abc import Iterable, Mapping, Sequence
from typing import Any, overload

from ._nodes import flatten
from ._types import Action, Animate, Op, Position, Source

__all__ = [
    "replace",
    "insert",
    "remove",
    "move",
    "root",
    "update",
    "set_state",
    "form_errors",
    "meta",
    "theme",
    "subscribe",
    "unsubscribe",
    "before",
    "after",
]


def _target(out: Op, animate: Animate | None, if_exists: bool | None) -> Op:
    if animate is not None:
        out["animate"] = animate
    if if_exists is not None:
        out["ifExists"] = if_exists
    return out


@overload
def replace(
    node: Source, /, *, animate: Animate | None = None, if_exists: bool | None = None
) -> Op: ...
@overload
def replace(
    id: str, node: Source, /, *, animate: Animate | None = None, if_exists: bool | None = None
) -> Op: ...
def replace(
    a: str | Source,
    b: Source | None = None,
    /,
    *,
    animate: Animate | None = None,
    if_exists: bool | None = None,
) -> Op:
    """``replace(node)`` targets the node's own id (sections own their ids);
    ``replace(id, node)`` targets ``id``."""
    if isinstance(a, str):
        if b is None:
            raise TypeError("ops.replace(id, node): missing node")
        return _target({"op": "replace", "id": a, "node": b}, animate, if_exists)
    nid = a.get("id")
    if not nid:
        raise ValueError("ops.replace(node): the node has no id; use ops.replace(id, node)")
    return _target({"op": "replace", "id": nid, "node": a}, animate, if_exists)


def insert(
    parent: str,
    nodes: Source | Sequence[Any],
    *,
    slot: str | None = None,
    at: Position | None = None,
    animate: Animate | None = None,
) -> Op:
    """Inserts nodes into ``parent``'s ``slot`` (default ``"children"``) at ``at`` (default
    ``"end"``; ``ops.before(id)`` and ``ops.after(id)`` name a sibling) (protocol §6.4)."""
    out: Op = {"op": "insert", "parent": parent, "nodes": flatten(nodes)}
    if slot is not None:
        out["slot"] = slot
    if at is not None:
        out["at"] = at
    return _target(out, animate, None)


def remove(id: str, *, animate: Animate | None = None, if_exists: bool | None = None) -> Op:
    """Removes a node and its subtree; ``if_exists=True`` skips it when the node is already gone
    (protocol §6.5)."""
    return _target({"op": "remove", "id": id}, animate, if_exists)


def move(
    id: str,
    parent: str,
    *,
    slot: str | None = None,
    at: Position | None = None,
    animate: Animate | None = None,
    if_exists: bool | None = None,
) -> Op:
    """Moves a node to ``parent``'s ``slot`` at ``at``, keeping its component state
    (protocol §6.6)."""
    out: Op = {"op": "move", "id": id, "parent": parent}
    if slot is not None:
        out["slot"] = slot
    if at is not None:
        out["at"] = at
    return _target(out, animate, if_exists)


def update(
    id: str,
    *,
    props: Mapping[str, Any] | None = None,
    on: Mapping[str, Action | None] | None = None,
    visible: Any = None,
    if_exists: bool | None = None,
) -> Op:
    """Shallow-merges into a node. Unlike everywhere else, ``None`` in ``props`` or ``on``
    is sent as ``null``: it removes the prop or handler (protocol §6.3)."""
    out: Op = {"op": "update", "id": id}
    if props is not None:
        out["props"] = dict(props)
    if on is not None:
        out["on"] = dict(on)
    if visible is not None:
        out["visible"] = visible
    if if_exists is not None:
        out["ifExists"] = if_exists
    return out


def root(node: Source | None, /, *, animate: Animate | None = None) -> Op:
    """Sets the view's whole tree (protocol §6.13): a node fills the view, ``None`` empties it
    (and is kept on the wire). Unlike ``replace``, it names no target, so it can fill an empty
    view."""
    out: Op = {"op": "root", "node": node}
    if animate is not None and animate is not False:
        out["animate"] = animate
    return out


def set_state(values: Mapping[str, Any]) -> Op:
    """Merges into state; ``None`` deletes a key."""
    return {"op": "setState", "values": dict(values)}


def form_errors(
    form: str, fields: Iterable[str], errors: Mapping[str, str | None] | None = None
) -> Op:
    """The answer to a form's send (interactivity guide: Forms): one ``setState`` that sets the
    error key ``<form>.error.<field>`` of every field in ``errors`` and clears (``None``) the error
    key of every other field in ``fields``, so errors from an earlier attempt never linger. A field
    in ``errors`` but not in ``fields`` is set too."""
    values: dict[str, Any] = {f"{form}.error.{f}": None for f in fields}
    for f, message in (errors or {}).items():
        if message is not None:
            values[f"{form}.error.{f}"] = message
    return {"op": "setState", "values": values}


def meta(values: Mapping[str, Any]) -> Op:
    """Shallow-merges into the document's ``meta``; ``None`` deletes a key."""
    return {"op": "meta", "values": dict(values)}


def theme(theme: str | None) -> Op:
    """Sets the view's theme id (protocol §6.12); ``None`` goes back to the client's default
    theme (and is kept on the wire)."""
    return {"op": "theme", "theme": theme}


def subscribe(channel: str) -> Op:
    """Subscribes the view to a channel (protocol §6.11)."""
    return {"op": "subscribe", "channel": channel}


def unsubscribe(channel: str) -> Op:
    """Unsubscribes the view from a channel (protocol §6.11)."""
    return {"op": "unsubscribe", "channel": channel}


def before(id: str) -> dict[str, str]:
    """``at=ops.before("item-3")``."""
    return {"before": id}


def after(id: str) -> dict[str, str]:
    """``at=ops.after("item-3")``."""
    return {"after": id}
