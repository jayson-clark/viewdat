"""Section expansion (spec/sections.md §3) and ``sectionId`` stamping on server actions (§5)."""

from __future__ import annotations

import asyncio
import dataclasses
import inspect
import math
from collections.abc import Awaitable, Callable, Mapping, Sequence
from dataclasses import dataclass, field
from types import CoroutineType
from typing import TYPE_CHECKING, Any

from ._errors import Logger, ViewdatError
from ._nodes import to_ops
from ._probe import check, probe
from ._tasks import gather, in_thread
from ._types import DIMENSIONS, Dimension, Node, Op, SrcMark

if TYPE_CHECKING:
    from ._remote import RemoteIds

#: A reference in the source is depth 1; a reference in its output depth 2; ... (sections §3).
MAX_SECTION_DEPTH = 8
#: Default timeout of a deferred render, in seconds (streaming §1.3).
DEFAULT_DEFER_TIMEOUT = 30.0

#: Seconds a section of a published batch may take: later batches of the channel wait for it
#: (streaming §2.2.2).
CHANNEL_SECTION_TIMEOUT = 10.0


@dataclass(slots=True)
class SectionDef:
    """A registered section. ``render(ctx, params)`` returns one node, or ``None`` to show
    nothing (sync or async);
    ``parse(params)`` validates params (raising ``ValueError`` with a message)."""

    render: Callable[[Any, Any], Any]
    parse: Callable[[Mapping[str, Any]], Any] | None = None
    varies: list[Dimension] | None = None
    meta: dict[str, Any] | None = None
    params_schema: dict[str, Any] | None = None
    #: The render function isn't async (it runs in a worker thread unless the app is inline).
    sync: bool = False


@dataclass(slots=True)
class ExpandEnv:
    sections: Mapping[str, SectionDef]
    dev: bool
    logger: Logger
    #: The render context for a section instance: the innermost reference id, and the depth its
    #: ``ctx.section`` continues from.
    ctx: Callable[[str | None, int], Any] = field(default=lambda _sid, _depth: None)
    #: Run non-async section renders (and deferred renders) in a worker thread.
    threaded: bool = False
    #: Failures without a fallback are removed and logged even in development (channel
    #: expansion never fails a message, streaming §2.2.2).
    lenient: bool = False
    #: Called with the ``varies`` of every section this expansion renders, nested ones
    #: included; an unregistered or failing section reports every dimension. Channel fan-out
    #: uses it to check that a variant's output may be shared.
    track: Callable[[Sequence[Dimension]], Any] | None = None
    #: How ``defer`` parts are handled. Default: awaited inline with a 30 s timeout.
    defer: DeferEnv | None = None
    #: A section whose output has a ``seal: true`` action fails as ``render_failed``: channel
    #: batches have no view path to seal for (protocol §7.3.1).
    no_seal: bool = False
    #: Apps with remotes: the remote ids the response shows. ``ctx.section`` has none: its node's
    #: are taken where it is put.
    ids: RemoteIds | None = None
    #: Stamps ``$src`` on the root of each expansion of a reference in the source document
    #: (development and previews, sections §3.1).
    src: bool = False


@dataclass(slots=True)
class DeferEnv:
    #: Default timeout of a deferred render, in seconds.
    timeout: float = DEFAULT_DEFER_TIMEOUT
    #: Progressive responses: called for each defer met while expanding; the placeholder goes
    #: into the tree and the part is rendered separately. Without it, defers are awaited inline
    #: (streaming §1.3).
    collect: Callable[[Mapping[str, Any], str | None, int], None] | None = None


class _Nothing:
    __slots__ = ()

    def __repr__(self) -> str:
        return "NOTHING"


#: A section with nothing to show (sections §2), as ``_expand_ref`` reports it: in a list or a
#: fallback it is left out like a removed failure, but a document root becomes empty, a
#: ``replace`` a ``remove``, and a reference to it shows nothing.
NOTHING: Any = _Nothing()


def _is_ref(s: Mapping[str, Any]) -> bool:
    return "type" not in s and isinstance(s.get("section"), str)


def is_defer(s: Any) -> bool:
    """Whether ``s`` is a ``defer(...)`` part (streaming §1.3)."""
    return (
        isinstance(s, Mapping)
        and "type" not in s
        and isinstance(s.get("defer"), str)
        and "render" in s
    )


