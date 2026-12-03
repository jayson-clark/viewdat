"""User identity (protocol §14): the stable string that owns stream connections, the ``user``
variant, and version ETags. It is resolved lazily, where it is used."""

from __future__ import annotations

import uuid
from collections.abc import Mapping
from typing import Any

from ._errors import ViewdatError

_SAFE_INT = 2**53


class IdentityError(ViewdatError):
    """The user has no identity: no ``identity=`` option, no ``id`` or ``sub``, and not a string
    or integer itself. A configuration error, answered ``500 internal``."""


def _scalar(v: Any) -> str | None:
    """``v`` as an identity string: a non-empty string, a safe integer (|v| < 2**53, as in the
    TS SDK; never a bool), or a UUID; else ``None``."""
    if isinstance(v, str):
        return v or None
    if isinstance(v, int) and not isinstance(v, bool):
        return str(v) if -_SAFE_INT < v < _SAFE_INT else None
    if isinstance(v, uuid.UUID):
        return str(v)
    return None


def default_identity(user: Any) -> str:
    """The identity of an authenticated user: ``user.id``, else ``user.sub`` (attribute or
    mapping key), else the user itself, each when it is a non-empty string, a safe integer, or
    a UUID (anything else, an empty string or a bool included, falls through to the next).
    Raises ``IdentityError`` otherwise; it never falls back to ``str(user)``, which can hold a
    memory address or changing claims."""
    for key in ("id", "sub"):
        v = user.get(key) if isinstance(user, Mapping) else getattr(user, key, None)
        out = _scalar(v)
        if out is not None:
            return out
    out = _scalar(user)
    if out is not None:
        return out
    raise IdentityError(
        "internal",
        f"can't identify a user of type {type(user).__name__} (no string or integer `id` or "
        "`sub`): pass App(identity=lambda user: ...) returning a stable string",
        status=500,
    )
