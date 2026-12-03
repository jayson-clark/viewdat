"""RFC 8785 JSON Canonicalization Scheme, for byte-exact comparisons in tests (conformance
``serialize`` fixtures). Not used on the wire: responses are encoded with orjson."""

from __future__ import annotations

import json
import math
from collections.abc import Mapping
from typing import Any


def _number(x: int | float) -> str:
    if isinstance(x, bool):
        return "true" if x else "false"
    if isinstance(x, int):
        if abs(x) < 10**21:
            return str(x)
        x = float(x)
    if not math.isfinite(x):
        raise ValueError(f"JCS: {x} is not valid JSON")
    if x == 0:
        return "0"
    # ECMAScript Number::toString on the shortest round-trip digits (repr gives the same digits).
    sign = "-" if x < 0 else ""
    r = repr(abs(x))
    mant, _, exp = r.partition("e")
    int_part, _, frac = mant.partition(".")
    all_digits = int_part + frac
    digits = all_digits.lstrip("0")
    # n: position of the decimal point relative to the start of `digits`.
    n = len(int_part) + (int(exp) if exp else 0) - (len(all_digits) - len(digits))
    digits = digits.rstrip("0") or "0"
    k = len(digits)
    if k <= n <= 21:
        s = digits + "0" * (n - k)
    elif 0 < n <= 21:
        s = digits[:n] + "." + digits[n:]
    elif -6 < n <= 0:
        s = "0." + "0" * (-n) + digits
    else:
        e = n - 1
        es = f"e{'+' if e >= 0 else '-'}{abs(e)}"
        s = digits + es if k == 1 else digits[0] + "." + digits[1:] + es
    return sign + s


def _utf16_key(s: str) -> bytes:
    return s.encode("utf-16-be", "surrogatepass")


def jcs(value: Any) -> str:
    """Canonical JSON text of ``value``: keys sorted by UTF-16 code units, ES number formatting,
    minimal string escaping, no whitespace."""
    if value is None:
        return "null"
    if value is True:
        return "true"
    if value is False:
        return "false"
    if isinstance(value, (int, float)):
        return _number(value)
    if isinstance(value, str):
        return json.dumps(value, ensure_ascii=False)
    if isinstance(value, Mapping):
        parts = []
        for k in sorted(value.keys(), key=_utf16_key):
            if not isinstance(k, str):
                raise TypeError(f"JCS: object keys must be strings, got {k!r}")
            parts.append(json.dumps(k, ensure_ascii=False) + ":" + jcs(value[k]))
        return "{" + ",".join(parts) + "}"
    if isinstance(value, (list, tuple)):
        return "[" + ",".join(jcs(v) for v in value) + "]"
    raise TypeError(f"JCS: {type(value).__name__} is not JSON")
