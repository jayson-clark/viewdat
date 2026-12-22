"""Forwarding a platform's channel batches to the hosts that show its views (sections §8.4)."""

from __future__ import annotations

from collections.abc import Callable, Sequence
from dataclasses import dataclass

from .signature import RemoteKey
from .transport import DEFAULT_TIMEOUT, Transport


@dataclass(frozen=True, slots=True)
class ForwardTarget:
    """Where a platform's channel batches go (``App(forward_publishes=[...])``, sections §8.4).

    ``url`` is the host's publish endpoint (``https://shop.example.com/ui/_viewdat/remote/acme/
    publish``); ``key`` is the key to sign with, which the host lists in the remote's
    ``publish_keys``. ``channels`` says which channels to forward: names, or prefixes ending in
    ``*`` (default: every channel). ``path(channel)`` is the platform path actions in a forwarded
    batch post to (default ``"/"``). ``timeout`` is the seconds a post may take (default 10).
    ``transport`` sends the request (default: the standard library's, see
    ``default_transport``)."""

    url: str
    key: RemoteKey | tuple[str, str]
    channels: Sequence[str] | None = None
    path: Callable[[str], str] | None = None
    timeout: float = DEFAULT_TIMEOUT
    transport: Transport | None = None

    def takes(self, channel: str) -> bool:
        """Whether this target takes ``channel``: listed by name, or by a prefix ending in
        ``*``."""
        if self.channels is None:
            return True
        return any(
            channel.startswith(p[:-1]) if p.endswith("*") else p == channel for p in self.channels
        )