async def expand_document[D: Mapping[str, Any]](doc: D, env: ExpandEnv) -> D:
    """Expands every section reference in a source document: siblings concurrently with order
    preserved, recursively to depth 8, ids inherited, failures replaced by their fallback,
    removed (production), or raised (development, as a ``ViewdatError`` with code
    ``unknown_section``, ``invalid_params``, ``render_failed``, or
    ``section_depth_exceeded``). Subtrees
    without references are returned as-is; nothing is mutated. An empty document
    (``root: None``, protocol §2.1) is returned as-is."""
    src = doc["root"]
    if src is None:
        return doc
    own = src if env.ids is None else env.ids.own(src)
    r = _expand_or_nothing(own, 0, None, env, ("root",) if env.src else None)
    if type(r) is CoroutineType:
        r = await r
    if r is NOTHING:
        # A root section with nothing to show makes the view empty (sections §2).
        out = dict(doc)
        out["root"] = None
        return out  # type: ignore[return-value]
    if r is None:
        raise ViewdatError(
            "render_failed", "the document root section failed and has no fallback", status=500
        )
    if r is src:
        return doc
    out = dict(doc)
    out["root"] = r
    return out  # type: ignore[return-value]


async def expand_ops(lst: Sequence[Any], env: ExpandEnv) -> list[Op]:
    """Expands references in ``replace.node``, ``root.node``, and ``insert.nodes``. Falsy
    entries and ops left without nodes are dropped (a ``root`` op whose node is ``None`` in the
    source empties the view and is kept)."""
    results: list[Any] = []
    pending: list[tuple[int, Any]] = []
    ops = to_ops(lst)
    if (ids := env.ids) is not None:
        ops = ids.own_ops(ops)
    for o in ops:
        kind = o.get("op")
        if kind == "replace" or (kind == "root" and o.get("node") is not None):
            name = o.get("id") if kind == "replace" else None
            r = _expand_or_nothing(o["node"], 0, None, env, None, name)
        elif kind == "insert":
            r = _expand_list(o["nodes"], 0, None, env)
        else:
            results.append(o)
            continue
        if type(r) is CoroutineType:
            pending.append((len(results), r))
        results.append((o, r))
    if pending:
        done = await gather(*(c for _, c in pending))
        for (i, _), v in zip(pending, done, strict=True):
            results[i] = (results[i][0], v)
    out: list[Op] = []
    for item in results:
        if type(item) is not tuple:
            out.append(item)
            continue
        o, r = item
        if o["op"] != "insert":
            if r is None:
                continue  # failed and removed (production)
            if r is NOTHING:
                # A section with nothing to show now takes away what it showed (sections §2).
                if o["op"] == "root":
                    out.append({"op": "root", "node": None})
                elif o.get("id") is not None:
                    out.append({"op": "remove", "id": o["id"], "ifExists": True})
                continue
            if o["op"] == "replace" and "type" not in o["node"]:
                r = _named(r, o.get("id"), env)
            out.append(o if r is o["node"] else {**o, "node": r})
        else:
            if not r:
                continue
            out.append(o if r is o["nodes"] else {**o, "nodes": r})
    return out


async def expand_one(
    ref: Mapping[str, Any], env: ExpandEnv, section_id: str | None, depth: int
) -> Node:
    """Expands one reference and returns its node. Unlike in-tree expansion, a failure without a
    fallback always raises (this backs ``ctx.section``)."""
    # Its ids are claimed with the output that shows it.
    if env.ids is not None:
        env = dataclasses.replace(env, ids=None)
    out = await _expand_ref(ref, depth, section_id, env, True)
    assert out is not None and out is not NOTHING  # strict: a node, or it raises
    return out


def _expand_source(
    src: Any,
    depth: int,
    sid: str | None,
    env: ExpandEnv,
    path: tuple[Any, ...] | None = None,
    name: str | None = None,
) -> Any:
    """``path`` locates ``src`` for ``$src``; ``None`` when no ``$src`` is being stamped.
    ``name``: see ``_named``."""
    if type(src) is not dict and not isinstance(src, Mapping):
        return src  # not a node: the encoder reports it
    if "type" not in src:
        if isinstance(src.get("section"), str):
            return _or_none(_expand_ref(src, depth + 1, sid, env, False, path, name))
        if isinstance(src.get("defer"), str) and "render" in src:
            return _expand_defer(src, depth, sid, env)
    return _expand_node(src, depth, sid, env, path)


