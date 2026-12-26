"""Running the app's functions: sync ones in a thread or inline, and several at once."""

from __future__ import annotations

import asyncio
import threading
import time
from typing import Any

import pytest
from conftest import SHOP_CATALOG, Lines
from helpers import doc, req, run
from remote_host import SHOP_CATALOG as MALL_CATALOG
from shop_components import Text

from viewdat import App, Document, section
from viewdat._request import Response
from viewdat._tasks import call, gather
from viewdat.remote import RemoteResponse
from viewdat.testing import TestClient


def test_call_runs_a_function_sync_or_async_and_awaits_what_it_returns() -> None:
    main = threading.get_ident()

    def sync(x: int) -> tuple[int, bool]:
        return x, threading.get_ident() == main

    async def asynchronous(x: int) -> tuple[int, bool]:
        return sync(x)

    async def go() -> None:
        assert await call(sync, 1, thread=False) == (1, True)
        assert await call(sync, 1, thread=True) == (1, False)
        assert await call(asynchronous, 1, thread=False) == (1, True)
        # A sync function that returns a coroutine, such as a lambda around an async one.
        assert await call(lambda x: asynchronous(x), 1, thread=True) == (1, True)

    asyncio.run(go())


def test_gather_cancels_siblings_and_raises_the_first_error() -> None:
    cancelled: list[bool] = []

    async def slow() -> None:
        try:
            await asyncio.sleep(5)
        except asyncio.CancelledError:
            cancelled.append(True)
            raise

    async def boom() -> None:
        await asyncio.sleep(0)
        raise ValueError("x")

    with pytest.raises(ValueError, match="x"):
        asyncio.run(gather(slow(), boom()))
    assert cancelled == [True]


# ── Where an app runs its sync functions ────────────────────────────────────


def test_sync_handlers_option_is_validated() -> None:
    with pytest.raises(ValueError, match="sync_handlers"):
        App(SHOP_CATALOG, sync_handlers="process")  # type: ignore[arg-type]
    assert App(SHOP_CATALOG).sync_handlers == "thread"  # type: ignore[arg-type]


def where_app(mode: str) -> tuple[App, dict[str, Any]]:
    app = App(SHOP_CATALOG, mode="development", logger=Lines(), sync_handlers=mode)  # type: ignore[arg-type]
    main = threading.get_ident()
    seen: dict[str, Any] = {"main": main}

    def note(key: str) -> None:
        seen[key] = threading.get_ident()

    def view(ctx: Any) -> Document:
        note("view")
        return Document(root={"section": "s"})

    def version(ctx: Any) -> str:
        note("etag")
        return "v"

    app.route("/w").view(view, version=version)

    @app.route("/aw").view
    async def aw(ctx: Any) -> Document:
        note("async_view")
        return doc()

    @app.section("s")
    def s(ctx: Any) -> Any:
        note("section")
        return Text(text="s")

    @app.route("/w").event("w.do")
    def do(ctx: Any) -> list[Any]:
        note("event")
        return []

    return app, seen


def ask(app: App, path: str, event: str | None = None) -> Response:
    r = req("POST" if event else "GET", "/ui" + path, body={"event": event} if event else None)
    return asyncio.run(app.handle(r))


@pytest.mark.parametrize("mode", ["thread", "inline"])
def test_sync_functions_run_in_a_thread_or_inline(mode: str) -> None:
    app, seen = where_app(mode)
    app.base_path = "/ui"
    assert ask(app, "/w").status == 200
    assert ask(app, "/w", "w.do").status == 200
    assert ask(app, "/aw").status == 200
    on_loop = mode == "inline"
    for k in ("view", "etag", "section", "event"):
        assert (seen[k] == seen["main"]) is on_loop, k
    assert seen["async_view"] == seen["main"]


@pytest.mark.parametrize("mode", ["thread", "inline"])
def test_a_sync_section_may_return_a_coroutine(mode: str) -> None:
    app = App(SHOP_CATALOG, mode="development", logger=Lines(), sync_handlers=mode)  # type: ignore[arg-type]

    async def render(ctx: Any) -> Any:
        return Text(id="s", text="s")

    app.section("s")(lambda ctx: render(ctx))
    app.route("/").view(lambda ctx: Document(root=section("s")))
    assert asyncio.run(TestClient(app).view("/")).find("s") is not None


