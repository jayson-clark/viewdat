"""Forwarding a platform's channel batches to the hosts that show its views (sections §8.4)."""

from __future__ import annotations

import asyncio
import contextvars
from collections.abc import Callable, Coroutine, Sequence
from dataclasses import dataclass
from typing import Any

from .._errors import Logger, quoted
from .._http import dumps
from .._keys import check_key
from .._tasks import task_in
from .._types import Op
from .signature import RemoteKey, sign_batch
from .transport import DEFAULT_TIMEOUT, Transport, send_request, shared_transport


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

    def __post_init__(self) -> None:
        check_key("publish key", self.key)

    def takes(self, channel: str) -> bool:
        """Whether this target takes ``channel``: listed by name, or by a prefix ending in
        ``*``."""
        if self.channels is None:
            return True
        return any(
            channel.startswith(p[:-1]) if p.endswith("*") else p == channel for p in self.channels
        )


class Forwarder:
    """Posts published batches, signed, to an app's forward targets."""

    __slots__ = ("_targets", "_encode", "_logger", "_vars", "_last", "_posts")

    def __init__(
        self,
        targets: Sequence[ForwardTarget],
        encode: Callable[[Sequence[Any]], Coroutine[Any, Any, list[Op]]],
        logger: Logger,
        context: contextvars.Context,
    ) -> None:
        self._targets = tuple(targets)
        #: Expands and encodes a source batch for the hosts.
        self._encode = encode
        self._logger = logger
        #: The context variables posts are made with, which aren't the publisher's: a batch is
        #: rendered for the hosts as for no user.
        self._vars = context
        #: The last post to each host and channel, while it runs: the next one waits for it.
        self._last: dict[tuple[str, str], asyncio.Task[None]] = {}
        self._posts: set[asyncio.Task[None]] = set()

    def forward(self, channel: str, ops: Sequence[Any]) -> None:
        """Posts a batch, in the background, to each target that takes its channel, encoded once.
        A host gets a channel's batches one at a time, in the order they were published; the time
        a batch waits counts toward its timeout. The publish itself has already happened, so a
        failure (here or at a host) is logged."""
        targets = [t for t in self._targets if t.takes(channel)]
        if not targets:
            return
        encoded = task_in(self._encoded(channel, ops), self._vars)
        now = asyncio.get_running_loop().time()
        for t in targets:
            key = (t.url, channel)
            post = task_in(
                self._post(channel, encoded, t, now + t.timeout, self._last.get(key)), self._vars
            )
            self._last[key] = post
            self._posts.add(post)

            def done(post: asyncio.Task[None], key: tuple[str, str] = key) -> None:
                self._posts.discard(post)
                if self._last.get(key) is post:
                    del self._last[key]

            post.add_done_callback(done)

    async def finish(self, seconds: float) -> None:
        """Waits up to ``seconds`` for the posts still running, which end at their own deadlines,
        and drops the rest: the server is stopping."""
        loop = asyncio.get_running_loop()
        end = loop.time() + seconds
        while self._posts and (left := end - loop.time()) > 0:
            await asyncio.wait(self._posts, timeout=left)
        if late := list(self._posts):
            for post in late:
                post.cancel()
            await asyncio.wait(late)
            self._logger.error(
                f"shutting down: {len(late)} forwarded batches weren't delivered within "
                f"{seconds:g} s and were dropped"
            )

    async def _encoded(self, channel: str, ops: Sequence[Any]) -> list[Op] | None:
        try:
            return await self._encode(ops)
        except Exception as e:  # logged: publish() has already returned
            self._logger.error(f"forwarding a batch of {quoted(channel)} failed", exc_info=e)
            return None

    async def _post(
        self,
        channel: str,
        encoded: asyncio.Future[list[Op] | None],
        t: ForwardTarget,
        deadline: float,
        before: asyncio.Task[None] | None,
    ) -> None:
        """Posts an encoded batch to one host by ``deadline``, after the one ``before`` it."""
        try:
            if before is not None:
                await asyncio.wait((before,))
            ops = await asyncio.shield(encoded)
            if ops is None:
                return
            left = deadline - asyncio.get_running_loop().time()
            if left <= 0:
                raise TimeoutError("it waited too long behind the channel's earlier batches")
            path = t.path(channel) if t.path is not None else "/"
            body = dumps({"channel": channel, "ops": ops, "path": path})
            headers = {
                "Content-Type": "application/json",
                "Viewdat-Signature": sign_batch(body, t.key),
            }
            transport = t.transport or shared_transport(t.timeout)
            res = await send_request(transport, left, "POST", t.url, headers, body)
            if not 200 <= res.status < 300:
                self._logger.error(
                    f"forwarding a batch of {quoted(channel)} to {t.url}: {res.status}"
                )
        except Exception as e:  # one host failing doesn't fail the others
            self._logger.error(
                f"forwarding a batch of {quoted(channel)} to {t.url} failed", exc_info=e
            )