async def _or_none(r: Awaitable[Any]) -> Any:
    n = await r
    return None if n is NOTHING else n


def _expand_or_nothing(
    src: Any,
    depth: int,
    sid: str | None,
    env: ExpandEnv,
    path: tuple[Any, ...] | None = None,
    name: str | None = None,
) -> Any:
    """``_expand_source``, telling a section with nothing to show (``NOTHING``) apart from a
    failure (``None``)."""
    if type(src) is dict or isinstance(src, Mapping):
        if "type" not in src and isinstance(src.get("section"), str):
            return _expand_ref(src, depth + 1, sid, env, False, path, name)
    return _expand_source(src, depth, sid, env, path)


def _named(node: Any, name: str | None, env: ExpandEnv) -> Any:
    """What is put in place of the node ``name``, by a ``replace`` or a deferred part, has that
    id, whatever its output calls it: a client refuses the whole batch otherwise. One without an
    id gets it here only when it counts as a remote id."""
    nid = node.get("id")
    if name is None or nid == name:
        return node
    if nid is None and (env.ids is None or not env.ids.remote(name)):
        return node
    if env.dev and nid is not None:
        env.logger.warning(
            f'the node put in place of "{name}" has the id "{node["id"]}", which was replaced'
        )
    return {**node, "id": name}


def _as_is(n: Any, env: ExpandEnv, name: str | None = None) -> Any:
    """A placeholder or a fallback: nodes the host wrote, put in the page as they are."""
    return n if env.ids is None else env.ids.own(n, name)


# ── Deferred parts (streaming §1.3) ─────────────────────────────────────────


def _expand_defer(d: Mapping[str, Any], depth: int, sid: str | None, env: ExpandEnv) -> Any:
    de = env.defer
    if de is None or de.collect is None:
        return _await_defer(d, depth, sid, env)
    de.collect(d, sid, depth)
    # A defer inside the placeholder has nothing to stream into: it is awaited inline.
    placeholder = _as_is(placeholder_of(d), env, d["defer"])
    return _expand_source(placeholder, depth, sid, inline_env(env), None, d["defer"])


def inline_env(env: ExpandEnv) -> ExpandEnv:
    """The env for content that can't stream: deferred renders, placeholders."""
    if env.defer is None or env.defer.collect is None:
        return env
    return dataclasses.replace(env, defer=DeferEnv(env.defer.timeout))


def placeholder_of(d: Mapping[str, Any]) -> Any:
    """The placeholder, carrying the defer id."""
    p = d["placeholder"]
    if is_defer(p):
        raise ViewdatError(
            "invalid_output",
            f'defer "{d["defer"]}": the placeholder can\'t itself be deferred',
            status=500,
        )
    return _with_id(p, d["defer"])


def _defer_error(
    d: Mapping[str, Any], what: str, cause: BaseException | None = None
) -> ViewdatError:
    e = ViewdatError("render_failed", f'defer "{d["defer"]}" {what}', status=500)
    e.__cause__ = cause
    return e


async def run_defer(d: Mapping[str, Any], default_timeout: float, threaded: bool = False) -> Any:
    """Runs a defer's render with its timeout; raises ``render_failed`` if it raises or times
    out. Cancelling the calling task cancels the render."""
    r = d["render"]
    t = d.get("timeout")
    if t is None:
        t = default_timeout
    cm = asyncio.timeout(t if t is not None and math.isfinite(t) else None)
    try:
        async with cm:
            if callable(r):
                if threaded and not _is_async_callable(r):
                    v = await in_thread(r)
                else:
                    v = r()
            else:
                v = r  # an awaitable (a coroutine object), awaited once
            if inspect.isawaitable(v):
                v = await v
        return v
    except TimeoutError as e:
        if cm.expired():
            raise _defer_error(d, f"timed out after {t:g} s") from None
        raise _defer_error(d, f"raised: {e!r}", e) from e
    except Exception as e:
        raise _defer_error(d, f"raised: {e}", e) from e


