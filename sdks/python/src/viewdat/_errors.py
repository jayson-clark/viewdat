from __future__ import annotations

import json
import logging
import re
from collections.abc import Mapping, Sequence
from typing import Any, Protocol


class ViewdatError(Exception):
    """An error with a protocol error code, rendered as ``{"error": {"code", "message"}, "ops"?}``
    (http.md §6). Raise it from a handler, the ``auth`` hook, or a section to choose the status
    and recovery ops::

        raise ViewdatError("cart.not_found", status=404, ops=[refresh()])
    """

    code: str
    status: int
    message: str
    ops: list[dict[str, Any]] | None
    headers: dict[str, str] | None

    def __init__(
        self,
        code: str,
        message: str | None = None,
        *,
        status: int = 500,
        ops: Sequence[Any] | None = None,
        headers: Mapping[str, str] | None = None,
    ) -> None:
        self.code = code
        self.status = status
        self.message = message if message is not None else code
        self.ops = list(ops) if ops else None
        self.headers = dict(headers) if headers else None
        super().__init__(self.message)

    def __repr__(self) -> str:
        return f"ViewdatError({self.code!r}, {self.message!r}, status={self.status})"


class PlatformError(ViewdatError):
    """An error a platform answered an event with (sections §8.3): its code and message are
    quoted in the log."""


def cut(s: str, most: int) -> str:
    """``s``, cut off after ``most`` characters."""
    return s if len(s) <= most else f"{s[:most]}…"


#: Line breaks and control characters JSON leaves as they are, and halves of characters.
_CONTROL = re.compile("[\x7f-\x9f\u2028\u2029\ud800-\udfff]")


def quoted(s: str) -> str:
    """A string from a client in a log line: quoted, on one line, and cut, so it can't pass for
    another entry or fill the log."""
    text = json.dumps(cut(s, 200), ensure_ascii=False)
    return _CONTROL.sub(lambda m: f"\\u{ord(m.group()):04x}", text)


class Logger(Protocol):
    """What the SDK logs to. A stdlib ``logging.Logger`` satisfies it."""

    def info(self, msg: str, /) -> Any:
        """Logs an informational message, such as the mode at startup."""
        ...

    def warning(self, msg: str, /) -> Any:
        """Logs a problem the SDK recovered from, such as output removed for an older client."""
        ...

    def error(self, msg: str, /, *, exc_info: Any = ...) -> Any:
        """Logs a failure, with the exception when there is one."""
        ...


default_logger: Logger = logging.getLogger("viewdat")


class PrefixedLogger:
    """A logger that prefixes every line (the channel, seq, and variant of a channel render)."""

    __slots__ = ("_l", "_p")

    def __init__(self, logger: Logger, prefix: str) -> None:
        self._l = logger
        self._p = prefix

    def info(self, msg: str, /) -> Any:
        return self._l.info(f"{self._p}: {msg}")

    def warning(self, msg: str, /) -> Any:
        return self._l.warning(f"{self._p}: {msg}")

    def error(self, msg: str, /, *, exc_info: Any = None) -> Any:
        return self._l.error(f"{self._p}: {msg}", exc_info=exc_info)
