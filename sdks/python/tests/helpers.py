"""Helpers several test modules share."""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any

from viewdat._encode import Encoder
from viewdat._types import as_source_document


def canonicalize(value: Any, as_: str = "Node") -> Any:
    """Canonical wire form of a source value, with no catalog checks: defaults and empties
    omitted (protocol §1). ``as_`` is ``"Node"``, ``"Document"``, ``"Op"``, ``"Batch"``, or
    ``"Action"``."""
    e = Encoder(mode="development")
    if as_ == "Document":
        return e.document(as_source_document(value))
    if as_ == "Op":
        out = e.ops([value])
        return out[0] if out else None
    if as_ == "Batch":
        return {"ops": e.ops(value["ops"] if isinstance(value, Mapping) else value)}
    if as_ == "Action":
        return e.action(value)
    return e.node(value)
