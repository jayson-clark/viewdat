"""JSON on the wire, with the standard library's ``json``.

The SDK used orjson, which is faster, until December 2026, when unpatched memory-safety bugs in
it were published (PYSEC-2026-4403, -4404, -4405, -4406: a key hash collision in ``loads``,
buffer overflows in ``dumps``) with no fixed release. Request bodies and documents both carry
untrusted input, so the SDK moved to the standard library.

Switching back: once an orjson release fixes all four, these two functions can call orjson again
(``orjson.OPT_SORT_KEYS`` for ``sort_keys``), and ``orjson>=<that release>`` goes back in
pyproject.toml. The output is the same: the tests compare bytes. Nothing else in the SDK imports
a JSON library.
"""

from __future__ import annotations

import dataclasses
import datetime
import enum
import json
import re
import uuid
from collections.abc import Callable
from typing import Any

#: Raised by ``loads`` for anything that isn't a JSON text in UTF-8.
JSONDecodeError = json.JSONDecodeError


class JSONEncodeError(TypeError):
    """Raised by ``dumps`` for a value JSON can't carry (a lone surrogate in a string)."""


def _reject_constant(name: str) -> Any:
    raise ValueError(f"{name} is not JSON")


_decoder = json.JSONDecoder(parse_constant=_reject_constant)


#: An escape of half a surrogate pair (``\\ud83d``), or a bare one in a ``str``.
_SURROGATE = re.compile(r"\\u[dD][89a-fA-F]|[\ud800-\udfff]")


def loads(data: bytes | bytearray | memoryview | str) -> Any:
    """Parse a JSON text: UTF-8 only (no other encoding is sniffed), no ``NaN`` or ``Infinity``,
    and no lone surrogate (``"\\ud83d"``, a string cut inside an emoji), which ``dumps`` couldn't
    write again."""
    try:
        text = data if isinstance(data, str) else bytes(data).decode("utf-8")
        value = _decoder.decode(text)
        if _SURROGATE.search(text):
            json.dumps(value, ensure_ascii=False).encode("utf-8")
        return value
    except JSONDecodeError:
        raise
    # Bad UTF-8, NaN or Infinity, a lone surrogate, or nesting too deep for the parser.
    except (ValueError, RecursionError) as e:
        raise JSONDecodeError(str(e), "", 0) from None


def _base_default(v: Any) -> Any:
    # What orjson serialized natively, so values that went out before still do, the same way.
    if isinstance(v, enum.Enum):
        return v.value
    if isinstance(v, datetime.datetime | datetime.date | datetime.time):
        return v.isoformat()
    if isinstance(v, uuid.UUID):
        return str(v)
    if dataclasses.is_dataclass(v) and not isinstance(v, type):
        return {f.name: getattr(v, f.name) for f in dataclasses.fields(v)}
    raise TypeError(f"{type(v).__name__} is not JSON serializable")


def _finite(v: Any) -> Any:
    """``v`` with NaN and the infinities as ``None``: orjson wrote them as ``null``."""
    if isinstance(v, float):
        return None if v != v or v in (float("inf"), float("-inf")) else v
    if isinstance(v, dict):
        return {k: _finite(x) for k, x in v.items()}
    if isinstance(v, list | tuple):
        return [_finite(x) for x in v]
    return v


def dumps(
    value: Any, *, default: Callable[[Any], Any] | None = None, sort_keys: bool = False
) -> bytes:
    """Compact JSON as UTF-8 bytes. ``default`` converts what JSON has no type for (tried before
    the built-in conversions of dates, enums, UUIDs, and dataclasses)."""

    def convert(v: Any) -> Any:
        if default is not None:
            try:
                return default(v)
            except TypeError:
                pass
        return _base_default(v)

    def encode(v: Any) -> str:
        return json.dumps(
            v,
            ensure_ascii=False,
            separators=(",", ":"),
            allow_nan=False,
            sort_keys=sort_keys,
            default=convert,
        )

    try:
        text = encode(value)
    except ValueError as e:
        if "Out of range float" not in str(e):
            raise JSONEncodeError(str(e)) from None
        # Rare: walk the value only when it holds a non-finite float (converted values included).
        text = encode(_finite(json.loads(json.dumps(value, default=convert))))
    try:
        return text.encode("utf-8")
    except UnicodeEncodeError as e:  # a lone surrogate
        raise JSONEncodeError(f"a string isn't valid Unicode: {e.reason}") from None
