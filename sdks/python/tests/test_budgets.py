"""Server SDK budgets from docs/guide/performance.md, measured as the median of many runs:
encode + version-check of a 2,000-node document < 5 ms (Python), per-event overhead < 0.25 ms.

Set VIEWDAT_SKIP_BUDGETS=1 to skip them on slow or noisy machines."""

from __future__ import annotations

import asyncio
import os
import statistics
import time
from collections.abc import Callable
from typing import Any

import pytest
from conftest import SHOP_CATALOG, Lines
from pydantic import BaseModel
from shop_components import Button, List, ListItem, Stack, Text

from viewdat import App, Request, ops, server, state
from viewdat._app import dumps
from viewdat._catalog import load_catalog
from viewdat._encode import Encoder

pytestmark = pytest.mark.skipif(
    bool(os.environ.get("VIEWDAT_SKIP_BUDGETS")), reason="VIEWDAT_SKIP_BUDGETS"
)

INFO = load_catalog(SHOP_CATALOG)


def big_document() -> dict[str, Any]:
    """2,000 nodes: a Stack holding a List of 666 rows, each a ListItem with a Text and a Button.
    (sdks/typescript/bench/fixtures.ts uses the same rows, but 499 of them plus a title: 1,500.)"""
    rows = [
        ListItem(
            id=f"row-{i}",
            title=f"Item {i}",
            subtitle=f"${i * 1.25:.2f}",
            children=[
                Text(
                    text=f"Description of item {i}",
                    variant="body",
                    tone="info" if i % 7 == 0 else "neutral",
                    lines=2,
                ),
                Button(
                    id=f"remove-{i}",
                    label="Remove",
                    busy=state(f"removing-{i}"),
                    on_press=server(
                        "cart.remove",
                        args={"sku": f"SKU-{i}"},
                        pending=f"removing-{i}",
                        concurrency="drop",
                        concurrency_key=f"remove-{i}",
                    ),
                ),
            ],
        )
        for i in range(666)
    ]
    return Stack(id="root", gap="md", children=[List(id="list", children=rows)])


def median_ms(fn: Callable[[], Any], runs: int) -> float:
    for _ in range(max(5, runs // 10)):
        fn()
    times = []
    for _ in range(runs):
        t = time.perf_counter()
        fn()
        times.append((time.perf_counter() - t) * 1000)
    return statistics.median(times)


def count(n: dict[str, Any]) -> int:
    return (
        1
        + sum(count(c) for c in n.get("children", ()))
        + sum(count(c) for lst in n.get("slots", {}).values() for c in lst)
    )


ROOT = big_document()

# The SDK's dumps (the standard library's json) of ROOT on the reference machine (Apple M-series), in ms:
# measured 2026-12-15, where orjson took 0.161 (the SDK used orjson until then; see viewdat/_json.py).
REFERENCE_JSON_MS = 0.78

# Each check has two limits: the published target (docs/guide/performance.md) and a regression
# limit, a multiple of the result recorded on the reference machine (M5 Pro, 2026-12-03). The
# tighter one applies. Timings get 3x (they vary up to ~2.5x run to run on a busy machine) and
# scale by the machine slowdown; memory gets 2x.
TIME_REGRESSION = 3.0
MEMORY_REGRESSION = 2.0
BASELINE_ENCODE_MS = {
    15: 2.2,
    6: 2.77,
}  # 2026-12-15, with the standard library's json (orjson: 1.55, 2.15)
BASELINE_EVENT_MS = (
    0.13  # bimodal on Apple silicon (0.04 or 0.13 ms, by core type): the slower mode
)


def time_limit(target: float, baseline: float, slowdown: float) -> float:
    return min(target, TIME_REGRESSION * baseline) * slowdown


def memory_limit(target: float, baseline: float) -> float:
    return min(target, MEMORY_REGRESSION * baseline)


def test_fixture_has_2000_nodes() -> None:
    assert count(ROOT) == 2000


@pytest.mark.parametrize("version", [15, 6])
def test_encode_and_version_check_2000_nodes_under_5ms(
    version: int, capsys: pytest.CaptureFixture[str]
) -> None:
    def run() -> bytes:
        enc = Encoder(INFO, version=version, mode="production", logger=Lines())
        return dumps(enc.document({"path": "/cart", "root": ROOT}))

    ms = median_ms(run, 100)
    baseline = median_ms(lambda: dumps({"viewdat": "1.0", "path": "/cart", "root": ROOT}), 100)
    with capsys.disabled():
        print(
            f"\nencode + version-check 2k nodes for shop@{version}: {ms:.3f} ms (JSON alone: {baseline:.3f} ms)"
        )
    # The 5 ms budget is for the reference machine, where JSON alone takes ~0.78 ms.
    # Shared CI runners are often 2-3x slower, so scale the budget by this machine's
    # JSON time (never below 1x): a real encoder regression still fails.
    slowdown = max(1.0, baseline / REFERENCE_JSON_MS)
    limit = time_limit(5, BASELINE_ENCODE_MS[version], slowdown)
    assert ms < limit, f"{ms:.3f} ms > {limit:.2f} ms ({slowdown:.2f}x machine slowdown)"


class RemoveArgs(BaseModel):
    sku: str


def test_per_event_overhead_under_quarter_ms(capsys: pytest.CaptureFixture[str]) -> None:
    app = App(SHOP_CATALOG, mode="production", logger=Lines())

    @app.route("/cart").event("cart.remove")
    def remove(ctx, args: RemoveArgs):
        return [
            ops.remove(f"item-{args.sku}", if_exists=True),
            ops.replace(Text(id="cart-total", text="$12.00", variant="title")),
        ]

    body = b'{"event":"cart.remove","args":{"sku":"A"}}'
    headers = {
        "content-type": "application/json",
        "viewdat-protocol": "1.0",
        "viewdat-catalog": "shop@12",
    }

    async def main() -> float:
        async def send() -> bytes:
            r = await app.handle(Request("POST", "/cart", headers=headers, body=body))
            return r.body

        assert b'"op":"remove"' in await send()
        for _ in range(100):
            await send()
        times = []
        for _ in range(2000):
            t = time.perf_counter()
            await send()
            times.append((time.perf_counter() - t) * 1000)
        return statistics.median(times)

    ms = asyncio.run(main())
    # Scaled by machine speed like the encode budget (never below 1x).
    baseline = median_ms(lambda: dumps({"viewdat": "1.0", "path": "/cart", "root": ROOT}), 100)
    slowdown = max(1.0, baseline / REFERENCE_JSON_MS)
    with capsys.disabled():
        limit = time_limit(0.25, BASELINE_EVENT_MS, slowdown)
        print(f"\nevent round trip through App.handle: {ms:.3f} ms (limit {limit:.3f} ms)")
    assert ms < limit