def _is_async_callable(fn: Any) -> bool:
    return inspect.iscoroutinefunction(fn) or inspect.iscoroutinefunction(type(fn).__call__)


def close_unstarted(d: Mapping[str, Any]) -> None:
    """Closes a defer's coroutine object that will never be awaited (its part was dropped), so
    Python doesn't warn that it was never awaited."""
    r = d.get("render")
    if inspect.iscoroutine(r) and inspect.getcoroutinestate(r) == inspect.CORO_CREATED:
        r.close()


async def resolve_defer(
    d: Mapping[str, Any], depth: int, sid: str | None, env: ExpandEnv
) -> Node | ViewdatError:
    """Renders a deferred part with its timeout, then expands the output inline (nested defers
    are awaited). Returns the node, which gets the defer's id (a node with another id is given
    the defer's id, with a warning in development), or the ``render_failed`` error."""
    inline = inline_env(env)
    release: Callable[[], None] | None = None
    try:
        timeout = inline.defer.timeout if inline.defer is not None else DEFAULT_DEFER_TIMEOUT
        out = await run_defer(d, timeout, env.threaded)
        if not isinstance(out, Mapping):
            raise _defer_error(d, "returned no node")
        if "type" in out:
            out = _named(out, d["defer"], env)
        if inline.ids is not None:
            await inline.ids.ready()
            release = inline.ids.claim(out)
        node = _expand_source(out, depth, sid, inline, None, d["defer"])
        if type(node) is CoroutineType:
            node = await node
        if not node:
            raise _defer_error(d, "rendered a section that failed and has no fallback")
        return _with_id(_named(node, d["defer"], env), d["defer"])
    except Exception as e:
        if release is not None:
            release()
        if isinstance(e, ViewdatError):
            return e
        return _defer_error(d, f"failed: {e}", e)


def expand_defer_fallback(d: Mapping[str, Any], depth: int, sid: str | None, env: ExpandEnv) -> Any:
    """Expands a defer's fallback for its slot (id set): a node, ``None`` (it failed in
    production), or a coroutine of one."""
    fb = _as_is(_with_id(d["fallback"], d["defer"]), env, d["defer"])
    return _expand_source(fb, depth, sid, inline_env(env), None, d["defer"])


async def _await_defer(
    d: Mapping[str, Any], depth: int, sid: str | None, env: ExpandEnv
) -> Node | None:
    r = await resolve_defer(d, depth, sid, env)
    if not isinstance(r, ViewdatError):
        return r
    if d.get("fallback") is not None:
        env.logger.error(f"{r.message}; using its fallback", exc_info=r.__cause__)
        fb = expand_defer_fallback(d, depth, sid, env)
        if type(fb) is CoroutineType:
            fb = await fb
        return fb
    if env.dev and not env.lenient:
        raise r
    env.logger.error(f"{r.message}; removed", exc_info=r.__cause__)
    return None


def _expand_list(
    lst: Sequence[Any],
    depth: int,
    sid: str | None,
    env: ExpandEnv,
    path: tuple[Any, ...] | None = None,
) -> Any:
    results = []
    is_async = False
    changed = False
    for i, s in enumerate(lst):
        p = None if path is None else (*path, i)
        # A plain node (the common case) skips _expand_source's reference check.
        if type(s) is dict and "type" in s:
            r = _expand_node(s, depth, sid, env, p)
        else:
            r = _expand_source(s, depth, sid, env, p)
        if type(r) is CoroutineType:
            is_async = True
        elif r is not s:
            changed = True
        results.append(r)
    if is_async:
        return _gather_list(results)
    if changed:
        return [n for n in results if n is not None]
    return lst


async def _gather_list(results: list[Any]) -> list[Node]:
    idx = [i for i, r in enumerate(results) if type(r) is CoroutineType]
    done = await gather(*(results[i] for i in idx))
    for i, v in zip(idx, done, strict=True):
        results[i] = v
    return [n for n in results if n is not None]


