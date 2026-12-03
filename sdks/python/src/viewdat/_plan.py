"""Handler plans: how to call a user function from its signature, validating what arrives."""

from __future__ import annotations

import inspect
import typing
from collections.abc import Callable, Iterable, Sequence
from dataclasses import dataclass, field
from typing import Any

import pydantic

from ._errors import ViewdatError
from ._http import dumps
from ._request import Context
from ._types import Dimension

#: "not given", for options whose value may be ``None`` or a type.
UNSET: Any = object()


def is_async(fn: Any) -> bool:
    return inspect.iscoroutinefunction(fn) or inspect.iscoroutinefunction(
        type(fn).__call__ if callable(fn) else None
    )


async def maybe(v: Any) -> Any:
    return await v if inspect.isawaitable(v) else v


def adapter(tp: Any) -> pydantic.TypeAdapter[Any] | None:
    if tp is None or tp is inspect.Parameter.empty or tp is Any or tp is dict:
        return None
    origin = typing.get_origin(tp) or tp
    if origin is dict and not typing.get_args(tp):
        return None
    return pydantic.TypeAdapter(tp)


def hints(fn: Callable[..., Any], names: Iterable[str], what: str) -> dict[str, Any]:
    """The resolved annotations of the parameters ``names`` (absent when unannotated). An
    annotation that doesn't resolve raises ``TypeError`` here, at registration: validation is
    never silently skipped. Only the parameters named are resolved, so an unresolvable
    annotation elsewhere (``ctx: Context`` imported under ``TYPE_CHECKING``) is fine."""
    wanted = list(names)
    if not wanted:
        return {}
    target: Any = fn
    if not (inspect.isfunction(fn) or inspect.ismethod(fn)) and not isinstance(fn, type):
        target = type(fn).__call__  # a callable object
    try:
        resolved = typing.get_type_hints(target, include_extras=True)
        return {n: resolved[n] for n in wanted if n in resolved}
    except Exception:  # noqa: BLE001 - resolved one by one below, for a precise error
        pass
    try:
        raw = inspect.get_annotations(target)
    except TypeError:
        return {}
    unwrapped = inspect.unwrap(target)
    globalns = getattr(unwrapped, "__globals__", {})
    try:
        localns: dict[str, Any] = dict(inspect.getclosurevars(unwrapped).nonlocals)
    except (TypeError, ValueError):
        localns = {}
    out: dict[str, Any] = {}
    for n in wanted:
        if n not in raw:
            continue
        a = raw[n]
        for _ in range(3):  # a string annotation may itself evaluate to a string
            if not isinstance(a, str):
                break
            try:
                a = eval(a, globalns, localns)  # noqa: S307 - the app's own annotation
            except Exception as e:
                raise TypeError(
                    f'{what}: the type annotation of "{n}" ({raw[n]!r}) does not resolve '
                    f"({type(e).__name__}: {e}). Define the type at module level (string "
                    "annotations, as with `from __future__ import annotations`, are resolved "
                    "from the module's globals) or pass the type explicitly."
                ) from None
        out[n] = a
    return out


def validate_json_strict(ad: pydantic.TypeAdapter[Any], v: Any) -> Any:
    """Strict validation of a value that arrived as JSON. Python-mode strict is tried first (no
    serialization); only when it rejects does the value go through JSON-mode strict, where ISO
    strings are valid datetimes, dates, UUIDs, and Decimals and enums match by value. ``"3"``
    still isn't an int in either mode, but ``2.0`` is: JSON numbers compare by value, so an
    integral float is retried as an integer (the retry rewrites every integral float in the
    payload, including ``Any`` fields)."""
    try:
        return ad.validate_python(v, strict=True)
    except pydantic.ValidationError:
        pass
    n = _integral_floats(v)
    if n is not v:
        try:
            return ad.validate_python(n, strict=True)
        except pydantic.ValidationError:
            pass
    return ad.validate_json(dumps(n), strict=True)


def _integral_floats(v: Any) -> Any:
    """``v`` with every integral float (``2.0``) as an int; ``v`` itself when there is none."""
    t = type(v)
    if t is float:
        return int(v) if v.is_integer() else v
    if t is dict:
        out: dict[str, Any] | None = None
        for k, x in v.items():
            y = _integral_floats(x)
            if y is not x:
                if out is None:
                    out = dict(v)
                out[k] = y
        return v if out is None else out
    if t is list:
        items = [_integral_floats(x) for x in v]
        return v if all(a is b for a, b in zip(items, v, strict=True)) else items
    return v


