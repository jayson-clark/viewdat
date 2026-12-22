"""HTTP helpers: percent-decoding, ETags (http.md §3.1), caching headers (§7), and compression
(§8)."""

from __future__ import annotations

import asyncio
import base64
import gzip
import re
import zlib
from collections.abc import Sequence
from typing import Any, Literal
from urllib.parse import unquote_to_bytes

import pydantic
from xxhash import xxh3_128_digest

from . import _json
from ._types import DIMENSIONS, Dimension

CONTENT_TYPE = "application/vnd.viewdat+json"
#: The media type of progressive documents (streaming §1).
NDJSON_CONTENT_TYPE = "application/vnd.viewdat+ndjson"
#: Responses larger than this are compressed.
COMPRESS_THRESHOLD = 1024
#: Bodies larger than this are compressed in a worker thread, not on the event loop.
OFFLOAD_BYTES = 32 * 1024
#: Below this many bytes, gzip is preferred over brotli: on small bodies it costs less CPU for
#: about the same size. From here up, brotli is preferred.
BROTLI_MIN_BYTES = 4096
#: Brotli quality for dynamic responses: the library default, 11, is far too slow, and on view
#: bodies 3 is a quarter cheaper than 4 for 0 to 3% more bytes.
BROTLI_QUALITY = 3

try:  # optional: the viewdat[brotli] extra
    import brotli as _brotli  # type: ignore[import-not-found,unused-ignore]
except ImportError:  # pragma: no cover - depends on the environment
    _brotli = None

HAS_BROTLI = _brotli is not None


def _json_default(v: Any) -> Any:
    if isinstance(v, pydantic.BaseModel):
        return v.model_dump(mode="json")
    if isinstance(v, (set, frozenset)):
        return list(v)
    raise TypeError(f"{type(v).__name__} is not JSON serializable")


def dumps(value: Any) -> bytes:
    """JSON bytes as sent on the wire (pydantic models and sets are converted)."""
    return _json.dumps(value, default=_json_default)


_BAD_ESCAPE = re.compile(r"%(?![0-9A-Fa-f]{2})")


def decode_component(s: str) -> str:
    """Strict percent-decoding, like JavaScript's ``decodeURIComponent``: ``+`` stays a plus
    sign, and malformed escapes or invalid UTF-8 raise ``ValueError``."""
    if "%" not in s:
        return s
    if _BAD_ESCAPE.search(s):
        raise ValueError(f"malformed percent-encoding: {s!r}")
    return unquote_to_bytes(s).decode("utf-8")


def etag_of(data: bytes | str) -> str:
    """A strong ETag from a 128-bit hash of ``data`` (XXH3-128: ETags are opaque and need no
    cryptographic strength, and it is much faster than SHA-1)."""
    if isinstance(data, str):
        data = data.encode()
    digest = base64.urlsafe_b64encode(xxh3_128_digest(data)).rstrip(b"=")
    return f'"{digest.decode()}"'


def matches_etag(if_none_match: str | None, etag: str) -> bool:
    """Whether an ``If-None-Match`` header matches ``etag`` (weak comparison, as RFC 9110
    requires for If-None-Match)."""
    if not if_none_match:
        return False
    bare = etag.removeprefix("W/")
    for raw in if_none_match.split(","):
        t = raw.strip()
        if t == "*" or t.removeprefix("W/") == bare:
            return True
    return False


_VARY_HEADER = {
    "locale": "Viewdat-Locale",
    "timezone": "Viewdat-Timezone",
    "platform": "Viewdat-Platform",
    "catalog": "Viewdat-Catalog",
}


def cache_headers(varies: Sequence[Dimension] | None, cache: str | None) -> tuple[str, str]:
    """``(Vary, Cache-Control)`` for a view. No ``varies`` means it varies on everything,
    including the user."""
    v = DIMENSIONS if varies is None else varies
    vary = ["Accept", "Viewdat-Protocol", "Accept-Encoding"]
    for k in v:
        if k != "user":
            vary.append(_VARY_HEADER[k])
    personal = "user" in v
    if not cache:
        cc = "private, no-cache" if personal else "no-cache"
    elif personal:
        # Personalized output is never shared-cacheable, whatever the view asked for.
        rest = [
            d.strip()
            for d in cache.split(",")
            if d.strip()
            and d.strip().lower() not in ("public", "private")
            and not d.strip().lower().startswith("s-maxage=")
        ]
        cc = ", ".join(["private", *rest])
    else:
        cc = cache
    return ", ".join(vary), cc


