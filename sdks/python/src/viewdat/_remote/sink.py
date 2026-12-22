"""What a request's remote sections add to its response (sections §8.1): state, channels, and
limits on its caching."""

from __future__ import annotations

import re
from collections.abc import Mapping
from dataclasses import dataclass, field
from typing import Any

from .._types import Dimension, Op
from .rewrite import Size, check_channels


@dataclass(slots=True)
class RemoteSink:
    """Collected on the request context while sections render; merged into the response once
    they have. Set only in apps with remotes."""

    #: State and channels not yet in the response: taken by ``with_sink_ops``/``with_sink``.
    state: dict[str, Any] = field(default_factory=dict)
    channels: dict[str, None] = field(default_factory=dict)  # a set, in order
    no_store: bool = False
    #: The smallest ``max-age`` of the platform answers; 0 for ``no-cache`` or none. ``None``
    #: until one was loaded.
    max_age: int | None = None
    varies: list[Dimension] = field(default_factory=list)
    #: What the platform answers loaded so far come to.
    size: Size = field(default_factory=Size)

    @property
    def used(self) -> bool:
        """Whether the sink holds anything for the response's caching."""
        return self.max_age is not None or self.no_store or bool(self.varies)

    @property
    def personal(self) -> bool:
        """Whether a platform answer was for one visitor only."""
        return self.no_store or "user" in self.varies

    def vary(self, d: Dimension) -> None:
        if d not in self.varies:
            self.varies.append(d)

    def add_document(self, doc: Mapping[str, Any], size: Size) -> None:
        """Adds the state and channels of a platform view (``Rewriter.document``). One that is
        too much for the page is refused, and takes no room of the page's other sections."""
        size = self.size + size
        channels = self.channels | dict.fromkeys(doc["channels"])
        size.check()
        check_channels(channels)
        self.size = size
        self.channels = channels
        for k, v in doc["state"].items():
            self.state.setdefault(k, v)

    def take(self) -> tuple[dict[str, Any], list[str]]:
        """Takes the state and channels the sink holds, so each goes into the response once."""
        taken = self.state, list(self.channels)
        self.state = {}
        self.channels = {}
        return taken


def with_sink_ops(ops: list[Op], sink: RemoteSink | None) -> list[Op]:
    """Appends what a sink holds to the ops of an event answer, published batch, or deferred
    part: its state, then its channels. ``ops`` itself is returned when there is nothing to
    add."""
    if sink is None or (not sink.state and not sink.channels):
        return ops
    state, channels = sink.take()
    out = list(ops)
    if state:
        out.append({"op": "setState", "values": state})
    for channel in channels:
        out.append({"op": "subscribe", "channel": channel})
    return out


def with_sink[D: Mapping[str, Any]](doc: D, sink: RemoteSink | None) -> D:
    """Merges a sink's state and channels into a document (the document's own keys win)."""
    if sink is None or (not sink.state and not sink.channels):
        return doc
    state, channels = sink.take()
    out = dict(doc)
    if state:
        out["state"] = {**state, **(doc.get("state") or {})}
    own = list(doc.get("channels") or ())
    added = [c for c in channels if c not in own]
    if added:
        out["channels"] = [*own, *added]
    return out  # type: ignore[return-value]


#: ``Vary`` headers of a platform answer, as the dimensions they vary on.
_HEADER_DIMENSION: dict[str, Dimension] = {
    "viewdat-locale": "locale",
    "viewdat-timezone": "timezone",
    "viewdat-platform": "platform",
    "viewdat-catalog": "catalog",
    "authorization": "user",
    "cookie": "user",
}
_MAX_AGE = re.compile(r"(?:^|,)\s*max-age=(\d+)")
_AGES = re.compile(r"\b(s-maxage|max-age)=(\d+)", re.I)


def note_caching(sink: RemoteSink, headers: Mapping[str, str], sent: Mapping[str, str]) -> None:
    """Folds a platform answer's caching into the sink: no more shareable than the answer to the
    headers ``sent``."""
    cc = (headers.get("cache-control") or "").lower()
    directives = [d.strip().partition("=")[0] for d in cc.split(",")]
    if "no-store" in directives:
        sink.no_store = True
    if "private" in directives:
        sink.vary("user")
    m = _MAX_AGE.search(cc)
    age = 0 if "no-cache" in directives or m is None else int(m.group(1))
    sink.max_age = age if sink.max_age is None else min(sink.max_age, age)
    # Every response of the host's varies on the protocol itself.
    custom = {k.lower() for k in sent} - {"viewdat-protocol", "accept"}
    for h in (headers.get("vary") or "").split(","):
        name = h.strip().lower()
        d = _HEADER_DIMENSION.get(name)
        if name == "*":
            sink.no_store = True  # nothing the host could name covers it
        elif d is None and name in custom:
            d = "user"
        if d is not None:
            sink.vary(d)


def merged_cache(cache: str | None, sink: RemoteSink) -> str | None:
    """The host's ``Cache-Control`` value after its remote sections (sections §8.1)."""
    if sink.no_store:
        return "no-store"
    # Without an answer (the visitor's app doesn't have the part), there is nothing to cap it by.
    if not cache or sink.max_age is None:
        return cache
    limit = sink.max_age
    if limit == 0:
        return None  # the platform's answer is revalidated every time: so is the host's
    return _AGES.sub(lambda m: f"{m.group(1)}={min(int(m.group(2)), limit)}", cache)
