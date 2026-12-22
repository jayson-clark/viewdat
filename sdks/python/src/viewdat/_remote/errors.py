"""How a remote section's failures are answered."""

from __future__ import annotations

from .._errors import ViewdatError


def invalid(message: str) -> ViewdatError:
    return ViewdatError("invalid_request", message, status=400)


def failed(message: str) -> ViewdatError:
    return ViewdatError("remote_failed", message, status=502)
