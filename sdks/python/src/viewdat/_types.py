"""Shapes shared by the builders, the encoder, and generated code.

Nodes, actions, and ops are plain ``dict``\\ s in wire field names (camelCase), so
they serialize directly to JSON and compare with ``==`` in tests. The aliases
below document intent; the builders are what keep them well-formed.
"""

from __future__ import annotations

import re
from collections.abc import Mapping, Sequence
from dataclasses import KW_ONLY, dataclass
from typing import Any, Literal, NotRequired, TypedDict, TypeGuard

type Json = str | int | float | bool | None | Sequence[Json] | Mapping[str, Json]

#: A node as built on the server: ``{"type", "id"?, "props"?, "children"?, "slots"?, "on"?,
#: "visible"?, "fallback"?}``. Children, slots, and fallbacks may be section references.
type Node = dict[str, Any]
#: ``{"section", "params"?, "id"?, "fallback"?}``: a server-only placeholder (sections §1).
type SectionRef = dict[str, Any]
#: Anything that may stand where a node goes in source output.
type Source = Node | SectionRef
#: ``{"do": ..., ...}`` (protocol §7).
type Action = dict[str, Any]
#: ``{"op": ..., ...}`` (protocol §6).
type Op = dict[str, Any]
#: What ``children=`` and slot values accept: nodes, references, nested lists, and holes
#: (``None``/``False``/``True`` are dropped, so ``cond and Text(...)`` works).
type Child = Node | None | bool | Sequence[Child]

StateRef = TypedDict("StateRef", {"$state": str, "eq": NotRequired[Any], "not": NotRequired[bool]})
"""``{"$state": key, "eq"?: value, "not"?: true}`` (protocol §4.1)."""

EnvRef = TypedDict(
    "EnvRef",
    {"$env": str, "eq": NotRequired[Any], "min": NotRequired[str], "not": NotRequired[bool]},
)
"""``{"$env": key, "eq"?: value, "min"?: breakpoint, "not"?: true}``: a fact about the device
(protocol §4.4)."""

LiteralValue = TypedDict("LiteralValue", {"$literal": Any})
"""``{"$literal": value}``: delivered verbatim (protocol §4.2)."""

#: Any prop can be a reference instead of a plain value.
type Ref = StateRef | EnvRef | LiteralValue

Concurrency = Literal["queue", "latest", "drop", "parallel"]
Presentation = Literal["push", "modal", "sheet"]
#: ``"start"``, ``"end"``, ``{"before": id}``, or ``{"after": id}``.
type Position = Literal["start", "end"] | Mapping[str, str]
#: ``True`` (platform default), a transition token name, or ``False``.
type Animate = bool | str
#: Context dimensions output may depend on (sections §2, http.md §7).
Dimension = Literal["locale", "timezone", "catalog", "platform", "user"]
Mode = Literal["development", "production"]
#: Every context dimension, in canonical order.
DIMENSIONS: tuple[Dimension, ...] = ("locale", "timezone", "platform", "catalog", "user")

#: What a rendered batch may be keyed by: the dimensions, and ``guest``, which tells connections
#: without a user apart. It is for renders a remote section's platform forbids sharing (sections
#: §8.1), stays in this process, and is never declared.
VariantKey = Dimension | Literal["guest"]
VARIANT_KEYS: tuple[VariantKey, ...] = (*DIMENSIONS, "guest")


def is_node(s: Any) -> TypeGuard[Node]:
    """Whether ``s`` is a node, as opposed to a section reference or a defer."""
    return isinstance(s, Mapping) and "type" in s


def is_ref(s: Any) -> TypeGuard[SectionRef]:
    """Whether ``s`` is a section reference (sections §1)."""
    return isinstance(s, Mapping) and "type" not in s and isinstance(s.get("section"), str)


def is_defer(s: Any) -> bool:
    """Whether ``s`` is a ``defer(...)`` part (streaming §1.3)."""
    return (
        isinstance(s, Mapping)
        and "type" not in s
        and isinstance(s.get("defer"), str)
        and "render" in s
    )


_THEME_ID = re.compile(r"[A-Za-z0-9._@-]{1,128}")


def is_theme_id(v: Any) -> bool:
    """Whether ``v`` is a theme id (protocol §15)."""
    return isinstance(v, str) and _THEME_ID.fullmatch(v) is not None


class SrcMark(dict[str, str]):
    """A ``$src`` the SDK computed (protocol §3.3). The encoder writes only these: a plain
    ``$src`` in a source is stale and is dropped."""

    __slots__ = ()


@dataclass(slots=True)
class Document:
    """What a view returns: the document body (protocol §2).

    ``path`` defaults to the request path (with its query string) and ``viewdat``
    to the protocol version. ``theme`` is a theme id (protocol §15). ``refresh_on_focus`` and
    ``offline`` are the document options: ``offline="first"`` also opens the saved copy at once,
    online too, then revalidates it (protocol §10). A ``root`` of ``None`` makes the view empty
    (protocol §2.1): it renders nothing but keeps its state, channels, and options.
    """

    root: Source | None
    _: KW_ONLY
    state: dict[str, Any] | None = None
    meta: dict[str, Any] | None = None
    channels: list[str] | None = None
    theme: str | None = None
    refresh_on_focus: bool = False
    offline: bool | Literal["first"] = False
    path: str | None = None

    def to_dict(self) -> dict[str, Any]:
        """The source document as a dict (unset fields omitted)."""
        out: dict[str, Any] = {"root": self.root}
        for k in ("state", "meta", "channels", "theme", "path"):
            v = getattr(self, k)
            if v is not None:
                out[k] = v
        options: dict[str, Any] = {
            k: "first" if on == "first" else True
            for k, on in (("refreshOnFocus", self.refresh_on_focus), ("offline", self.offline))
            if on
        }
        if options:
            out["options"] = options
        return out


def as_source_document(value: Any) -> dict[str, Any]:
    """A source document dict from a ``Document`` or a dict with a ``root``."""
    if isinstance(value, Document):
        return value.to_dict()
    if isinstance(value, Mapping) and "root" in value:
        return dict(value)
    raise TypeError(f"expected a Document or a dict with a root, got {type(value).__name__}")
