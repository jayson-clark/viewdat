from __future__ import annotations

import pytest
from viewdat import ViewdatError

from app.ui import User, app

pytestmark = pytest.mark.anyio


@pytest.fixture
def viewdat_app():
    return app


@pytest.fixture
def anyio_backend() -> str:
    return "asyncio"


async def test_cart_flow(viewdat) -> None:
    user = User("test-cart")
    res = await viewdat.view("/cart", user=user)
    assert res.find("cart-badge")["props"]["count"] == 3
    batch = await viewdat.event("/cart", "cart.remove", args={"sku": "mug"}, user=user)
    assert {
        "op": "remove",
        "id": "item-mug",
        "animate": True,
        "ifExists": True,
    } in batch
    assert batch[-1] == {"op": "run", "action": {"do": "toast.show", "text": "Removed"}}
    bad = await viewdat.event("/cart", "cart.applyPromo", state={"promo": "bogus"}, user=user)
    assert bad == [{"op": "setState", "values": {"promoError": '"BOGUS" isn\'t a valid code'}}]


async def test_money_is_formatted_for_the_client_locale(viewdat) -> None:
    res = await viewdat.view("/cart", user=User("test-fr"), client={"locale": "fr-CA"})
    total = res.find("cart-total")
    assert "47,00" in str(total)


async def test_set_like_updates_the_label_and_rejects_negative_ids(viewdat) -> None:
    user = User("test-like")
    batch = await viewdat.event(
        "/feed", "post.setLike", args={"id": 5}, state={"liked-5": True}, user=user
    )
    assert batch == [
        {"op": "setState", "values": {"liked-5": True}},
        {
            "op": "update",
            "id": "like-5",
            "props": {"label": "♥ 13"},
            "on": {
                "change": {
                    "do": "server",
                    "event": "post.setLike",
                    "args": {"id": 5},
                    "send": ["liked-5"],
                    "concurrency": "latest",
                    "concurrencyKey": "like-5",
                    "optimistic": [{"op": "update", "id": "like-5", "props": {"label": "♥ 12"}}],
                }
            },
        },
    ]
    with pytest.raises(ViewdatError) as e:
        await viewdat.event("/feed", "post.setLike", args={"id": -1}, user=user)
    assert (e.value.code, e.value.status) == ("invalid_args", 400)


async def test_home_streams_recommendations(viewdat) -> None:
    res = await viewdat.progressive("/")
    assert res.lines[0]["deferred"] == ["recs"]
    assert res.lines[0]["theme"] == "shop@1"
    assert res.lines[0]["root"]["children"][0]["children"][2]["children"][0]["children"][-1] == {
        "type": "Skeleton",
        "id": "recs",
        "props": {"lines": 2},
    }
    node = res.lines[1]["ops"][0]["node"]
    assert "Recommended for you" in str(node) and "Atomic socks" in str(node)


async def test_home_aside_is_hidden_below_md_and_head_metadata(viewdat) -> None:
    res = await viewdat.view("/", user=User("test-home"))
    assert res.find("home-aside")["visible"] == {"$env": "breakpoint", "min": "md"}
    assert res.find("home-layout")["props"]["direction"] == {"base": "column", "md": "row"}
    meta = res.document["meta"]
    assert meta["title"] == "Viewdat shop"
    assert meta["head"]["openGraph"]["type"] == "website"
    assert res.document["theme"] == "shop@1"


async def test_the_promo_region_is_empty_once_a_promo_is_applied(viewdat) -> None:
    user = User("test-promo")
    shown = await viewdat.view("/regions/promo", user=user)
    assert shown.status == 200 and "Use code SAVE10" in str(shown.document)
    await viewdat.event("/cart", "cart.applyPromo", state={"promo": "save10"}, user=user)
    empty = await viewdat.view("/regions/promo", user=user)
    assert empty.status == 204 and empty.document is None
    await viewdat.event("/cart", "cart.reset", user=user)
    assert (await viewdat.view("/regions/promo", user=user)).status == 200


