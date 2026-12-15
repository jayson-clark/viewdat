"""Stream tier budgets from docs/guide/performance.md, through the ASGI adapter with an in-memory
server (sdks/typescript/bench/stream.budget.test.ts is the TypeScript counterpart):

- publish to delivery for 5,000 subscribers in one variant: p99 < 250 ms (scaled by machine
  speed, like test_budgets.py), exactly one render per publish;
- idle connection memory < 50 KB (traced Python allocations per connection, zlib state
  included, across 2,000 connections with two channels each that have received a batch);
- 10,000 connections in one process, all released on disconnect.

Set VIEWDAT_SKIP_BUDGETS=1 to skip them."""

from __future__ import annotations

import asyncio
import gc
import os
import time
import tracemalloc
from typing import Any

import pytest
from asgi_driver import Exchange, request
from conftest import SHOP_CATALOG, Lines
from shop_components import Text
from test_budgets import (
    REFERENCE_JSON_MS,
    ROOT,
    TIME_REGRESSION,
    median_ms,
    memory_limit,
)

from viewdat import App, StreamOptions, ops, section
from viewdat._app import dumps

# Results on the reference machine (M5 Pro, 2026-12-03): the regression baselines.
# Fan-out regressions are checked on p50: p99 is one slow round in 20, and CI runners' tails run 6-8x the
# reference machine's while the measured slowdown says 1.5-2x. p99 is held to the 250 ms target itself.
BASELINE_FAN_OUT_P50_MS = {False: 7.7, True: 9.1}
BASELINE_IDLE_BYTES = {False: 15.8 * 1024, True: 16.2 * 1024}

pytestmark = pytest.mark.skipif(
    bool(os.environ.get("VIEWDAT_SKIP_BUDGETS")), reason="VIEWDAT_SKIP_BUDGETS"
)


# Median ms of `_asyncio_work` on the machine the budgets were set on (Apple M-series, CPython 3.12).
REFERENCE_ASYNCIO_MS = 2.9


def _asyncio_work() -> None:
    async def one(out: list[dict[str, Any]], i: int) -> None:
        out.append({"i": i, "s": str(i)})

    async def main() -> None:
        out: list[dict[str, Any]] = []
        await asyncio.gather(*(one(out, i) for i in range(2000)))

    asyncio.run(main())


def slowdown() -> float:
    """How much slower this machine is than the reference, for the work fan-out does.

    Fan-out is pure-Python asyncio work, so a JSON-encoding baseline alone (mostly C) underestimates
    slow CI runners; take the larger of the JSON ratio and a pure-Python asyncio ratio.
    """
    json_ms = median_ms(lambda: dumps({"viewdat": "1.0", "path": "/cart", "root": ROOT}), 100)
    asyncio_ms = median_ms(_asyncio_work, 15)
    return max(1.0, json_ms / REFERENCE_JSON_MS, asyncio_ms / REFERENCE_ASYNCIO_MS)


def stream_app(ping_interval: float = 20.0) -> App:
    app = App(
        SHOP_CATALOG,
        mode="production",
        logger=Lines(),
        stream=StreamOptions(ping_interval=ping_interval),
        sync_handlers="inline",
    )
    app.channel("*")(lambda ctx: True)

    @app.section("orderStatus", varies=["locale", "timezone"])
    def order_status(ctx: Any, params: dict) -> Any:
        return Text(text=f"{ctx.client.locale}: {params['status']} #{params['n']}")

    return app


async def connect(asgi: Any, channels: str, gzip: bool) -> Exchange:
    headers = {"Accept": "text/event-stream", "Viewdat-Locale": "en", "Viewdat-Timezone": "UTC"}
    if gzip:
        headers["Accept-Encoding"] = "gzip"
    return await request(
        asgi, "GET", "/_viewdat/stream", query=f"channels={channels}", headers=headers
    )


