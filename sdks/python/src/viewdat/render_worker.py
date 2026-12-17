"""A client for a Viewdat render worker: HTML pages for a Python server.

The page markup comes from the app's React registry, so it is rendered by a small TypeScript
process the app owns (``viewdat render-worker init`` writes it). This module starts that process
and asks it for pages over stdin and stdout, one JSON line per request.
"""

from __future__ import annotations

import asyncio
import contextlib
import itertools
import json
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Any, Literal, Self

__all__ = ["RenderWorker", "RenderWorkerError", "RenderedPage"]

#: The longest answer line read (a rendered page): 64 MiB.
_LINE_LIMIT = 64 * 1024 * 1024


class RenderWorkerError(Exception):
    """The worker couldn't render a page: it answered with an error, or it exited."""


@dataclass(frozen=True, slots=True)
class RenderedPage:
    """A rendered page in parts, for the app's own HTML shell."""

    #: The view's markup, for the element the client hydrates (``<div id="root">``).
    body: str
    #: ``<title>`` and the head tags of ``meta.head``, for ``<head>``.
    head: str
    #: The document script, after ``body``: the client hydrates from it.
    script: str
    #: Whether the page needs the client at all (``needsClient``); when not, serve it without the
    #: client's script.
    live: bool = True


class RenderWorker:
    """Starts a render worker (for example ``RenderWorker(["node", "render-worker.js"])``) on the
    first render and keeps it running; one process serves concurrent renders. A worker that exits
    is started again by the next render. Close it with ``aclose()`` or ``async with``.
    """

    def __init__(
        self,
        command: Sequence[str],
        *,
        cwd: str | None = None,
        env: Mapping[str, str] | None = None,
    ) -> None:
        self._command = list(command)
        self._cwd = cwd
        self._env = dict(env) if env is not None else None
        self._proc: asyncio.subprocess.Process | None = None
        self._reader: asyncio.Task[None] | None = None
        self._pending: dict[int, asyncio.Future[dict[str, Any]]] = {}
        self._ids = itertools.count(1)
        self._lock = asyncio.Lock()

    async def __aenter__(self) -> Self:
        return self

    async def __aexit__(self, *_: object) -> None:
        await self.aclose()

    async def render(
        self,
        snapshot: Mapping[str, Any],
        *,
        initial_env: Mapping[str, Any] | None = None,
        as_: Literal["route", "region"] | None = None,
    ) -> RenderedPage:
        """Renders a snapshot of a view (protocol §10.1: ``path``, ``document``, and optionally
        ``etag`` and the ``theme`` the document names). ``initial_env`` is what ``$env`` reads until
        the page hydrates; ``as_`` is ``"route"`` (default) or ``"region"``."""
        proc = await self._start()
        assert proc.stdin is not None
        request_id = next(self._ids)
        request: dict[str, Any] = {"id": request_id, "snapshot": snapshot}
        if initial_env is not None:
            request["initialEnv"] = initial_env
        if as_ is not None:
            request["as"] = as_
        future: asyncio.Future[dict[str, Any]] = asyncio.get_running_loop().create_future()
        self._pending[request_id] = future
        try:
            proc.stdin.write(json.dumps(request, separators=(",", ":")).encode() + b"\n")
            await proc.stdin.drain()
            answer = await future
        finally:
            self._pending.pop(request_id, None)
        if "error" in answer:
            raise RenderWorkerError(str(answer["error"].get("message", "render failed")))
        return RenderedPage(
            answer["body"], answer["head"], answer["script"], answer.get("live", True)
        )

    async def aclose(self) -> None:
        """Stops the worker: closes its stdin and waits for it to exit."""
        proc, self._proc = self._proc, None
        if proc is None:
            return
        if proc.stdin is not None:
            proc.stdin.close()
        try:
            await asyncio.wait_for(proc.wait(), 5)
        except TimeoutError:
            proc.kill()
            await proc.wait()
        if self._reader is not None:
            await self._reader

    async def _start(self) -> asyncio.subprocess.Process:
        async with self._lock:
            if self._proc is not None and self._proc.returncode is None:
                return self._proc
            self._proc = await asyncio.create_subprocess_exec(
                *self._command,
                stdin=asyncio.subprocess.PIPE,
                stdout=asyncio.subprocess.PIPE,
                cwd=self._cwd,
                env=self._env,
                limit=_LINE_LIMIT,
            )
            self._reader = asyncio.create_task(self._read(self._proc))
            return self._proc

    async def _read(self, proc: asyncio.subprocess.Process) -> None:
        assert proc.stdout is not None
        while line := await proc.stdout.readline():
            with contextlib.suppress(ValueError):
                answer = json.loads(line)
                future = self._pending.get(answer.get("id"))
                if future is not None and not future.done():
                    future.set_result(answer)
        code = await proc.wait()
        for future in self._pending.values():
            if not future.done():
                future.set_exception(RenderWorkerError(f"the render worker exited ({code})"))