@pytest.mark.parametrize("mode", ["thread", "inline"])
def test_sync_auth_and_dedupe_run_in_a_thread(mode: str) -> None:
    seen: list[str] = []
    main_thread = threading.get_ident()

    def where() -> str:
        return "loop" if threading.get_ident() == main_thread else "thread"

    def auth(req: Any) -> str:
        seen.append(f"auth:{where()}")
        return "u1"

    class Store:
        def get(self, idempotency_key: str, ctx: Any) -> Any:
            seen.append(f"get:{where()}")
            return None

        def set(self, idempotency_key: str, ctx: Any, body: bytes) -> None:
            seen.append(f"set:{where()}")

    app = App(
        SHOP_CATALOG,
        mode="production",
        logger=Lines(),
        auth=auth,
        dedupe=Store(),
        sync_handlers=mode,  # type: ignore[arg-type]
    )

    async def go(ctx: Any) -> list[Any]:
        return []

    app.route("/").event("x.go")(go)
    post = req("POST", "/", {"viewdat-idempotency-key": "e1"}, {"event": "x.go"})
    assert run(app.handle(post)).status == 200
    want = "thread" if mode == "thread" else "loop"
    assert seen == [f"auth:{want}", f"get:{want}", f"set:{want}"]


@pytest.mark.parametrize("mode", ["thread", "inline"])
def test_a_remotes_sync_headers_run_in_a_thread(mode: str) -> None:
    main_thread = threading.get_ident()
    seen: list[bool] = []

    def headers(ctx: Any) -> dict[str, str]:
        seen.append(threading.get_ident() == main_thread)
        return {"Authorization": "t"}

    async def answer(*_: Any) -> RemoteResponse:
        return RemoteResponse(204)

    app = App(MALL_CATALOG, mode="production", logger=Lines(), sync_handlers=mode)  # type: ignore[arg-type]
    acme = app.remote(
        "acme", base_url="https://acme.test", part="acme-menu", headers=headers, transport=answer
    )

    @app.route("/").view
    async def view(ctx: Any) -> Any:
        return await acme.view(ctx, "/menu")

    assert run(app.handle(req("GET", "/", {"Viewdat-Catalog": "shop@5"}))).status == 204
    assert seen == [mode == "inline"]


def test_a_blocking_sync_handler_does_not_block_a_concurrent_request_in_thread_mode() -> None:
    app = App(SHOP_CATALOG, mode="development", logger=Lines(), sync_handlers="thread")  # type: ignore[arg-type]
    started = threading.Event()

    def slow(ctx: Any) -> Document:
        started.set()
        time.sleep(0.3)
        return doc()

    app.route("/slow").view(slow)
    app.route("/fast").view(lambda ctx: doc())

    async def go() -> tuple[float, float]:
        t0 = time.perf_counter()
        slow_task = asyncio.create_task(app.handle(req("GET", "/slow")))
        while not started.is_set():
            await asyncio.sleep(0.005)
            if slow_task.done():
                break
        f0 = time.perf_counter()
        fast = await app.handle(req("GET", "/fast"))
        assert fast.status == 200
        fast_s = time.perf_counter() - f0
        await slow_task
        return fast_s, time.perf_counter() - t0

    fast_s, _ = asyncio.run(go())
    assert fast_s < 0.15  # the 0.3 s sleep ran off the event loop


def test_slow_sync_handlers_leave_the_default_threads_free() -> None:
    release = threading.Event()
    app = App(SHOP_CATALOG, mode="production", logger=Lines())

    @app.route("/slow").view
    def slow(ctx: Any) -> Document:
        release.wait(10)
        return Document(Text(text="slow"))

    async def main() -> None:
        client = TestClient(app)
        views = [asyncio.ensure_future(client.view("/slow")) for _ in range(60)]
        try:
            await asyncio.sleep(0.1)
            async with asyncio.timeout(2):
                assert await asyncio.to_thread(lambda: "free") == "free"
        finally:
            release.set()
            await asyncio.gather(*views)

    run(main())
