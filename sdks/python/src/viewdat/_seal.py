"""Sealed args (protocol §7.3.1): seal keys, the routed path, and opening a seal.

``sealed = "<kid>.<payload>.<mac>"``: the payload is the base64url of the JSON
``{"e": event, "a": args, "p": path}`` and the mac is the base64url of HMAC-SHA256 over
``"<kid>.<payload>"``. The payload is readable by anyone: a seal is tamper-proof, not secret."""

from __future__ import annotations

import base64
import hmac
import re
from collections.abc import Mapping, Sequence
from typing import Any
from urllib.parse import unquote_to_bytes

import orjson

from ._errors import ViewdatError

_KID = re.compile(r"[A-Za-z0-9_-]{1,32}")
_SEALED = re.compile(r"([A-Za-z0-9_-]{1,32})\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]{43})")
_BAD_PCT = re.compile(r"%(?![0-9A-Fa-f]{2})")
_MIN_SECRET = 32


class Unsealable(ValueError):
    """Something a seal can't cover: args that aren't JSON, or a path that doesn't decode."""


def routed_path(path: str) -> str:
    """The routed path of ``path``, a percent-encoded path relative to the mount: the query
    removed, percent-decoded as UTF-8 once. Raises ``Unsealable`` for an invalid percent
    sequence, bytes that aren't UTF-8, or a path that doesn't start with ``/``."""
    p = path.partition("?")[0]
    if "%" in p:
        if _BAD_PCT.search(p):
            raise Unsealable(f"the path {path!r} has an invalid percent sequence")
        try:
            p = unquote_to_bytes(p).decode("utf-8")
        except UnicodeDecodeError:
            raise Unsealable(f"the path {path!r} is not valid UTF-8") from None
    if not p.startswith("/"):
        raise Unsealable(f"the path {path!r} does not start with /")
    return p


def _check_json(v: Any, at: str) -> None:
    """One walk: ``orjson`` writes NaN and the infinities as ``null`` without a word."""
    if isinstance(v, float):
        if v != v or v in (float("inf"), float("-inf")):
            raise Unsealable(f"the arg {at} is {v}, which isn't JSON")
    elif isinstance(v, Mapping):
        for k, x in v.items():
            _check_json(x, f"{at}.{k}")
    elif isinstance(v, (list, tuple)):
        for i, x in enumerate(v):
            _check_json(x, f"{at}[{i}]")


def _b64(b: bytes) -> str:
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode()


class SealKeys:
    """The app's keys, in order: the first seals, all open. Raises ``ValueError`` for a bad
    ``kid`` (1 to 32 of ``A-Za-z0-9_-``), a duplicate ``kid``, or a secret under 32
    bytes (UTF-8)."""

    __slots__ = ("kid", "_secret", "_all")

    #: The id of the key that seals.
    kid: str

    def __init__(self, keys: Sequence[tuple[str, str]]) -> None:
        if isinstance(keys, (str, bytes, Mapping)):
            raise TypeError("seal_keys is a list of (kid, secret) tuples")
        items = list(keys)
        if not items:
            raise ValueError("seal_keys is empty")
        self._all: dict[str, bytes] = {}
        for kid, secret in items:
            if not isinstance(kid, str) or not _KID.fullmatch(kid):
                raise ValueError(f"seal key id {kid!r} must be 1 to 32 of A-Za-z0-9_-")
            if kid in self._all:
                raise ValueError(f'seal key id "{kid}" is used twice')
            if not isinstance(secret, str) or len(secret.encode()) < _MIN_SECRET:
                raise ValueError(
                    f'the secret of seal key "{kid}" must be at least {_MIN_SECRET} bytes (UTF-8)'
                )
            self._all[kid] = secret.encode()
        self.kid, self._secret = next(iter(self._all.items()))

    def seal(self, event: str, args: Any, path: str) -> str:
        """The ``sealed`` string for ``args`` (``None``: ``{}``) and a routed ``path``."""
        _check_json(args, "args")
        try:
            payload = orjson.dumps({"e": event, "a": args if args is not None else {}, "p": path})
        except (orjson.JSONEncodeError, TypeError) as e:  # not JSON, or a lone surrogate
            raise Unsealable(str(e)) from None
        head = f"{self.kid}.{_b64(payload)}"
        return f"{head}.{_b64(hmac.digest(self._secret, head.encode(), 'sha256'))}"

    def open(self, sealed: str, event: str, path: str) -> dict[str, Any] | None:
        """The args inside ``sealed`` when it is genuine (MAC compared in constant time) and
        made for this ``event`` and routed ``path``, else ``None``."""
        m = _SEALED.fullmatch(sealed)
        secret = self._all.get(m.group(1)) if m else None
        if m is None or secret is None:
            return None
        head = f"{m.group(1)}.{m.group(2)}"
        if not hmac.compare_digest(_b64(hmac.digest(secret, head.encode(), "sha256")), m.group(3)):
            return None
        try:
            p = orjson.loads(base64.urlsafe_b64decode(m.group(2) + "=" * (-len(m.group(2)) % 4)))
        except ValueError:
            return None
        if not isinstance(p, dict) or p.get("e") != event or p.get("p") != path:
            return None
        a = p.get("a")
        return a if isinstance(a, dict) else None


class Sealing:
    """What an encoder seals with: the keys (``None``: sealing isn't configured) and the view
    path of the output (a document's own path, or the path of the event request). The path is
    checked on first use."""

    __slots__ = ("keys", "_path", "_routed")

    keys: SealKeys | None

    def __init__(self, keys: SealKeys | None, path: str | None) -> None:
        self.keys = keys
        self._path = path
        self._routed: str | None = None

    def with_path(self, path: str | None) -> Sealing:
        return Sealing(self.keys, path)

    def seal(self, event: str, args: Any) -> str:
        """The ``sealed`` of a ``seal: true`` action. Raises ``Unsealable`` when the path
        doesn't decode or the args of a sealed action aren't JSON."""
        keys = self.keys
        if keys is None:
            raise Unsealable("seal: true needs the app's seal_keys")
        if self._routed is None:
            self._routed = routed_path(self._path or "/")
        return keys.seal(event, args, self._routed)


def open_request(keys: SealKeys, sealed: Any, event: str, path: str) -> dict[str, Any]:
    """The sealed args of a request, or ``400 invalid_seal``."""
    if type(sealed) is not str:
        raise _invalid("missing sealed")
    try:
        args = keys.open(sealed, event, routed_path(path))
    except Unsealable as e:
        raise _invalid(str(e)) from None
    if args is None:
        raise _invalid("the seal doesn't match the event and path")
    return args


def _invalid(why: str) -> ViewdatError:
    return ViewdatError("invalid_seal", why, status=400)