def _expand_node(
    n: Mapping[str, Any],
    depth: int,
    sid: str | None,
    env: ExpandEnv,
    path: tuple[Any, ...] | None = None,
) -> Any:
    ch = n.get("children")
    slots = n.get("slots")
    fb = n.get("fallback")
    if not ch and not slots and not fb:
        return n
    c = (
        _expand_list(ch, depth, sid, env, None if path is None else (*path, "children"))
        if ch
        else ch
    )
    f = (
        _expand_source(fb, depth, sid, env, None if path is None else (*path, "fallback"))
        if fb
        else fb
    )
    names: list[str] = []
    slot_vals: list[Any] = []
    if slots:
        for name, lst in slots.items():
            names.append(name)
            slot_vals.append(
                _expand_list(lst, depth, sid, env, None if path is None else (*path, "slots", name))
                if lst
                else lst
            )
    parts = [c, f, *slot_vals]
    if any(type(p) is CoroutineType for p in parts):
        return _assemble_async(n, parts, names)
    return _assemble(n, parts, names)


async def _assemble_async(n: Mapping[str, Any], parts: list[Any], names: list[str]) -> Node:
    idx = [i for i, p in enumerate(parts) if type(p) is CoroutineType]
    done = await gather(*(parts[i] for i in idx))
    for i, v in zip(idx, done, strict=True):
        parts[i] = v
    return _assemble(n, parts, names)


def _assemble(n: Mapping[str, Any], parts: list[Any], names: list[str]) -> Any:
    c, f = parts[0], parts[1]
    slots = n.get("slots")
    same = c is n.get("children") and f is n.get("fallback")
    if same and slots:
        for i, name in enumerate(names):
            if parts[2 + i] is not slots[name]:
                same = False
                break
    if same:
        return n
    out = dict(n)
    if c is not None:
        out["children"] = c
    if n.get("fallback") and f is None:
        del out["fallback"]
    elif f is not None:
        out["fallback"] = f
    if names:
        out["slots"] = {name: parts[2 + i] for i, name in enumerate(names)}
    return out


async def _expand_ref(
    ref: Mapping[str, Any],
    depth: int,
    outer_sid: str | None,
    env: ExpandEnv,
    strict: bool,
    path: tuple[Any, ...] | None = None,
    name: str | None = None,
) -> Any:
    """The reference's node; ``None`` when it failed and was removed (production); ``NOTHING``
    when it has nothing to show (never when ``strict``: that raises)."""
    rid = ref.get("id")
    sid = rid if rid is not None else outer_sid
    release: Callable[[], None] | None = None
    try:
        if depth > MAX_SECTION_DEPTH:
            raise _section_error(
                "section_depth_exceeded", ref, f"nested deeper than {MAX_SECTION_DEPTH} references"
            )
        d = env.sections.get(ref["section"])
        if d is None:
            raise _section_error("unknown_section", ref, "is not registered")
        if env.track is not None:
            env.track(d.varies if d.varies is not None else DIMENSIONS)
        params: Any = ref.get("params") or {}
        if d.parse is not None:
            try:
                params = d.parse(params)
            except ValueError as e:
                raise _section_error("invalid_params", ref, f"has invalid params: {e}") from e
        ctx = env.ctx(sid, depth)
        # Development: a section that declares ``varies`` is checked against what it reads.
        probed = d.varies is not None and env.dev
        if probed:
            ctx = probe(ctx)
        limit = asyncio.timeout(CHANNEL_SECTION_TIMEOUT if env.lenient else None)
        try:
            if env.threaded and d.sync:
                async with limit:
                    out = await in_thread(d.render, ctx, params)
            else:
                out = d.render(ctx, params)
                if inspect.isawaitable(out):
                    async with limit:
                        out = await out
        except Exception as e:
            if limit.expired():
                what = f"took longer than {CHANNEL_SECTION_TIMEOUT:g} s"
                raise _section_error("render_failed", ref, what) from None
            raise _section_error("render_failed", ref, f"raised: {e}") from e
        if probed:
            check(ctx, d.varies, f'section "{ref["section"]}"')  # type: ignore[arg-type]
        # Nothing to show is not a failure (sections §2): no fallback, nothing in its place.
        if out is None and not strict:
            return NOTHING
        if not isinstance(out, Mapping):
            raise _section_error("render_failed", ref, "returned no node")
        if env.no_seal and (ev := sealed_event(out)) is not None:
            raise _section_error("render_failed", ref, _NO_SEAL.format(ev))
        if name is not None and "type" in out:
            out = _named(out, name, env)
        if env.ids is not None:
            if name is None and out.get("id") is None and not is_defer(out):
                # The id it inherits below counts too.
                if env.ids.remote(ref.get("id")):
                    out = {**out, "id": ref["id"]}
            release = env.ids.claim(out)
        node = _expand_or_nothing(out, depth, sid, env, None if path is None else (), name)
        if type(node) is CoroutineType:
            node = await node
    except Exception as e:
        if release is not None:
            release()
        if env.track is not None:
            env.track(DIMENSIONS)
        return _failed(ref, e, env, strict)
    fallback = ref.get("fallback")
    if node is NOTHING:
        # Its output is a reference to a section with nothing to show: so has this one.
        if strict:
            raise _section_error("render_failed", ref, "rendered a section with nothing to show")
        return NOTHING
    if node is None:
        # Its output root failed (production) and was removed.
        return _as_is(_with_id(fallback, rid), env) if fallback else None
    if rid is not None:
        nid = node.get("id")
        if nid is None:
            node = {**node, "id": rid}
        elif nid != rid and env.dev:
            env.logger.warning(
                f'section "{ref["section"]}": the output\'s id "{nid}" wins; '
                f'the reference id "{rid}" was ignored'
            )
        node = stamp_node(node, rid)
    if path is not None:
        mark = SrcMark(section=ref["section"], path=".".join(map(str, path)))
        if rid is not None:
            mark["ref"] = rid
        node = {**node, "$src": mark}
    return node


