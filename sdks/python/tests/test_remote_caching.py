"""What the platform's answers mean for the caching of the host's response, and for sharing a
channel batch between subscribers (sections §8.1)."""

from __future__ import annotations

from collections.abc import Mapping
from typing import Any

import pytest
from helpers import req
from remote_host import SHOP_CATALOG, H, Platform, get, host, host_with

from viewdat import App, _json, node, ops
from viewdat.remote import RemoteResponse
from viewdat.testing import TestClient


@pytest.mark.anyio
async def test_is_no_more_shareable_than_the_platforms_answer() -> None:
    no_store, _ = await get(host(Platform(cache="no-store")))
    assert no_store.header("cache-control") == "no-store"
    revalidated, _ = await get(host(Platform()))
    assert revalidated.header("cache-control") == "no-cache"


@pytest.mark.anyio
@pytest.mark.parametrize(
    ("status", "cache", "vary", "expected"),
    [
        (200, "max-age=60", "*", "no-store"),
        (200, "max-age=60", "Accept, x-tier", "private, max-age=60"),
        (200, "max-age=60", "Accept, Viewdat-Protocol, Accept-Encoding", "public, max-age=60"),
        (204, "no-store", "", "no-store"),
        (204, "max-age=60", "", "public, max-age=60"),
    ],
)
async def test_the_response_is_no_more_shareable_than_the_platforms(
    status: int, cache: str, vary: str, expected: str
) -> None:
    async def answer(*_: Any) -> RemoteResponse:
        body = _json.dumps({"root": {"type": "MenuItem", "id": "i"}}) if status == 200 else b""
        return RemoteResponse(status, {"cache-control": cache, "vary": vary}, body)

    app = App(SHOP_CATALOG, mode="production")
    acme = app.remote(
        "acme",
        base_url="https://menu.acme.test",
        part="acme-menu",
        headers=lambda ctx: {"X-Tier": "gold"},
        transport=answer,
    )

    @app.route("/").view(varies=["catalog"], cache="public, max-age=300")
    async def view(ctx: Any) -> Any:
        root = await acme.view(ctx, "/m")
        return root and {"root": root}

    res = await app.handle(req("GET", "/", H))
    assert (res.status, res.header("cache-control")) == (status, expected)


@pytest.mark.anyio
async def test_reading_the_context_for_the_platform_is_not_an_undeclared_read() -> None:
    res, _ = await get(host_with(Platform(), "development"))
    assert res.status == 200
    assert "viewdat-locale" in (res.header("vary") or "").lower()


@pytest.mark.anyio
async def test_a_failed_answer_uses_the_fallback_and_leaves_the_hosts_caching_alone() -> None:
    p = Platform(cache="no-store")
    calls = [0]
    ok = p.transport

    async def once_down(*a: Any) -> RemoteResponse:
        calls[0] += 1
        if calls[0] == 1:
            return RemoteResponse(503, {"cache-control": "no-store"}, b"down")
        return await ok(*a)

    p.transport = once_down
    res, doc = await get(host_with(p))
    assert res.status == 200
    assert res.header("cache-control") == "max-age=300"
    assert doc["root"]["children"][0] == {"type": "Page", "id": "menu"}


@pytest.mark.anyio
async def test_varies_on_the_catalog_without_the_platforms_part() -> None:
    h = host_with(Platform())

    @h.route("/old").view(varies=[], cache="max-age=60")
    def old(ctx: Any) -> Any:
        return {"root": node("Page", children=[{"section": "menu", "params": {"store": "5"}}])}

    res = await h.handle(req("GET", "/old", {**H, "Viewdat-Catalog": "shop@1"}))
    assert "viewdat-catalog" in (res.header("vary") or "").lower()
    assert "max-age=60" in (res.header("cache-control") or "")


@pytest.mark.anyio
async def test_a_no_store_platform_answer_in_a_channel_batch_is_rendered_per_subscriber() -> None:
    async def per_user(method: str, url: str, h: Mapping[str, str], body: bytes | None) -> Any:
        doc = {"root": {"type": "MenuItem"}, "state": {"who": h["Authorization"]}}
        return RemoteResponse(200, {"cache-control": "no-store"}, _json.dumps(doc))

    app = App(SHOP_CATALOG, mode="production")
    acme = app.remote(
        "acme",
        base_url="https://menu.acme.test",
        part="acme-menu",
        headers=lambda ctx: {"Authorization": str(ctx.user)},
        transport=per_user,
    )

    @app.section("menu", varies=[])
    async def menu(ctx: Any) -> Any:
        return await acme.view(ctx, "/menu/5")

    @app.channel("page")
    def can(ctx: Any) -> bool:
        return True

    t = TestClient(app)
    async with (
        await t.stream(channels=["page"], user="ann", headers=H) as ann,
        await t.stream(channels=["page"], user="bob", headers=H) as bob,
    ):
        await ann.next()
        await bob.next()
        await app.publish("page", [ops.replace("menu", {"section": "menu", "id": "menu"})])
        got = [(await s.next())["ops"][1] for s in (ann, bob)]
    assert got == [
        {"op": "setState", "values": {"acme/who": "ann"}},
        {"op": "setState", "values": {"acme/who": "bob"}},
    ]


@pytest.mark.anyio
async def test_a_private_answer_in_a_channel_batch_is_rendered_for_each_guest() -> None:
    n = 0

    async def visitor(*_: Any) -> RemoteResponse:
        nonlocal n
        n += 1
        doc = {"root": {"type": "MenuItem"}, "state": {"who": n}}
        return RemoteResponse(200, {"cache-control": "private"}, _json.dumps(doc))

    p = Platform()
    p.transport = visitor
    h = host_with(p)

    @h.channel("page")
    def can(ctx: Any) -> bool:
        return True

    t = TestClient(h)
    async with (
        await t.stream(channels=["page"], headers=H) as a,
        await t.stream(channels=["page"], headers=H) as b,
        await t.stream(channels=["page"], headers=H) as c,
    ):
        for s in (a, b, c):
            await s.next()
        for _ in range(2):
            ref = {"section": "menu", "params": {"store": "5"}}
            await h.publish("page", [ops.replace("menu", ref)])
            got = [(await s.next())["ops"][1]["values"]["acme/who"] for s in (a, b, c)]
            assert len(set(got)) == 3


@pytest.mark.anyio
async def test_a_304_before_the_render_doesnt_repeat_the_views_own_caching() -> None:
    async def answer(*_: Any) -> RemoteResponse:
        body = _json.dumps({"root": {"type": "MenuItem", "id": "i"}})
        headers = {"cache-control": "private, max-age=5", "vary": "Viewdat-Locale"}
        return RemoteResponse(200, headers, body)

    app = App(SHOP_CATALOG, mode="production")
    acme = app.remote("acme", base_url="https://menu.acme.test", part="acme-menu", transport=answer)

    @app.route("/").view(varies=["catalog"], cache="public, max-age=600", version=lambda ctx: "1")
    async def view(ctx: Any) -> Any:
        return {"root": await acme.view(ctx, "/m")}

    first = await app.handle(req("GET", "/", H))
    assert first.header("cache-control") == "private, max-age=5"
    again = await app.handle(req("GET", "/", {**H, "If-None-Match": first.header("etag") or ""}))
    assert (again.status, again.header("cache-control")) == (304, None)
    assert again.header("vary") == (
        "Accept, Viewdat-Protocol, Accept-Encoding, Viewdat-Locale, Viewdat-Timezone, "
        "Viewdat-Platform, Viewdat-Catalog"
    )
