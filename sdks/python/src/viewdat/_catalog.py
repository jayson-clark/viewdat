"""catalog.json loading and precompiled ``since`` tables (catalog-format §2–§3)."""

from __future__ import annotations

import json
import os
from collections.abc import Mapping
from typing import Any

_TOKEN_REF = "#/$defs/tokens."


def _token_of(schema: Mapping[str, Any] | None) -> str | None:
    if not schema:
        return None
    ref = schema.get("$ref")
    if ref is None:
        items = schema.get("items")
        if isinstance(items, Mapping):
            ref = items.get("$ref")
    if isinstance(ref, str) and ref.startswith(_TOKEN_REF):
        return ref[len(_TOKEN_REF) :]
    return None


def _map_plain(schema: Mapping[str, Any]) -> Mapping[str, Any] | None:
    """The plain-value schema of a breakpoint map prop (catalog-format §2): the ``anyOf``
    member that isn't the map object."""
    for s in schema.get("anyOf") or ():
        if isinstance(s, Mapping) and not (
            s.get("type") == "object" and "base" in (s.get("properties") or {})
        ):
            return s
    return None


class _Props:
    __slots__ = ("since", "token", "maps", "required")

    def __init__(self, schema: Mapping[str, Any] | None, since: int) -> None:
        self.since: dict[str, int] = {}
        self.token: dict[str, str] = {}
        #: Breakpoint map props (``x-viewdat-breakpoints: true``, catalog-format §2).
        self.maps: frozenset[str] = frozenset()
        maps: list[str] = []
        props = (schema or {}).get("properties") or {}
        for name, s in props.items():
            if not isinstance(s, Mapping):
                self.since[name] = since
                continue
            ps = s.get("x-viewdat-since")
            self.since[name] = ps if isinstance(ps, int) else since
            if s.get("x-viewdat-breakpoints") is True:
                maps.append(name)
                s = _map_plain(s)
            t = _token_of(s)
            if t is not None:
                self.token[name] = t
        if maps:
            self.maps = frozenset(maps)
        self.required: tuple[str, ...] = tuple((schema or {}).get("required") or ())


class ComponentInfo:
    __slots__ = (
        "since",
        "props",
        "events",
        "slots",
        "children",
        "children_types",
        "slot_types",
        "bindable",
    )

    def __init__(self, c: Mapping[str, Any]) -> None:
        self.since: int = c["since"]
        self.props: _Props = _Props(c.get("props"), self.since)
        self.events: dict[str, int] = {e: v["since"] for e, v in (c.get("events") or {}).items()}
        slots = c.get("slots") or {}
        self.slots: dict[str, int] = {s: v["since"] for s, v in slots.items()}
        ch = c.get("children", False)
        self.children: bool = ch is not None and ch is not False
        self.children_types: frozenset[str] | None = (
            frozenset(ch["types"]) if isinstance(ch, Mapping) and "types" in ch else None
        )
        self.slot_types: dict[str, frozenset[str]] = {
            s: frozenset(v["types"]) for s, v in slots.items() if v.get("types")
        }
        self.bindable: tuple[str, ...] = tuple(c.get("bindable") or ())


class ActionInfo:
    __slots__ = ("since", "params")

    def __init__(self, a: Mapping[str, Any]) -> None:
        self.since: int = a["since"]
        self.params: _Props = _Props(a.get("params"), self.since)


class CompView:
    """What a client at one catalog version accepts for one component. ``props`` maps each
    allowed prop to the set of token values allowed at that version (or ``None`` if the prop
    isn't token-typed)."""

    __slots__ = ("props", "maps", "events", "slots", "children")

    def __init__(
        self,
        props: dict[str, frozenset[str] | None],
        events: frozenset[str],
        slots: frozenset[str],
        children: bool,
        maps: frozenset[str] = frozenset(),
    ) -> None:
        self.props: dict[str, frozenset[str] | None] = props
        #: The breakpoint map props (catalog-format §2).
        self.maps: frozenset[str] = maps
        self.events: frozenset[str] = events
        self.slots: frozenset[str] = slots
        self.children: bool = children


class VersionView:
    """Everything a client at catalog version ``version`` accepts, as hash lookups."""

    __slots__ = ("version", "components", "actions", "tokens")

    def __init__(self, info: CatalogInfo, version: int) -> None:
        self.version: int = version
        tokens = {
            g: frozenset(v for v, s in values.items() if s <= version)
            for g, values in info.tokens.items()
        }
        self.tokens: dict[str, frozenset[str]] = tokens
        empty: frozenset[str] = frozenset()

        def props(p: _Props) -> dict[str, frozenset[str] | None]:
            out: dict[str, frozenset[str] | None] = {}
            for name, since in p.since.items():
                if since <= version:
                    g = p.token.get(name)
                    out[name] = None if g is None else tokens.get(g, empty)
            return out

        self.components: dict[str, CompView] = {
            name: CompView(
                props(c.props),
                frozenset(e for e, s in c.events.items() if s <= version),
                frozenset(sl for sl, s in c.slots.items() if s <= version),
                c.children,
                c.props.maps,
            )
            for name, c in info.components.items()
            if c.since <= version
        }
        self.actions: dict[str, dict[str, frozenset[str] | None]] = {
            name: props(a.params) for name, a in info.actions.items() if a.since <= version
        }


