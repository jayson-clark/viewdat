"""Preparing a source batch for a channel (streaming §2.1.1)."""

from __future__ import annotations

from collections.abc import Callable, Mapping, Sequence
from typing import TYPE_CHECKING, Any

from ._errors import ViewdatError, quoted
from ._expand import run_defer
from ._tasks import gather
from ._types import is_defer, is_node
from ._walk import map_children_async

if TYPE_CHECKING:
    from ._app import App


async def resolve_defers(app: App, lst: list[Any]) -> list[Any]:
    """Renders the defers of a batch, which travels as JSON. Section references stay: each
    subscriber's server expands them."""

    async def tree(s: Any) -> Any:
        if is_defer(s):
            return await _defer(app, s, tree)
        return await map_children_async(s, tree) if is_node(s) else s

    async def op(o: Any) -> Any:
        if not isinstance(o, Mapping):
            return o
        kind = o.get("op")
        if kind == "replace" or (kind == "root" and o.get("node") is not None):
            node = await tree(o["node"])
            if node is not None and kind == "replace" and is_defer(o["node"]):
                # A defer's own id gives way to the one of the node it replaces.
                node = {**node, "id": o["id"]}
            return None if node is None else o if node is o["node"] else {**o, "node": node}
        if o.get("op") == "insert":
            nodes = [n for n in await gather(*(tree(n) for n in o["nodes"])) if n]
            return {**o, "nodes": nodes} if nodes else None
        return o

    out = await gather(*(op(o) for o in lst))
    return [o for o in out if o is not None]


async def _defer(app: App, d: Mapping[str, Any], tree: Callable[[Any], Any]) -> Any:
    """A defer in a published batch: rendered now, keeping section references for the
    subscribers' expansion."""
    did = d["defer"]

    def with_id(s: Any) -> Any:
        return {**s, "id": did} if isinstance(s, Mapping) and s.get("id") != did else s

    try:
        out = await run_defer(d, app.defer_timeout, app._threaded)
        r = await tree(out)
        if r:
            return with_id(r)
        raise ViewdatError("render_failed", f'defer "{did}" rendered nothing', status=500)
    except Exception as e:
        if d.get("fallback") is not None:
            app.logger.error(f"publish: {e}; using its fallback", exc_info=e)
            return await tree(with_id(d["fallback"]))
        if app.dev:
            raise
        app.logger.error(f"publish: {e}; removed", exc_info=e)
        return None


def warn_inline(app: App, channel: str, lst: Sequence[Any]) -> None:
    """Development warning: inline nodes in a published batch go to every subscriber
    unchanged (streaming §2.1.1)."""
    found: list[str] = []
    components = app.info.components

    def visit(s: Any, path: str) -> None:
        if not isinstance(s, Mapping) or not isinstance(s.get("type"), str):
            return
        t = s["type"]
        c = components.get(t)
        for k, v in (s.get("props") or {}).items():
            if isinstance(v, str) and (c is None or k not in c.props.token):
                found.append(f"{path} {t}.{k}")
        for i, x in enumerate(s.get("children") or ()):
            visit(x, f"{path}.children[{i}]")
        for name, items in (s.get("slots") or {}).items():
            for i, x in enumerate(items):
                visit(x, f"{path}.slots.{name}[{i}]")
        if s.get("fallback"):
            visit(s["fallback"], f"{path}.fallback")

    for i, o in enumerate(lst):
        if not isinstance(o, Mapping):
            continue
        if o.get("op") in ("replace", "root"):
            visit(o.get("node"), f"ops[{i}].node")
        elif o.get("op") == "insert":
            for j, n in enumerate(o.get("nodes") or ()):
                visit(n, f"ops[{i}].nodes[{j}]")
    if found:
        app.logger.warning(
            f"publish({quoted(channel)}): inline nodes go to every subscriber unchanged, but these "
            f"carry string props (localized text?): {', '.join(found)}. Publish a section "
            "reference instead (streaming §2.1.1)."
        )