def _qvalues(accept: str) -> dict[str, float]:
    """The names in an ``Accept`` or ``Accept-Encoding`` header with their q-values."""
    q: dict[str, float] = {}
    for part in accept.lower().split(","):
        name, *params = (x.strip() for x in part.split(";"))
        if not name:
            continue
        qv = 1.0
        for p in params:
            if p.startswith("q="):
                try:
                    qv = float(p[2:])
                except ValueError:
                    qv = 0.0
        q[name] = qv
    return q


def pick_encoding(
    accept_encoding: str | None, size: int | None = None
) -> Literal["br", "gzip"] | None:
    """``br`` or ``gzip`` from an Accept-Encoding header (honoring ``q=0``). For a body of
    ``size`` bytes under ``BROTLI_MIN_BYTES``, gzip is preferred when accepted; otherwise (or
    without ``size``) brotli is preferred when it's installed."""
    if not accept_encoding:
        return None
    q = _qvalues(accept_encoding)

    def ok(e: str) -> bool:
        return q.get(e, q.get("*", 0.0)) > 0

    if size is not None and size < BROTLI_MIN_BYTES and ok("gzip"):
        return "gzip"
    if HAS_BROTLI and ok("br"):
        return "br"
    return "gzip" if ok("gzip") else None


def compress(body: bytes, encoding: Literal["br", "gzip"]) -> bytes:
    """Brotli runs at quality 3 (``BROTLI_QUALITY``): dynamic responses can't afford the
    default (11), and 4 gets most of the ratio on repetitive JSON for ~25% less CPU than 5.
    Gzip runs at level 6."""
    if encoding == "br":
        assert _brotli is not None
        return _brotli.compress(body, quality=BROTLI_QUALITY)
    return gzip.compress(body, compresslevel=6, mtime=0)


async def compress_body(body: bytes, encoding: Literal["br", "gzip"]) -> bytes:
    """``compress``, off the event loop for large bodies (the codecs release the GIL)."""
    if len(body) < OFFLOAD_BYTES:
        return compress(body, encoding)
    return await asyncio.to_thread(compress, body, encoding)


def accepts_gzip(accept_encoding: str | None) -> bool:
    """Whether an Accept-Encoding header accepts gzip (q > 0)."""
    if not accept_encoding:
        return False
    q = _qvalues(accept_encoding)
    return q.get("gzip", q.get("x-gzip", q.get("*", 0.0))) > 0


def accepts_ndjson(accept: str | None) -> bool:
    """Whether an ``Accept`` header takes progressive documents (streaming §1.1)."""
    # Most don't name them at all.
    return bool(accept) and "ndjson" in accept and _qvalues(accept).get(NDJSON_CONTENT_TYPE, 0) > 0


class LineCompressor:
    """One compressor for a whole streamed body (NDJSON), flushed after every write so each
    piece decodes as soon as it arrives (streaming §1.1). Brotli runs at quality 3, gzip at
    level 6."""

    __slots__ = ("_z", "_br")

    def __init__(self, encoding: Literal["br", "gzip"]) -> None:
        if encoding == "br":
            assert _brotli is not None
            self._br = _brotli.Compressor(quality=BROTLI_QUALITY)
            self._z = None
        else:
            self._br = None
            self._z = zlib.compressobj(6, zlib.DEFLATED, 31)

    def write(self, data: bytes) -> bytes:
        if self._br is not None:
            return self._br.process(data) + self._br.flush()
        assert self._z is not None
        return self._z.compress(data) + self._z.flush(zlib.Z_SYNC_FLUSH)

    def end(self) -> bytes:
        if self._br is not None:
            return self._br.finish()
        assert self._z is not None
        return self._z.flush(zlib.Z_FINISH)
