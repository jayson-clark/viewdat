"""The development check of ``varies`` (http.md §7): a render that reads a context dimension it
didn't declare fails with ``500 undeclared_varies``. Only development builds a probe, so
production reads the plain ``Context`` and ``ClientInfo`` and pays nothing."""

from __future__ import annotations

from collections.abc import Sequence
from typing import Any

from ._client import CatalogRef, ClientInfo
from ._errors import ViewdatError
from ._request import Context
from ._types import Dimension


class _ProbedClient:
    """A ``ClientInfo`` that records the dimensions read through it."""

    __slots__ = ("_c", "_reads")

    def __init__(self, client: ClientInfo, reads: set[str]) -> None:
        self._c = client
        self._reads = reads

    @property
    def locale(self) -> str | None:
        self._reads.add("locale")
        return self._c.locale

    @property
    def timezone(self) -> str | None:
        self._reads.add("timezone")
        return self._c.timezone

    @property
    def platform(self) -> str | None:
        self._reads.add("platform")
        return self._c.platform

    @property
    def catalog(self) -> CatalogRef:
        self._reads.add("catalog")
        return self._c.catalog

    def supports(self, name: str) -> bool:
        self._reads.add("catalog")
        return self._c.supports(name)

    def __getattr__(self, name: str) -> Any:
        return getattr(self._c, name)


class ProbedContext(Context):
    """A ``Context`` that records the dimensions read through it (``ctx.user``, the identity,
    and ``ctx.client``)."""

    __slots__ = ("reads", "_probed", "_raw")

    reads: set[str]

    @property
    def user(self) -> Any:  # type: ignore[override]
        self.reads.add("user")
        return Context.user.__get__(self)  # type: ignore[attr-defined]

    @property
    def identity(self) -> str:
        self.reads.add("user")
        return Context.identity.fget(self)  # type: ignore[attr-defined,misc]

    @property
    def client(self) -> ClientInfo:  # type: ignore[override]
        return self._probed  # type: ignore[return-value]


def probe(ctx: Context) -> ProbedContext:
    """A probing copy of ``ctx``."""
    p = ProbedContext.__new__(ProbedContext)
    for k in Context.__slots__:
        slot = getattr(Context, k)
        slot.__set__(p, slot.__get__(ctx))
    p.reads = set()
    p._raw = ctx
    p._probed = _ProbedClient(Context.client.__get__(ctx), p.reads)  # type: ignore[attr-defined]
    return p


def unguarded(ctx: Context) -> Context:
    """``ctx`` itself, or the context a probe wraps: for SDK code that reads dimensions on the
    app's behalf and declares what its output varies on another way (a remote section adds the
    platform's ``Vary``, sections §8.1)."""
    return ctx._raw if isinstance(ctx, ProbedContext) else ctx


def check(p: ProbedContext, varies: Sequence[Dimension], what: str) -> None:
    """Fails with ``undeclared_varies`` if ``p`` read a dimension outside ``varies``."""
    extra = sorted(p.reads.difference(varies))
    if extra:
        raise ViewdatError(
            "undeclared_varies",
            f"{what} reads {', '.join(extra)}, which its varies {list(varies)} doesn't declare "
            "(http.md §7)",
            status=500,
        )
