"""Path patterns: ``/p/:slug`` or ``/p/{slug}``, and a last rest segment ``/docs/:path*``, matched
against percent-encoded paths."""

from __future__ import annotations

import re
from dataclasses import dataclass
from urllib.parse import unquote, unquote_to_bytes

#: One path-parameter segment: ``:name`` or ``{name}``.
PARAM = re.compile(r"^(?::([A-Za-z_][A-Za-z0-9_]*)|\{([A-Za-z_][A-Za-z0-9_]*)\})$")
#: A rest segment: ``:name*``, the last segment of a pattern, matching zero or more segments.
REST = re.compile(r"^:([A-Za-z_][A-Za-z0-9_]*)\*$")
#: Escapes decoded before matching. ``%2F`` never separates segments, and ``%25`` is left for the
#: parameter decoding: each escape is decoded exactly once.
_ESCAPES = re.compile(r"(?:%(?!2[5Ff])[0-9A-Fa-f]{2})+")


@dataclass(slots=True)
class _Dynamic[T]:
    rank: tuple[int, ...]
    regex: re.Pattern[str]
    keys: tuple[str, ...]
    rest: bool
    value: T


def _compile(pattern: str) -> tuple[re.Pattern[str], tuple[str, ...], bool]:
    keys: list[str] = []
    src = ""
    segs = _key(pattern).split("/")
    for i, seg in enumerate(segs):
        rest = REST.match(seg)
        if rest:
            if i != len(segs) - 1:
                raise ValueError(f'route "{pattern}": a rest segment ({seg}) must be the last')
            keys.append(rest.group(1))
            # Zero or more segments: ``/docs/:path*`` matches ``/docs`` too. A present group holds
            # at least one character, so ``/docs//`` is an empty segment, not an empty rest.
            src += "(?:/(.+?))?"
            return re.compile("^" + src + "/?\\Z"), tuple(keys), True
        if i:
            src += "/"
        m = PARAM.match(seg)
        if m:
            keys.append(m.group(1) or m.group(2))
            src += "([^/]+)"
        else:
            src += re.escape(seg)
    return re.compile("^" + src + "/?\\Z"), tuple(keys), False


def path_keys(pattern: str) -> tuple[str, ...]:
    """The parameter names of a pattern."""
    return _compile(pattern)[1]


def _kind(seg: str) -> int:
    """0 for a literal segment, 1 for a parameter, 2 for a rest segment."""
    return 2 if REST.match(seg) else 1 if PARAM.match(seg) else 0


def _shape(pattern: str) -> str:
    """A pattern with its parameter names erased: patterns of one shape match the same paths."""
    return "/".join((seg, ":", ":*")[_kind(seg)] for seg in _key(pattern).split("/"))


def _rank(pattern: str) -> tuple[int, ...]:
    """Per segment, 0 for a literal, 1 for a parameter, 2 for a rest segment; sorting by it puts
    the most specific first."""
    return tuple(_kind(seg) for seg in _key(pattern).split("/"))


def _rest(raw: str | None) -> str | None:
    """A rest segment's value: each segment decoded once, joined with ``/``. None when a segment is
    empty or decodes to ``/``, so two paths never give one value."""
    if not raw:
        return ""
    segs = [unquote(s) for s in raw.split("/")]
    if any(s == "" or "/" in s for s in segs):
        return None
    return "/".join(segs)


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

    def add(self, pattern: str, value: T) -> None:
        """Registers a pattern. It may be added once."""
        if not pattern.startswith("/"):
            raise ValueError(f'route "{pattern}" must start with "/"')
        regex, keys, rest = _compile(pattern)
        shape = _shape(pattern)
        if shape in self._patterns:
            raise ValueError(f'route "{pattern}" is registered twice')
        self._patterns.add(shape)
        if keys:
            self._dynamic.append(_Dynamic(_rank(pattern), regex, keys, rest, value))
            self._dynamic.sort(key=lambda r: r.rank)  # stable; equal ranks can't both match
        else:
            self._static[_key(pattern)] = value

    def match(self, path: str) -> tuple[T, dict[str, str]] | None:
        if "%" in path:
            # A pattern is written decoded (``/café``), and a request may spell it with escapes.
            path = _ESCAPES.sub(_unescape, path)
        hit = self._static.get(_key(path))
        if hit is not None:
            return hit, {}
        for r in self._dynamic:
            m = r.regex.match(path)
            if not m:
                continue
            n = len(r.keys) - 1 if r.rest else len(r.keys)
            params = {r.keys[i]: unquote(m.group(i + 1) or "") for i in range(n)}
            if r.rest:
                value = _rest(m.group(len(r.keys)))
                if value is None:
                    continue
                params[r.keys[-1]] = value
            return r.value, params
        return None
