"""The rule every ``(kid, secret)`` key follows: seal keys (protocol §7.3.1) and publish keys
(sections §8.4)."""

from __future__ import annotations

import re
from collections.abc import Iterable
from typing import Any

_KID = re.compile(r"[A-Za-z0-9_-]{1,32}")
_MIN_SECRET = 32


def check_key(name: str, key: Any) -> tuple[str, bytes]:
    """The ``kid`` and the secret's bytes of ``key``, or an error about ``name``. The error has
    neither of the two: in a tuple the wrong way round, the ``kid`` is the secret."""
    if not isinstance(key, (tuple, list)) or len(key) != 2:
        raise TypeError(f"{name} isn't a (kid, secret) tuple")
    kid, secret = key
    if not isinstance(kid, str) or not _KID.fullmatch(kid):
        raise ValueError(f"{name}: its kid must be 1 to 32 of A-Za-z0-9_-")
    if not isinstance(secret, str) or len(secret.encode()) < _MIN_SECRET:
        raise ValueError(f"{name}: its secret must be at least {_MIN_SECRET} bytes (UTF-8)")
    return kid, secret.encode()


def check_keys(kind: str, keys: Iterable[Any]) -> dict[str, bytes]:
    """The secrets of ``keys`` by ``kid``, in order. An error names a key by its place:
    ``seal key 2``."""
    out: dict[str, bytes] = {}
    for n, key in enumerate(keys, 1):
        kid, secret = check_key(f"{kind} {n}", key)
        if kid in out:
            raise ValueError(f'{kind} {n}: its kid "{kid}" is used twice')
        out[kid] = secret
    return out
