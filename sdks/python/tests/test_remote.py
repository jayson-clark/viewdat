"""A platform's view as a section of the host (sections §8.1): what is shown, what is added to the
response, and the fallback when there is nothing that can be. The other test_remote_*.py files have
the rest of remote sections."""

from __future__ import annotations

from typing import Any

import pytest
from helpers import req
from remote_host import (
    SHOP_CATALOG,
    H,
    Platform,
    answered,
    answering,
    fallback_host,
    get,
    host,
    host_with,
    post,
)

from viewdat import App, _json, defer, node
from viewdat.remote import (
    RemoteResponse,
)
from viewdat.testing import TestClient


def test_a_remote_needs_a_namespace_and_an_http_url() -> None:
    app = App(SHOP_CATALOG, mode="production")
    with pytest.raises(ValueError, match="namespace"):
        app.remote("Acme", base_url="https://x.test", part="acme-menu")
    with pytest.raises(ValueError, match="http"):
        app.remote("acme", base_url="ftp://x.test", part="acme-menu")
    app.remote("acme", base_url="https://x.test", part="acme-menu")
    with pytest.raises(ValueError, match="twice"):
        app.remote("acme", base_url="https://x.test", part="acme-menu")


# ── What is shown ───────────────────────────────────────────────────────────


@pytest.mark.anyio
async def test_shows_a_platform_view_in_the_namespace_with_state_channels_and_caching() -> None:
    p = Platform(cache="max-age=60")
    res, doc = await get(host(p))
    assert res.status == 200
    assert res.header("cache-control") == "max-age=60"
    assert doc["state"] == {"acme/label": "Tea (5)"}
    assert doc["channels"] == ["acme/menu:5"]
    lst = doc["root"]["children"][0]
    assert lst["id"] == "acme/list"
    assert lst["children"][0] == {
        "type": "MenuItem",
        "id": "acme/i1",
        "props": {"label": {"$state": "acme/label"}},
        "on": {
            "press": {
                "do": "server",
                "event": "acme/menu.add",
                "args": {"sku": "tea"},
                "pending": "acme/adding",
                "send": ["acme/note"],
                "sectionId": "/menu/5",
            }
        },
    }
    assert lst["children"][1]["on"]["press"]["sealed"].startswith("p1.")
    # The platform got the visitor's context, the part version shop@5 contains, and the identity
    # hook's header.
    sent = p.seen[0]["headers"]
    assert sent["viewdat-catalog"] == "acme-menu@3"
    assert sent["viewdat-locale"] == "en"
    assert sent["authorization"] == "Bearer visitor-token"
    assert sent["accept"] == "application/vnd.viewdat+json"


@pytest.mark.anyio
async def test_a_deferred_part_with_a_remote_section_adds_its_state_and_channels() -> None:
    p = Platform()
    h = host(p)

    @h.route("/later").view(varies=["locale", "catalog"])
    def later(ctx: Any) -> Any:
        async def render() -> Any:
            return await ctx.section("menu", {"store": "7"})

        return {"root": node("Page", id="page", children=[defer("d", node("Page"), render)])}

    res = await TestClient(h).progressive("/later", headers=H)
    assert len(res.lines) == 2
    assert "state" not in res.lines[0]
    part = res.lines[1]["ops"]
    assert [o["op"] for o in part] == ["replace", "setState", "subscribe"]
    assert part[1:] == [
        {"op": "setState", "values": {"acme/label": "Tea (7)"}},
        {"op": "subscribe", "channel": "acme/menu:7"},
    ]


# ── Nothing to show ─────────────────────────────────────────────────────────


@pytest.mark.anyio
async def test_shows_nothing_for_an_empty_view_or_an_app_version_without_the_part() -> None:
    _, doc = await get(host(Platform(empty=True)))
    assert "children" not in doc["root"]
    q = Platform()
    _, old = await get(host(q), {**H, "Viewdat-Catalog": "shop@1"})
    assert "children" not in old["root"]
    assert q.seen == []


@pytest.mark.anyio
@pytest.mark.parametrize("mode", ["production", "development"])
async def test_a_root_section_with_nothing_to_show_makes_the_view_empty(mode: str) -> None:
    h = host_with(Platform(empty=True), mode)
    res = await h.handle(req("GET", "/whole", H))
    assert res.status == 204


@pytest.mark.anyio
async def test_re_rendering_a_section_that_now_has_nothing_to_show_removes_it() -> None:
    res = await post(host_with(Platform(empty=True)), {"event": "reload"})
    assert _json.loads(res.body) == {"ops": [{"op": "remove", "id": "menu", "ifExists": True}]}