@pytest.mark.parametrize("gzip", [False, True], ids=["uncompressed", "gzip"])
def test_publish_to_5000_subscribers_in_one_variant(
    gzip: bool, capsys: pytest.CaptureFixture[str]
) -> None:
    async def main() -> tuple[float, float, float, Any]:
        app = stream_app()
        asgi = app.asgi()
        n = 5000
        conns = [await connect(asgi, "order%2F881", gzip) for _ in range(n)]
        await asyncio.sleep(0.05)  # hello and baseline
        base = [len(c.times) for c in conns]
        rounds = 20
        latencies: list[float] = []
        for r in range(rounds):
            t0 = time.perf_counter()
            # A section reference rendered for the one variant: 1 render, 5,000 writes of the
            # same bytes.
            await app.publish(
                "order/881",
                [ops.replace(section("orderStatus", {"status": "shipped", "n": r}, id="status"))],
            )
            while any(len(c.times) - b <= r for c, b in zip(conns, base, strict=True)):
                await asyncio.sleep(0.001)
            latencies.extend((c.times[b + r] - t0) * 1000 for c, b in zip(conns, base, strict=True))
        latencies.sort()
        m = app.stream_metrics()
        assert (
            m.renders_per_publish.count,
            m.renders_per_publish.sum,
            m.renders_per_publish.max,
        ) == (
            rounds,
            rounds,
            1,
        )
        for c in conns:
            c.disconnect()
        await asyncio.gather(*(c.done() for c in conns))
        assert app.stream_metrics().connections == 0

        def p(q: float) -> float:
            return latencies[min(len(latencies) - 1, int(len(latencies) * q))]

        return p(0.5), p(0.99), p(1.0), m

    # The best of up to 3 attempts, each scaled by the slowdown measured just before it: a
    # transient load spike (parallel test runs) shouldn't fail an otherwise healthy build.
    best: tuple[float, float, float] | None = None
    factor, budget_ms, p50_limit = 1.0, 250.0, 0.0
    for _ in range(3):
        factor = slowdown()
        budget_ms = 250 * factor
        p50_limit = TIME_REGRESSION * BASELINE_FAN_OUT_P50_MS[gzip] * factor
        # Freeze what the test session already allocated: a full collection during fan-out would otherwise walk
        # every earlier test's objects (~300 ms on CI runners), which a server process doesn't carry. The SDK's
        # own garbage is still collected, and still counts.
        gc.collect()
        gc.freeze()
        try:
            p50, p99, mx, _ = asyncio.run(main())
        finally:
            gc.unfreeze()
        if best is None or p99 < best[1]:
            best = (p50, p99, mx)
        if p99 < budget_ms and p50 < p50_limit:
            break
    assert best is not None
    p50, p99, mx = best
    with capsys.disabled():
        print(
            f"\npublish -> delivery, 5,000 subscribers in one variant "
            f"({'gzip' if gzip else 'uncompressed'}): p50 {p50:.1f} ms, p99 {p99:.1f} ms, "
            f"max {mx:.1f} ms (budgets: p99 {budget_ms:.0f} ms, p50 {p50_limit:.1f} ms, at "
            f"{factor:.2f}x machine slowdown)"
        )
    assert p99 < budget_ms
    assert p50 < p50_limit


@pytest.mark.parametrize("gzip", [False, True], ids=["uncompressed", "gzip"])
def test_idle_connection_memory_under_50kb(gzip: bool, capsys: pytest.CaptureFixture[str]) -> None:
    async def main() -> tuple[float, int]:
        app = stream_app(ping_interval=0.04)
        asgi = app.asgi()
        n = 2000
        # Warm up one connection (lazy imports, caches) before measuring.
        warm = await connect(asgi, "warm", gzip)
        await asyncio.sleep(0.01)
        gc.collect()
        tracemalloc.start()
        before = tracemalloc.get_traced_memory()[0]
        conns = [await connect(asgi, f"order%2F{i},shop%2Fprices", gzip) for i in range(n)]
        # Some traffic, then idle long enough for the ping cycle to forget compression history.
        await app.publish("shop/prices", [ops.update("price", props={"cents": 1999})])
        async with asyncio.timeout(10):  # until the ping cycle has forgotten every history
            while app.stream_metrics().histories:
                await asyncio.sleep(0.01)
        await asyncio.sleep(0.05)  # and the pings are written
        for c in conns:
            # The test driver keeps every chunk; a server's socket doesn't.
            c.chunks.clear()
            c.times.clear()
        gc.collect()
        after = tracemalloc.get_traced_memory()[0]
        tracemalloc.stop()
        m = app.stream_metrics()
        assert m.connections == n + 1
        histories = m.histories
        for c in [warm, *conns]:
            c.disconnect()
        await asyncio.gather(*(c.done() for c in [warm, *conns]))
        return (after - before) / n, histories

    per_conn, histories = asyncio.run(main())
    with capsys.disabled():
        print(
            f"\nidle {'gzip' if gzip else 'uncompressed'} connection: {per_conn / 1024:.1f} KB "
            f"traced (SDK + ASGI driver task; {histories} histories held)"
        )
    assert histories == 0
    assert per_conn < memory_limit(50 * 1024, BASELINE_IDLE_BYTES[gzip])


def test_10000_connections_in_one_process() -> None:
    async def main() -> None:
        app = stream_app()
        asgi = app.asgi()
        n = 10_000
        conns = [await connect(asgi, f"user%2F{i}", False) for i in range(n)]
        await asyncio.sleep(0.05)
        m = app.stream_metrics()
        assert (m.connections, m.channels) == (n, n)
        for c in conns:
            c.disconnect()
        await asyncio.gather(*(c.done() for c in conns))
        m = app.stream_metrics()
        assert (m.connections, m.channels) == (0, 0)

    asyncio.run(main())
