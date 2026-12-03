"""The CORS helper (http.md §9): exact origins, preflights answered before routing and
authentication, ``Vary: Origin`` on every response. Off unless ``App(cors=Cors(...))``."""

from __future__ import annotations

import re
from collections.abc import Sequence
from dataclasses import dataclass

# scheme://host[:port], lower-case, no path, query, or trailing slash.
_ORIGIN = re.compile(
    r"[a-z][a-z0-9+.-]*://(?:[a-z0-9._~-]+|\[[0-9a-f:.]+\])(?::([0-9]{1,5}))?",
)
_DEFAULT_PORTS = {"https": "443", "http": "80"}
_TOKEN = re.compile(r"[!#$%&'*+.^_`|~0-9A-Za-z-]+")

_ALLOW_HEADERS = (
    "Content-Type, Authorization, Viewdat-Protocol, Viewdat-Catalog, Viewdat-Platform, "
    "Viewdat-App-Version, Viewdat-Locale, Viewdat-Timezone, Viewdat-Idempotency-Key, "
    "If-None-Match, Last-Event-ID"
)
_EXPOSE_HEADERS = "ETag, Viewdat-Protocol, Retry-After"


@dataclass(slots=True, frozen=True)
class Cors:
    """CORS for the app (http.md §9). ``origins`` are exact origins as browsers send them
    (``https://app.example.com``, ``http://localhost:5173``): no ``*``, no ``null``, no path,
    no default port. ``headers`` are extra request headers your own clients send, appended to
    the fixed Viewdat list. ``credentials`` allows cookies. Invalid options raise
    ``ValueError``."""

    origins: Sequence[str]
    credentials: bool = False
    headers: Sequence[str] = ()

    def __post_init__(self) -> None:
        if isinstance(self.origins, str) or not self.origins:
            raise ValueError("Cors(origins=...) needs a non-empty list of origins")
        for o in self.origins:
            m = _ORIGIN.fullmatch(o) if isinstance(o, str) else None
            if m is None:
                raise ValueError(
                    f"Cors origin {o!r} must be an exact origin like https://app.example.com "
                    "(lower-case scheme://host[:port], no path, no wildcard)"
                )
            if m.group(1) is not None and m.group(1) == _DEFAULT_PORTS.get(o.partition(":")[0]):
                raise ValueError(
                    f"Cors origin {o!r} writes out its scheme's default port, which browsers "
                    "never send"
                )
        for h in self.headers:
            if not isinstance(h, str) or not _TOKEN.fullmatch(h):
                raise ValueError(f"Cors header {h!r} is not an HTTP header name")

    def _compile(self) -> _Rules:
        allow = ", ".join([_ALLOW_HEADERS, *self.headers])
        return _Rules(frozenset(self.origins), allow, self.credentials)


class _Rules:
    """A ``Cors`` ready to serve: the allowed set and the constant header values."""

    __slots__ = ("origins", "allow_headers", "credentials")

    def __init__(self, origins: frozenset[str], allow_headers: str, credentials: bool) -> None:
        self.origins = origins
        self.allow_headers = allow_headers
        self.credentials = credentials

    def preflight(self, origin: str) -> list[tuple[str, str]]:
        """The headers of the ``204`` answering a preflight from an allowed ``origin``."""
        h = [
            ("Access-Control-Allow-Origin", origin),
            ("Access-Control-Allow-Methods", "GET, HEAD, POST"),
            ("Access-Control-Allow-Headers", self.allow_headers),
            ("Access-Control-Max-Age", "600"),
            ("Vary", "Origin"),
        ]
        if self.credentials:
            h.append(("Access-Control-Allow-Credentials", "true"))
        return h

    def decorate(self, headers: list[tuple[str, str]], origin: str | None) -> None:
        """Adds ``Vary: Origin`` to a response's headers and, for an allowed ``origin``, the
        CORS headers."""
        for i, (k, v) in enumerate(headers):
            if k.lower() == "vary":
                if "origin" not in (p.strip().lower() for p in v.split(",")):
                    headers[i] = (k, f"{v}, Origin")
                break
        else:
            headers.append(("Vary", "Origin"))
        if origin is not None:
            headers.append(("Access-Control-Allow-Origin", origin))
            headers.append(("Access-Control-Expose-Headers", _EXPOSE_HEADERS))
            if self.credentials:
                headers.append(("Access-Control-Allow-Credentials", "true"))