def validation_message(e: pydantic.ValidationError) -> str:
    return "; ".join(
        f"{'.'.join(str(p) for p in err['loc']) or '(root)'}: {err['msg']}" for err in e.errors()
    )


def parser(ad: pydantic.TypeAdapter[Any] | None, code: str, what: str) -> Callable[[Any], Any]:
    """Validates arriving JSON with ``ad``, as a ``400 <code>``; without an adapter the value
    is passed through as the plain dict it is."""
    if ad is None:
        return lambda v: v

    def parse(v: Any) -> Any:
        try:
            return validate_json_strict(ad, v)
        except pydantic.ValidationError as e:
            raise ViewdatError(
                code, f"invalid {what}: {validation_message(e)}", status=400
            ) from None

    return parse


# ── Events ──────────────────────────────────────────────────────────────────


@dataclass(slots=True)
class EventDef:
    fn: Callable[..., Any]
    #: Validates the request's ``args``; ``None`` when the handler takes none.
    parse_args: Callable[[Any], Any] | None
    parse_state: Callable[[Any], Any]
    name: str
    sync: bool = False
    #: Opens ``sealed`` (protocol §7.3.1).
    sealed: bool = False


def plan_event(name: str, fn: Callable[..., Any], state: Any, sealed: bool) -> EventDef:
    """``fn(ctx)`` or ``fn(ctx, args)``: the args parameter is the one that follows ``ctx``
    (any name), typed by its annotation. The state keys the action sent are ``ctx.state``,
    typed by ``state``. Parameters after the first two need defaults."""
    if not callable(fn):
        raise TypeError(f'event "{name}": missing handler')
    params = [
        p
        for p in inspect.signature(fn).parameters.values()
        if p.kind not in (p.VAR_POSITIONAL, p.VAR_KEYWORD)
    ]
    if not params:
        raise TypeError(f'event "{name}": the handler must take the context as its first parameter')
    args_param = params[1].name if len(params) > 1 else None
    for p in params[2:]:
        if p.default is p.empty:
            raise TypeError(
                f'event "{name}": unexpected parameter "{p.name}" (handlers take ctx and args)'
            )
    args_tp = hints(fn, [args_param], f'event "{name}"').get(args_param) if args_param else None
    return EventDef(
        fn,
        parser(adapter(args_tp), "invalid_args", "args") if args_param else None,
        parser(adapter(None if state is UNSET else state), "invalid_state", "state"),
        name,
        not is_async(fn),
        sealed,
    )


# ── Views and path parameters ─────────────────────────────────────────────


@dataclass(slots=True)
class ViewDef:
    fn: Callable[..., Any]
    keys: tuple[str, ...]
    version: Callable[..., Any] | None
    varies: list[Dimension] | None
    cache: str | None
    sync: bool = False
    sync_etag: bool = False
    call: Callable[[Callable[..., Any], Context], Any] = field(default=lambda f, c: f(c))
    call_version: Callable[[Callable[..., Any], Context], Any] = field(default=lambda f, c: f(c))


def plan_params(
    fn: Callable[..., Any], keys: Sequence[str], what: str
) -> Callable[[Callable[..., Any], Context], Any]:
    """Calls ``fn(ctx, **path_params)``, passing only the parameters it declares (``params`` gets
    the whole dict) and converting annotated ones with pydantic. A failed conversion is a 404."""
    params = list(inspect.signature(fn).parameters.values())[1:]
    resolved = hints(fn, (p.name for p in params if p.name in keys), what)
    plan: list[tuple[str, pydantic.TypeAdapter[Any] | None]] = []
    var_kw = False
    for p in params:
        if p.kind == p.VAR_KEYWORD:
            var_kw = True
        elif p.kind == p.VAR_POSITIONAL:
            continue
        elif p.name == "params":
            plan.append(("params", None))
        elif p.name in keys:
            tp = resolved.get(p.name)
            plan.append((p.name, None if tp in (None, str) else adapter(tp)))
        elif p.default is p.empty:
            raise TypeError(
                f'{what}: parameter "{p.name}" is not a path parameter '
                f"({', '.join(keys) or 'none'})"
            )
    if not plan and not var_kw:
        return lambda f, c: f(c)

    def call(f: Callable[..., Any], c: Context) -> Any:
        kw: dict[str, Any] = dict(c.params) if var_kw else {}
        for name, ad in plan:
            if name == "params":
                kw[name] = c.params
                continue
            v: Any = c.params[name]
            if ad is not None:
                try:
                    v = ad.validate_python(v)
                except pydantic.ValidationError:
                    raise ViewdatError("not_found", f"no view at {c.path}", status=404) from None
            kw[name] = v
        return f(c, **kw)

    return call
