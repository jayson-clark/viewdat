"""Signatures of forwarded channel batches (sections §8.4)."""

from __future__ import annotations

import base64
import hashlib
import hmac
import re
import time
from collections.abc import Sequence
from typing import NamedTuple

from .._keys import check_key, check_keys

#: Seconds a publish signature's ``t`` may differ from this server's clock (sections §8.4).
SIGNATURE_WINDOW = 300


class RemoteKey(NamedTuple):
    """A key for publish signatures (sections §8.4): ``kid`` names it in ``Viewdat-Signature``.
    A plain ``(kid, secret)`` tuple works too. As for a seal key, the ``kid`` is 1 to 32 of
    ``A-Za-z0-9_-`` and the secret is at least 32 bytes (UTF-8)."""

    kid: str
    secret: str


def _hmac(secret: bytes, t: int, body: bytes) -> str:
    mac = hmac.new(secret, f"{t}.".encode() + body, hashlib.sha256).digest()
    return base64.urlsafe_b64encode(mac).rstrip(b"=").decode()


def _bytes(body: bytes | str) -> bytes:
    return body.encode() if isinstance(body, str) else body


def sign_batch(
    body: bytes | str, key: RemoteKey | tuple[str, str], *, now: float | None = None
) -> str:
    """``Viewdat-Signature`` for a forwarded batch: ``t=<unix seconds>,k=<kid>,v1=<base64url
    HMAC-SHA256 of "t.body">``. ``now`` is a Unix time in seconds (default: the clock).
    Raises ``ValueError`` for a key that ``RemoteKey`` doesn't allow."""
    kid, secret = check_key("publish key", key)
    t = int(time.time() if now is None else now)
    return f"t={t},k={kid},v1={_hmac(secret, t, _bytes(body))}"


def verify_signature(
    header: str | None,
    body: bytes | str,
    keys: Sequence[RemoteKey | tuple[str, str]],
    *,
    now: float | None = None,
) -> bool:
    """Whether ``header`` signs ``body`` with one of ``keys``, within 300 seconds of ``now``
    (Unix seconds; default: the clock). Raises ``ValueError`` for a key that ``RemoteKey``
    doesn't allow, or a ``kid`` used twice."""
    secrets = check_keys("publish key", keys)
    if not header:
        return False
    parts: dict[str, str] = {}
    for p in header.split(","):
        k, _, v = p.strip().partition("=")
        parts[k] = v
    t_raw, v1 = parts.get("t", ""), parts.get("v1")
    secret = secrets.get(parts.get("k", ""))
    if secret is None or v1 is None or not re.fullmatch(r"-?[0-9]{1,15}", t_raw):
        return False
    t = int(t_raw)
    if abs((time.time() if now is None else now) - t) > SIGNATURE_WINDOW:
        return False
    return hmac.compare_digest(
        _hmac(secret, t, _bytes(body)).encode(), v1.encode("utf-8", "replace")
    )
