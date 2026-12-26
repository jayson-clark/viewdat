"""Concurrency helpers."""

from __future__ import annotations

import asyncio
import contextvars
import inspect
from collections.abc import Awaitable, Callable, Coroutine
from concurrent.futures import ThreadPoolExecutor
from typing import Any

#: For the app's sync functions only. In asyncio's default pool, slow ones would hold up the
#: threads that async views and the SDK's own compression use.
HANDLERS = ThreadPoolExecutor(max_workers=40, thread_name_prefix="viewdat")
#: For the sync sections of published batches: one publish can want a render per subscriber, which
#: requests (``auth``, views, events) mustn't queue behind.
RENDERS = ThreadPoolExecutor(max_workers=40, thread_name_prefix="viewdat-render")


class TookTooLong(Exception):
    """A function of the app was still running at the end of its ``timeout`` (``call``)."""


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


def task_in[T](coro: Coroutine[Any, Any, T], context: contextvars.Context) -> asyncio.Task[T]:
    """A task in a copy of ``context``, not in the caller's: work that several requests share, or
    that is for another request than the running one, mustn't see the caller's context variables
    (a user, a tenant, a database session). A copy, since two tasks can't be in one context."""
    return asyncio.get_running_loop().create_task(coro, context=context.copy())


def in_thread[T](
    fn: Callable[..., T], *args: Any, pool: ThreadPoolExecutor = HANDLERS
) -> Awaitable[T]:
    """Runs a sync function of the app in a worker thread, with the caller's context variables."""
    ctx = contextvars.copy_context()
    return asyncio.get_running_loop().run_in_executor(pool, lambda: ctx.run(fn, *args))


def is_async(fn: Any) -> bool:
    """Whether ``fn`` is an async function, or an object whose ``__call__`` is one."""
    return inspect.iscoroutinefunction(fn) or inspect.iscoroutinefunction(
        type(fn).__call__ if callable(fn) else None
    )


async def maybe(v: Any) -> Any:
    """``v``, awaited if it is awaitable."""
    return await v if inspect.isawaitable(v) else v


async def call(
    fn: Callable[..., Any],
    *args: Any,
    thread: bool,
    pool: ThreadPoolExecutor = HANDLERS,
    timeout: float | None = None,
) -> Any:
    """The result of a function of the app, sync or async, called in a worker thread (of
    ``pool``) if ``thread``, else on the event loop. ``TookTooLong`` after ``timeout`` seconds,
    counted from when the function starts, not while it waits for a thread. A sync function can't
    be stopped: past its timeout it keeps its thread until it returns."""
    if timeout is None:
        return await maybe(await in_thread(fn, *args, pool=pool) if thread else fn(*args))
    loop = asyncio.get_running_loop()
    limit = asyncio.timeout(None if thread else timeout)
    waiting = True

    def started() -> None:
        if waiting:
            limit.reschedule(loop.time() + timeout)

    def run() -> Any:
        loop.call_soon_threadsafe(started)
        return fn(*args)

    try:
        async with limit:
            return await maybe(await in_thread(run, pool=pool) if thread else fn(*args))
    except TimeoutError:
        if limit.expired():
            raise TookTooLong(f"took longer than {timeout:g} s") from None
        raise
    finally:
        waiting = False
