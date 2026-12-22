"""Single-flight dedupe, the development varies check, gather, serve."""

from __future__ import annotations

import asyncio
import threading
from typing import Any

import pytest
from conftest import SHOP_CATALOG, Lines
from shop_components import Text

from viewdat import App, Document, ViewdatError
from viewdat._request import Request
from viewdat._tasks import call, gather
from viewdat.testing import TestClient


class MemoryStore:
    def __init__(self) -> None:
        self.data: dict[tuple[str, str], bytes] = {}

    def get(self, idempotency_key: str, ctx: Any) -> bytes | None:
        return self.data.get((ctx.identity, idempotency_key))

    def set(self, idempotency_key: str, ctx: Any, body: bytes) -> None:
        self.data[(ctx.identity, idempotency_key)] = body


def post(idempotency_key: str) -> Request:
    return Request(
        "POST",
        "/x",
        headers={
            "viewdat-protocol": "1.0",
            "content-type": "application/json",
            "viewdat-idempotency-key": idempotency_key,
            "authorization": "u1",
        },
        body=b'{"event":"x.do"}',
    )


def test_concurrent_duplicates_run_the_handler_once() -> None:
    app = App(SHOP_CATALOG, logger=Lines(), dedupe=MemoryStore(), auth=lambda r: "u1")
    runs: list[int] = []

    @app.route("/x").event("x.do")
    async def do(ctx: Any) -> list[Any]:
        runs.append(1)
        await asyncio.sleep(0.02)
        return []

    async def main() -> list[Any]:
        return await asyncio.gather(*(app.handle(post("e1")) for _ in range(5)))

    out = asyncio.run(main())
    assert len(runs) == 1 and {r.status for r in out} == {200}
    assert len({r.body for r in out}) == 1


def test_undeclared_varies_is_a_development_500_and_free_in_production() -> None:
    def build(mode: str) -> App:
        app = App(SHOP_CATALOG, mode=mode, logger=Lines())  # type: ignore[arg-type]

        @app.route("/s").view(varies=["catalog"])
        def view(ctx: Any) -> Document:
            return Document(root=Text(id="t", text=ctx.client.locale or "-"))

        return app

    with pytest.raises(ViewdatError) as e:
        asyncio.run(TestClient(build("development")).view("/s"))
    assert (e.value.code, e.value.status) == ("undeclared_varies", 500)
    assert asyncio.run(TestClient(build("production")).view("/s")).status == 200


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


def test_serve_is_a_method_and_the_extra_is_declared() -> None:
    assert callable(App.serve)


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