def _failed(ref: Mapping[str, Any], e: Exception, env: ExpandEnv, strict: bool) -> Node | None:
    err = e if isinstance(e, ViewdatError) else _section_error("render_failed", ref, str(e))
    fallback = ref.get("fallback")
    if err.code == "undeclared_varies" and not env.lenient:
        raise err  # a bug in the section, whatever its fallback
    if fallback:
        env.logger.error(f"{err.message} ({err.code}); using its fallback", exc_info=e.__cause__)
        return _as_is(_with_id(fallback, ref.get("id")), env)
    if (env.dev and not env.lenient) or strict:
        raise err
    env.logger.error(f"{err.message} ({err.code}); removed", exc_info=e.__cause__)
    return None


def _section_error(code: str, ref: Mapping[str, Any], what: str) -> ViewdatError:
    rid = ref.get("id")
    name = f'section "{ref["section"]}"' + (f' (id "{rid}")' if rid else "")
    return ViewdatError(code, f"{name} {what}", status=500)


def _with_id(n: Mapping[str, Any], rid: str | None) -> Node:
    if rid is not None and n.get("id") is None:
        return {**n, "id": rid}
    return n  # type: ignore[return-value]


# ── Sealed actions in published batches (protocol §7.3.1) ───────────────────

_NO_SEAL = 'seals the action for event "{}", but a published batch has no view path to seal for'


def sealed_event(s: Any) -> str | None:
    """The event of the first ``seal: true`` server action in a node, action, or op, or
    ``None``. A section reference counts for its fallback only: its rendering is checked when it
    expands."""
    if not isinstance(s, Mapping):
        return None
    d = s.get("do")
    if d == "server":
        if s.get("seal") is True:
            return str(s.get("event"))
        for o in s.get("optimistic") or ():
            if (e := sealed_event(o)) is not None:
                return e
        e = s.get("onError")
        return sealed_event(e) if e else None
    if d == "sequence":
        return next((e for a in s["actions"] if (e := sealed_event(a)) is not None), None)
    if d == "apply":
        return next((e for o in s["ops"] if (e := sealed_event(o)) is not None), None)
    if d is not None:
        return None
    kind = s.get("op")
    if kind is not None:
        if kind == "replace" or kind == "root":
            return sealed_event(s.get("node"))
        if kind == "insert":
            return next((e for n in s["nodes"] if (e := sealed_event(n)) is not None), None)
        if kind == "update" or kind == "run":
            nodes: list[Any] = [s.get("action"), *(s.get("on") or {}).values()]
        else:
            return None
    elif "type" in s:
        nodes = [*(s.get("on") or {}).values(), *(s.get("children") or ()), s.get("fallback")]
        for lst in (s.get("slots") or {}).values():
            nodes.extend(lst)
    elif _is_ref(s):
        nodes = [s.get("fallback")]
    else:
        return None  # a defer
    return next((e for n in nodes if n and (e := sealed_event(n)) is not None), None)


