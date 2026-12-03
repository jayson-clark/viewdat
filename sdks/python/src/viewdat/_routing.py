"""Path patterns: ``/p/:slug`` or ``/p/{slug}``, matched against percent-encoded paths."""

from __future__ import annotations

import re
from dataclasses import dataclass
from urllib.parse import unquote, unquote_to_bytes

#: One path-parameter segment: ``:name`` or ``{name}``.
PARAM = re.compile(r"^(?::([A-Za-z_][A-Za-z0-9_]*)|\{([A-Za-z_][A-Za-z0-9_]*)\})$")
#: Escapes decoded before matching. ``%2F`` never separates segments, and ``%25`` is left for the
#: parameter decoding: each escape is decoded exactly once.
_ESCAPES = re.compile(r"(?:%(?!2[5Ff])[0-9A-Fa-f]{2})+")


@dataclass(slots=True)
class _Dynamic[T]:
    rank: tuple[int, ...]
    regex: re.Pattern[str]
    keys: tuple[str, ...]
    value: T


def _compile(pattern: str) -> tuple[re.Pattern[str], tuple[str, ...]]:
    keys: list[str] = []
    parts: list[str] = []
    for seg in pattern.split("/"):
        m = PARAM.match(seg)
        if m:
            keys.append(m.group(1) or m.group(2))
            parts.append("([^/]+)")
        else:
            parts.append(re.escape(seg))
    return re.compile("^" + "/".join(parts) + "/?\\Z"), tuple(keys)


def _shape(pattern: str) -> str:
    """A pattern with its parameter names erased: patterns of one shape match the same paths."""
    return "/".join(":" if PARAM.match(seg) else seg for seg in _key(pattern).split("/"))


def _rank(pattern: str) -> tuple[int, ...]:
    """Per segment, 0 for a literal and 1 for a parameter; sorting by it puts the most specific
    first."""
    return tuple(1 if PARAM.match(seg) else 0 for seg in _key(pattern).split("/"))


def _unescape(m: re.Match[str]) -> str:
    try:
        return unquote_to_bytes(m.group()).decode("utf-8")
    except UnicodeDecodeError:
        return m.group()


def _key(path: str) -> str:
    """A path without its trailing slash (the root stays ``/``)."""
    return path[:-1] if len(path) > 1 and path.endswith("/") else path


class Routes[T]:
    """Patterns mapped to values. A pattern without parameters is one dict lookup; the rest are
    regexes tried most-specific-first (segment by segment, a literal beats a parameter), after
    the static ones."""

    __slots__ = ("_static", "_dynamic", "_patterns")

    def __init__(self) -> None:
        self._static: dict[str, T] = {}
        self._dynamic: list[_Dynamic[T]] = []
        self._patterns: set[str] = set()

    def __contains__(self, pattern: str) -> bool:
        return _shape(pattern) in self._patterns

    def add(self, pattern: str, value: T) -> tuple[str, ...]:
        """Registers a pattern and returns its parameter names. A pattern may be added once."""
        if not pattern.startswith("/"):
            raise ValueError(f'route "{pattern}" must start with "/"')
        regex, keys = _compile(pattern)
        shape = _shape(pattern)
        if shape in self._patterns:
            raise ValueError(f'route "{pattern}" is registered twice')
        self._patterns.add(shape)
        if keys:
            self._dynamic.append(_Dynamic(_rank(pattern), regex, keys, value))
            self._dynamic.sort(key=lambda r: r.rank)  # stable; equal ranks can't both match
        else:
            self._static[_key(pattern)] = value
        return keys

    def match(self, path: str) -> tuple[T, dict[str, str]] | None:
        if "%" in path:
            # A pattern is written decoded (``/café``), and a request may spell it with escapes.
            path = _ESCAPES.sub(_unescape, path)
        hit = self._static.get(_key(path))
        if hit is not None:
            return hit, {}
        for r in self._dynamic:
            m = r.regex.match(path)
            if m:
                return r.value, {k: unquote(m.group(i + 1)) for i, k in enumerate(r.keys)}
        return None