async def test_the_region_page_loads_a_view_with_its_own_event(viewdat) -> None:
    page = await viewdat.view("/region")
    assert page.find("presses")["props"]["path"] == "/regions/presses"
    before = (await viewdat.view("/regions/presses")).find("presses-count")["props"]["text"]
    count = int(before.split()[1])
    [op] = await viewdat.event("/regions/presses", "presses.add")
    assert op["op"] == "replace"
    assert f"Pressed {count + 1} times" in str(op["node"])


async def test_product_view_and_unknown_product(viewdat) -> None:
    res = await viewdat.view("/product/tee", user=User("test-product"))
    assert res.document["meta"]["head"]["openGraph"]["type"] == "product"
    assert res.document["meta"]["title"] == "Viewdat T-shirt"
    assert res.find("product-image")["props"]["media"]["src"].startswith("data:image/svg+xml,")
    with pytest.raises(ViewdatError) as e:
        await viewdat.view("/product/nope", user=User("test-product"))
    assert (e.value.code, e.value.status) == ("not_found", 404)


async def test_the_theme_resolver_serves_shop_1_only() -> None:
    from app.ui import themes

    theme = await themes(None, "shop@1")
    assert theme["tokens"]["tone"]["primary"]["color"] == "#7c3aed"
    assert theme["dark"]["tone"]["primary"]["color"] == "#a78bfa"
    assert await themes(None, "shop@2") is None


async def test_cart_changes_reach_the_users_other_devices(viewdat) -> None:
    user = User("test-live")
    async with await viewdat.stream(
        channels=["cart/test-live"], user=user, client={"locale": "fr-CA"}
    ) as s:
        assert await s.next() == {"channel": "cart/test-live", "seq": 0, "ops": []}
        async with await viewdat.stream(channels=["cart/someone-else"], user=user) as denied:
            assert (await denied.next())["error"] == {"code": "forbidden"}
            await viewdat.event("/cart", "cart.remove", args={"sku": "tee"}, user=user)
            msg = await s.next()
        assert [o["id"] for o in msg["ops"]] == ["cart-items", "cart-total", "cart-badge"]
        assert "23,00" in str(msg["ops"][1])  # rendered in the subscriber's locale


@pytest.mark.parametrize(
    "locale", ["", "not a locale", "x" * 5000, "zz-ZZ", "en-US\r\nX: 1", "fr-ca", "de-DE"]
)
async def test_any_locale_header_renders(viewdat, locale: str) -> None:
    res = await viewdat.view("/cart", user=User("test-locale"), headers={"viewdat-locale": locale})
    assert res.status == 200 and "47" in str(res.find("cart-total"))


async def test_a_failed_publish_is_logged_and_the_event_still_succeeds(
    viewdat, monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    async def broken(*args: object, **kw: object) -> int:
        raise ConnectionError("backend down")

    monkeypatch.setattr(app, "publish", broken)
    batch = await viewdat.event("/cart", "cart.reset", user=User("test-publish"))
    assert batch == [{"op": "run", "action": {"do": "refresh"}}]
    assert "publishing the cart of test-publish failed" in caplog.text


async def test_cors_allows_only_the_dev_origins() -> None:
    from app.main import api

    async def preflight(origin: str) -> dict[str, str]:
        sent: list[dict] = []

        async def receive() -> dict:
            return {"type": "http.request", "body": b"", "more_body": False}

        async def send(msg: dict) -> None:
            sent.append(msg)

        scope = {
            "type": "http",
            "method": "OPTIONS",
            "path": "/cart",
            "raw_path": b"/cart",
            "query_string": b"",
            "root_path": "",
            "headers": [
                (b"origin", origin.encode()),
                (b"access-control-request-method", b"POST"),
                (b"access-control-request-headers", b"viewdat-protocol,content-type"),
            ],
        }
        await api(scope, receive, send)
        return {k.decode(): v.decode() for k, v in sent[0]["headers"]}

    ok = await preflight("http://localhost:5174")
    assert ok["access-control-allow-origin"] == "http://localhost:5174"
    bad = await preflight("https://evil.example")
    assert "access-control-allow-origin" not in bad
