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
    """Starts render workers (for example ``RenderWorker(["node", "render-worker.js"])``) on the
    first render and keeps them running. Each process serves concurrent renders; ``processes``
    starts more of them, for servers whose page rendering is CPU-bound, and each render goes to the
    one with the fewest renders in flight. A render that takes longer than ``timeout`` seconds fails
    and stops its process (a stuck render blocks every render on it, which fail too); a process that
    exits is started again by the next render. Close the worker with ``aclose()`` or ``async with``.
    """

    def __init__(
        self,
        command: Sequence[str],
        *,
        cwd: str | None = None,
        env: Mapping[str, str] | None = None,
        processes: int = 1,
        timeout: float | None = 10,
    ) -> None:
        if processes < 1:
            raise ValueError("processes must be at least 1")
        options = (list(command), cwd, dict(env) if env is not None else None)
        self._processes = [_Process(*options) for _ in range(processes)]
        self._timeout = timeout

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
        request: dict[str, Any] = {"snapshot": snapshot}
        if initial_env is not None:
            request["initialEnv"] = initial_env
        if as_ is not None:
            request["as"] = as_
        process = min(self._processes, key=lambda p: p.load)
        answer = await process.ask(request, self._timeout)
        if "error" in answer:
            raise RenderWorkerError(str(answer["error"].get("message", "render failed")))
        return RenderedPage(
            answer["body"], answer["head"], answer["script"], answer.get("live", True)
        )

    async def aclose(self) -> None:
        """Stops the workers: closes their stdin and waits for them to exit."""
        await asyncio.gather(*(p.aclose() for p in self._processes))


class _Process:
    """One worker process, started on its first request and again after it exits."""

    def __init__(self, command: list[str], cwd: str | None, env: dict[str, str] | None) -> None:
        self._command = command
        self._cwd = cwd
        self._env = env
        self._proc: asyncio.subprocess.Process | None = None
        self._reader: asyncio.Task[None] | None = None
        self.pending: dict[int, asyncio.Future[dict[str, Any]]] = {}
        self._starting = 0
        self._ids = itertools.count(1)
        self._lock = asyncio.Lock()

    async def ask(self, request: dict[str, Any], timeout: float | None) -> dict[str, Any]:
        request_id = next(self._ids)
        future: asyncio.Future[dict[str, Any]] = asyncio.get_running_loop().create_future()
        self._starting += 1
        try:
            proc = await self._start()
        finally:
            self._starting -= 1
        # Each process has its own table, so one that dies fails only its own renders.
        pending = self.pending
        pending[request_id] = future
        try:
            assert proc.stdin is not None
            line = json.dumps({"id": request_id, **request}, separators=(",", ":")).encode()
            try:
                # The write counts too: a process that is stuck doesn't read it either.
                async with asyncio.timeout(timeout):
                    proc.stdin.write(line + b"\n")
                    await proc.stdin.drain()
                    return await future
            except (BrokenPipeError, ConnectionResetError) as e:
                # The process exited: the next render starts another.
                self._stop(proc)
                raise RenderWorkerError(f"write failed: {e}") from e
            except TimeoutError:
                # A render that doesn't finish holds the process's only thread: stop it, and let the
                # next render start another.
                self._stop(proc)
                raise RenderWorkerError(f"the render took longer than {timeout:g} s") from None
        finally:
            pending.pop(request_id, None)

    def _stop(self, proc: asyncio.subprocess.Process) -> None:
        """Kills ``proc``; the next render starts another."""
        if self._proc is proc:
            self._proc = None
        if proc.returncode is None:
            proc.kill()

    async def aclose(self) -> None:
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
            self.pending = {}
            self._reader = asyncio.create_task(self._read(self._proc, self.pending))
            return self._proc

    @property
    def load(self) -> int:
        """Renders in flight or waiting for the process to start."""
        return len(self.pending) + self._starting

    async def _read(
        self, proc: asyncio.subprocess.Process, pending: dict[int, asyncio.Future[dict[str, Any]]]
    ) -> None:
        assert proc.stdout is not None
        why = "the render worker exited"
        broken = True
        try:
            while line := await proc.stdout.readline():
                with contextlib.suppress(ValueError):  # a line that isn't JSON
                    answer = json.loads(line)
                    rid = answer.get("id") if isinstance(answer, dict) else None
                    future = pending.get(rid) if isinstance(rid, int) else None
                    if future is not None and not future.done():
                        future.set_result(answer)
            broken = False
        except ValueError:
            why = f"the render worker sent a line longer than {_LINE_LIMIT} bytes"
        except Exception as e:  # noqa: BLE001 - the renders waiting on it fail instead
            why = f"reading from the render worker failed: {e}"
        finally:
            if broken:
                # Nothing reads this process's answers any more: stop it (the next render starts
                # another), and fail what waits on it.
                self._stop(proc)
            code = await proc.wait()
            for future in pending.values():
                if not future.done():
                    future.set_exception(RenderWorkerError(f"{why} ({code})"))