class CatalogInfo:
    """Precompiled lookup tables for one catalog.json: every ``since``, token groups of props
    and params, slots, and bindable props. ``at(version)`` gives (cached) tables of what a
    client at that version accepts, so a version check is a single pass of dict lookups."""

    def __init__(self, data: Mapping[str, Any]) -> None:
        if data.get("client") is True:
            raise ValueError(
                "this is a client catalog (viewdat export --client), which has no schemas:"
                " pass the full catalog.json"
            )
        self.json: Mapping[str, Any] = data
        self.name: str = data["name"]
        self.version: int = data["version"]
        self.tokens: dict[str, dict[str, int]] = {
            g: dict(v) for g, v in (data.get("tokens") or {}).items()
        }
        #: The ``breakpoint`` group's values, narrowest first (catalog-format §2).
        self.breakpoints: tuple[str, ...] = _breakpoints(data, self.tokens.get("breakpoint"))
        self.components: dict[str, ComponentInfo] = {
            n: ComponentInfo(c) for n, c in (data.get("components") or {}).items()
        }
        self.actions: dict[str, ActionInfo] = {
            n: ActionInfo(a) for n, a in (data.get("actions") or {}).items()
        }
        self._views: dict[int, VersionView] = {}
        #: JSON Schema validators per (path, property), built on first use (development).
        self._validators: dict[tuple[tuple[str, ...], str], Any] = {}

    def at(self, version: int) -> VersionView:
        v = min(version, self.version)
        view = self._views.get(v)
        if view is None:
            view = self._views[v] = VersionView(self, v)
        return view

    def part_version(self, part: str, version: int | None = None) -> int | None:
        """The version of included catalog ``part`` this catalog contains at ``version`` (default:
        its own): the newest part version adopted at or before it, or ``None``
        (catalog-format §4)."""
        at = self.version if version is None else version
        table = (self.json.get("parts") or {}).get(part) or {}
        adopted = [int(k) for k, v in table.items() if v <= at]
        return max(adopted) if adopted else None

    # ── Lookups used for messages, `supports`, and tools ──────────────────

    def component_since(self, type: str) -> int | None:
        c = self.components.get(type)
        return c.since if c else None

    def prop_since(self, type: str, prop: str) -> int | None:
        c = self.components.get(type)
        return c.props.since.get(prop) if c else None

    def event_since(self, type: str, event: str) -> int | None:
        c = self.components.get(type)
        return c.events.get(event) if c else None

    def slot_since(self, type: str, slot: str) -> int | None:
        c = self.components.get(type)
        if not c:
            return None
        return c.since if slot == "children" else c.slots.get(slot)

    def action_since(self, name: str) -> int | None:
        a = self.actions.get(name)
        return a.since if a else None

    def param_since(self, action: str, param: str) -> int | None:
        a = self.actions.get(action)
        return a.params.since.get(param) if a else None

    def token_since(self, group: str, value: str) -> int | None:
        return self.tokens.get(group, {}).get(value)

    def has_slot(self, type: str, slot: str) -> bool:
        c = self.components.get(type)
        if not c:
            return True
        return c.children if slot == "children" else slot in c.slots


def _breakpoints(data: Mapping[str, Any], group: Mapping[str, int] | None) -> tuple[str, ...]:
    """``breakpoints``, checked to list exactly the values of the ``breakpoint`` group: required
    when the catalog has that group, and absent otherwise."""
    order = data.get("breakpoints")
    if order is None and group is None:
        return ()
    if (
        not isinstance(order, list)
        or len(set(order)) != len(order)
        or set(order) != set(group or ())
    ):
        raise ValueError(
            f"catalog {data.get('catalog')!r}: breakpoints must list each value of the"
            " breakpoint token group exactly once"
        )
    return tuple(order)


def load_catalog(source: str | os.PathLike[str] | Mapping[str, Any] | CatalogInfo) -> CatalogInfo:
    """A catalog from a catalog.json path, its parsed JSON, or an existing ``CatalogInfo``.
    Generated modules export the catalog as ``CATALOG``."""
    if isinstance(source, CatalogInfo):
        return source
    if isinstance(source, (str, os.PathLike)):
        with open(source, "rb") as f:
            return CatalogInfo(json.load(f))
    return CatalogInfo(source)
