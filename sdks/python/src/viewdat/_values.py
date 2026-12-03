from __future__ import annotations

from typing import Any

from ._types import EnvRef, LiteralValue, StateRef

_UNSET: Any = object()


def state(key: str, *, eq: Any = _UNSET, not_: bool = False) -> StateRef:
    """A state reference (protocol §4.1)::

    state("plan")                 # the value of state["plan"]
    state("plan", eq="pro")       # True iff state["plan"] == "pro"
    state("hidden", not_=True)    # not truthy(state["hidden"])
    """
    ref: StateRef = {"$state": key}
    if eq is not _UNSET:
        ref["eq"] = eq
    if not_:
        ref["not"] = True
    return ref


def env(key: str, *, eq: Any = _UNSET, min: str | None = None, not_: bool = False) -> EnvRef:
    """An environment reference (protocol §4.4): a fact the client knows about its device.
    ``key`` is ``breakpoint``, ``orientation``, ``colorScheme``, or ``reducedMotion``::

    env("breakpoint")                  # the current breakpoint, e.g. "md"
    env("breakpoint", eq="md")         # True iff it is "md"
    env("breakpoint", min="md")        # True on "md" and every wider breakpoint
    env("breakpoint", min="lg", not_=True)  # True on every breakpoint narrower than "lg"
    env("reducedMotion", not_=True)    # True unless the user asked for reduced motion

    ``min`` compares positions in the catalog's ``breakpoints`` order. It is allowed only on
    ``breakpoint``, and not together with ``eq`` (``ValueError``).
    """
    ref: EnvRef = {"$env": key}
    if eq is not _UNSET:
        ref["eq"] = eq
    if min is not None:
        if key != "breakpoint":
            raise ValueError(f'env("{key}"): min is allowed only on "breakpoint"')
        if eq is not _UNSET:
            raise ValueError('env("breakpoint"): min and eq can\'t be combined')
        ref["min"] = min
    if not_:
        ref["not"] = True
    return ref


def literal(value: Any) -> LiteralValue:
    """Delivers ``value`` verbatim, with no reference resolution inside it (protocol §4.2)."""
    return {"$literal": value}