# ── Stamping `sectionId` on server actions (sections §5) ──────────────────────


def _map_same(lst: Sequence[Any], f: Callable[[Any], Any]) -> Any:
    """Maps ``lst`` with ``f``, returning ``lst`` itself if nothing changed."""
    out = None
    for i, x in enumerate(lst):
        y = f(x)
        if y is not x:
            if out is None:
                out = list(lst)
            out[i] = y
    return lst if out is None else out


def _stamp_src(s: Any, sid: str) -> Any:
    return s if not isinstance(s, Mapping) or _is_ref(s) else stamp_node(s, sid)


def stamp_node(n: Mapping[str, Any], sid: str) -> Any:
    out: dict[str, Any] | None = None
    on = n.get("on")
    if on:
        new_on = None
        for e, a in on.items():
            if not a:
                continue
            s = _stamp_action(a, sid)
            if s is not a:
                if new_on is None:
                    new_on = dict(on)
                new_on[e] = s
        if new_on is not None:
            out = dict(n)
            out["on"] = new_on
    ch = n.get("children")
    if ch:
        c = _map_same(ch, lambda x: _stamp_src(x, sid))
        if c is not ch:
            if out is None:
                out = dict(n)
            out["children"] = c
    slots = n.get("slots")
    if slots:
        for k, lst in slots.items():
            c = _map_same(lst, lambda x: _stamp_src(x, sid))
            if c is not lst:
                if out is None:
                    out = dict(n)
                if out["slots"] is slots:
                    out["slots"] = dict(slots)
                out["slots"][k] = c
    fb = n.get("fallback")
    if fb:
        f = _stamp_src(fb, sid)
        if f is not fb:
            if out is None:
                out = dict(n)
            out["fallback"] = f
    return n if out is None else out


def _stamp_action(a: Mapping[str, Any], sid: str) -> Any:
    d = a.get("do")
    if d == "server":
        on_error = a.get("onError")
        e = _stamp_action(on_error, sid) if on_error else on_error
        opt = a.get("optimistic")
        p = _map_same(opt, lambda o: _stamp_op(o, sid)) if opt else opt
        needs = a.get("sectionId") is None
        if not needs and e is on_error and p is opt:
            return a
        out = dict(a)
        if needs:
            out["sectionId"] = sid
        if e:
            out["onError"] = e
        if p:
            out["optimistic"] = p
        return out
    if d == "sequence":
        lst = a["actions"]
        s = _map_same(lst, lambda x: _stamp_action(x, sid))
        return a if s is lst else {**a, "actions": s}
    if d == "apply":
        lst = a["ops"]
        s = _map_same(lst, lambda o: _stamp_op(o, sid))
        return a if s is lst else {**a, "ops": s}
    return a


def _stamp_op(o: Mapping[str, Any], sid: str) -> Any:
    kind = o.get("op")
    if kind == "replace" or kind == "root":
        n = _stamp_src(o["node"], sid)
        return o if n is o["node"] else {**o, "node": n}
    if kind == "insert":
        n = _map_same(o["nodes"], lambda x: _stamp_src(x, sid))
        return o if n is o["nodes"] else {**o, "nodes": n}
    if kind == "update":
        on = o.get("on")
        if not on:
            return o
        new_on = None
        for e, a in on.items():
            if not a:
                continue
            s = _stamp_action(a, sid)
            if s is not a:
                if new_on is None:
                    new_on = dict(on)
                new_on[e] = s
        return o if new_on is None else {**o, "on": new_on}
    return o


__all__ = [
    "DEFAULT_DEFER_TIMEOUT",
    "MAX_SECTION_DEPTH",
    "DeferEnv",
    "ExpandEnv",
    "SectionDef",
    "expand_document",
    "expand_one",
    "expand_ops",
    "sealed_event",
]
