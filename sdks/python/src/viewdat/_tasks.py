"""Concurrency helpers."""

from __future__ import annotations

import asyncio
import contextvars
from collections.abc import Awaitable, Callable, Coroutine
from concurrent.futures import ThreadPoolExecutor
from typing import Any

#: For the app's sync functions only. In asyncio's default pool, slow ones would hold up the
#: threads that async views and the SDK's own compression use.
_HANDLERS = ThreadPoolExecutor(max_workers=40, thread_name_prefix="viewdat")


async def gather[T](*coros: Coroutine[Any, Any, T]) -> list[T]:
    """Runs coroutines concurrently and returns their results in order. The first failure
    cancels the siblings that are still running and is raised as itself (not wrapped in an
    exception group): ``asyncio.gather`` would leave them running."""
    if len(coros) == 1:
        return [await coros[0]]
    try:
        async with asyncio.TaskGroup() as tg:
            tasks = [tg.create_task(c) for c in coros]
    except BaseExceptionGroup as eg:
        raise eg.exceptions[0] from None
    return [t.result() for t in tasks]


def in_thread[T](fn: Callable[..., T], *args: Any) -> Awaitable[T]:
    """Runs a sync function of the app in a worker thread, with the caller's context variables."""
    ctx = contextvars.copy_context()
    return asyncio.get_running_loop().run_in_executor(_HANDLERS, lambda: ctx.run(fn, *args))
