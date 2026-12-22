"""Viewdat server SDK for Python.

Build UI with generated component builders (``viewdat gen --lang python``) or ``node()``,
return documents from views and ops from events, and serve with ``app.serve()`` or mount
``app.asgi()``. Internals live in submodules; tests use ``viewdat.testing``.
"""

from importlib import metadata as _metadata

from . import ops
from ._actions import (
    action,
    apply,
    back,
    navigate,
    open_url,
    refresh,
    sequence,
    server,
    set_state,
    toggle_state,
)
from ._app import App, DedupeStore, Route
from ._client import ClientInfo
from ._cors import Cors
from ._diff import diff
from ._errors import Logger, ViewdatError
from ._nodes import defer, node, section
from ._request import Context, Request
from ._stream import StreamOptions
from ._types import (
    Action,
    Child,
    Document,
    EnvRef,
    LiteralValue,
    Node,
    Op,
    Ref,
    SectionRef,
    Source,
    StateRef,
)
from ._values import env, literal, state
from ._windowing import feed_window
from .channels import MemoryBackend

try:
    __version__: str = _metadata.version("viewdat")
except _metadata.PackageNotFoundError:  # pragma: no cover - running from a source tree
    __version__ = "0.0.0+unknown"

__all__ = [
    "Action",
    "App",
    "Child",
    "ClientInfo",
    "Context",
    "Cors",
    "DedupeStore",
    "Document",
    "EnvRef",
    "LiteralValue",
    "Logger",
    "MemoryBackend",
    "Node",
    "Op",
    "Ref",
    "ViewdatError",
    "Request",
    "Route",
    "SectionRef",
    "Source",
    "StateRef",
    "StreamOptions",
    "action",
    "apply",
    "back",
    "defer",
    "diff",
    "env",
    "feed_window",
    "literal",
    "navigate",
    "node",
    "open_url",
    "ops",
    "refresh",
    "section",
    "sequence",
    "server",
    "set_state",
    "state",
    "toggle_state",
]