# ── The fallback ────────────────────────────────────────────────────────────


@pytest.mark.anyio
async def test_a_failing_platform_is_remote_failed_and_the_fallback_applies() -> None:
    p = Platform()

    async def down(*_: Any) -> RemoteResponse:
        return RemoteResponse(503)

    p.transport = down
    h = host(p)

    @h.route("/fb").view(varies=["locale", "catalog"])
    def fb(ctx: Any) -> Any:
        ref = {"section": "menu", "params": {"store": "5"}, "fallback": node("Page", id="fb")}
        return {"root": node("Page", id="page", children=[ref])}

    res = await h.handle(req("GET", "/fb", H))
    doc = _json.loads(res.body)
    assert doc["root"]["children"] == [{"type": "Page", "id": "fb"}]


@pytest.mark.anyio
async def test_a_platform_that_refuses_the_hosts_credentials_is_remote_failed() -> None:
    t = answering(401, {"error": {"code": "unauthorized", "message": "bad token"}})
    res = await post(fallback_host(t), {"event": "acme/menu.add", "sectionId": "/menu/5"})
    assert res.status == 502
    assert _json.loads(res.body)["error"]["code"] == "remote_failed"
    assert t.seen[0][2]["Accept"] == "application/vnd.viewdat+json"


@pytest.mark.anyio
@pytest.mark.parametrize(
    "transport, path",
    [
        # The view's own path isn't a platform path: the request isn't sent.
        (answering(200, {"root": None}), "/menu/../admin"),
        # The document says its actions post somewhere that isn't a platform path.
        (answering(200, {"root": {"type": "MenuItem"}, "path": "/%2e%2e/admin"}), "/menu/5"),
        # Its root isn't a node (a section reference of the host's).
        (answering(200, {"root": {"section": "host.secret"}}), "/menu/5"),
        # A redirect isn't followed.
        (answering(302, None, {"location": "https://evil.test/"}), "/menu/5"),
    ],
)
async def test_a_platform_answer_that_isnt_a_view_uses_the_fallback(
    transport: Any, path: str
) -> None:
    res, doc = await get(fallback_host(transport, path))
    assert res.status == 200
    assert doc["root"]["children"] == [{"type": "Page", "id": "fb"}]
    if ".." in path:
        assert transport.seen == []


@pytest.mark.anyio
@pytest.mark.parametrize(
    ("press", "shown"),
    [
        (5, None),
        ({}, None),
        ({"do": "sequence", "actions": {"length": 1, "0": {"do": "back"}}}, None),
        # Never sealed for the platform (this host has no seal keys, which would fail the page).
        (
            {"do": "server", "event": "x", "args": {"n": 1}, "seal": True},
            {"do": "server", "event": "acme/x", "args": {"n": 1}, "sectionId": "/menu/5"},
        ),
    ],
)
async def test_malformed_output_uses_the_fallback_and_leaves_the_hosts_caching_alone(
    press: Any, shown: Any
) -> None:
    p = Platform()

    async def answer(*_: Any) -> RemoteResponse:
        doc = {"root": {"type": "MenuItem", "id": "i1", "on": {"press": press}}}
        return RemoteResponse(200, {"cache-control": "no-store"}, _json.dumps(doc))

    p.transport = answer
    res, doc = await get(host_with(p))
    assert res.status == 200
    (child,) = doc["root"]["children"]
    if shown is None:
        assert child == {"type": "Page", "id": "menu"}
        assert res.header("cache-control") == "max-age=300"
    else:
        assert child["on"]["press"] == shown
        assert res.header("cache-control") == "no-store"


@pytest.mark.anyio
@pytest.mark.parametrize(
    "body",
    [
        b'{"root":{"type":"MenuItem","props":{"label":"cut \\ud83d"}}}',
        b'{"root":{"type":"MenuItem"},"state":{"x":{"$state":"y"}}}',
        b'{"root":{"type":"MenuItem","id":"a","children":[{"type":"MenuItem","id":"a"}]}}',
        b'{"root":' + b'{"type":"MenuList","children":[' * 300 + b"]}" * 300 + b"}",
    ],
)
async def test_what_a_client_or_the_host_cant_take_uses_the_fallback(body: bytes) -> None:
    res, doc = await get(answered(200, body))
    assert res.status == 200
    assert doc["root"]["children"] == [{"type": "Page", "id": "menu"}]
