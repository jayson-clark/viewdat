"""A platform's channel batches: forwarded to the hosts that show its views, and published there
(sections §8.4)."""

from __future__ import annotations

import asyncio
import contextvars
from collections.abc import Mapping
from typing import Any

import pytest
from conftest import Lines
from remote_host import KEY, MENU_CATALOG, H, Platform, deliver, forwarded, host, to_app

from viewdat import App, _json, node, ops, server
from viewdat._sse import valid_channel
from viewdat.remote import ForwardTarget, RemoteResponse
from viewdat.testing import TestClient

# ── The platform ────────────────────────────────────────────────────────────


def to_mall(posted: list[Any]) -> ForwardTarget:
    """A host that shows the shop's views in turn, which records the batches it gets."""

    async def mall(method: str, url: str, h: Mapping[str, str], body: bytes | None) -> Any:
        posted.append(_json.loads(body or b""))
        return RemoteResponse(204, {}, b"")

    return ForwardTarget(url="https://mall.test/x", key=KEY, transport=mall)


def test_forward_targets_take_channels_by_name_or_prefix() -> None:
    t = ForwardTarget(url="https://h.test/x", key=KEY, channels=["menu:*", "news"])
    assert t.takes("menu:5") and t.takes("news")
    assert not t.takes("news:1") and not t.takes("other")
    assert ForwardTarget(url="https://h.test/x", key=KEY).takes("anything")


@pytest.mark.anyio
async def test_publish_doesnt_wait_for_the_hosts_it_forwards_to() -> None:
    release = asyncio.Event()
    posted: list[str] = []

    async def slow(method: str, url: str, h: Mapping[str, str], body: bytes | None) -> Any:
        await release.wait()
        posted.append(url)
        return RemoteResponse(204)

    plat = App(
        MENU_CATALOG,
        mode="production",
        forward_publishes=[ForwardTarget(url="https://shop.test/x", key=KEY, transport=slow)],
    )
    await asyncio.wait_for(plat.publish("menu:5", [ops.remove("i1")]), 1)
    assert posted == []
    release.set()
    await forwarded(plat)
    assert posted == ["https://shop.test/x"]


@pytest.mark.anyio
async def test_forwards_a_channels_batches_in_order() -> None:
    started: list[str] = []
    gates: list[asyncio.Event] = []

    async def slow(method: str, url: str, h: Mapping[str, str], body: bytes | None) -> Any:
        batch = _json.loads(body or b"")
        started.append(f"{batch['channel']} {batch['ops'][0]['id']}")
        gates.append(gate := asyncio.Event())
        await gate.wait()
        return RemoteResponse(204)

    plat = App(
        MENU_CATALOG,
        mode="production",
        forward_publishes=[ForwardTarget(url="https://shop.test/x", key=KEY, transport=slow)],
    )
    for channel, id_ in (("a", "1"), ("a", "2"), ("b", "3")):
        await plat.publish(channel, [ops.remove(id_)])
    await asyncio.sleep(0.05)
    assert sorted(started) == ["a 1", "b 3"]
    for g in gates:
        g.set()
    await asyncio.sleep(0.05)
    assert started[2:] == ["a 2"]
    gates[-1].set()
    await forwarded(plat)
    assert plat._forwarder._last == {}


@pytest.mark.anyio
async def test_a_targets_timeout_is_that_of_its_default_transport(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    used: list[float] = []

    class Call:
        def __init__(self, timeout: float) -> None:
            used.append(timeout)

        def run(self, *_: Any) -> RemoteResponse:
            return RemoteResponse(204)

        def stop(self) -> None:
            pass

    monkeypatch.setattr("viewdat._remote.transport._Call", Call)
    target = ForwardTarget(url="https://shop.test/x", key=KEY, timeout=25)
    plat = App(MENU_CATALOG, mode="production", forward_publishes=[target])
    await plat.publish("menu:5", [ops.remove("i1")])
    await forwarded(plat)
    assert used == [25]


@pytest.mark.anyio
async def test_the_shutdown_waits_for_forwarded_batches_and_says_what_it_drops(lines: Any) -> None:
    posted: list[str] = []

    async def slow(method: str, url: str, h: Mapping[str, str], body: bytes | None) -> Any:
        if "stuck" in url:
            await asyncio.Event().wait()
        await asyncio.sleep(0.02)
        posted.append(_json.loads(body or b"")["ops"][0]["id"])
        return RemoteResponse(204)

    def platform(host: str) -> App:
        target = ForwardTarget(url=f"https://{host}.test/x", key=KEY, transport=slow)
        return App(MENU_CATALOG, mode="production", logger=lines, forward_publishes=[target])

    plat = platform("shop")
    async with plat.lifespan():
        for i in ("1", "2"):
            await plat.publish("menu:5", [ops.remove(i)])
    assert (posted, lines) == (["1", "2"], [])

    plat = platform("stuck")
    plat._shutdown_timeout = 0.05
    async with plat.lifespan():
        for i in ("3", "4"):
            await plat.publish("menu:5", [ops.remove(i)])
    assert lines == [
        "error: shutting down: 2 forwarded batches weren't delivered within 0.05 s and were dropped"
    ]


@pytest.mark.anyio
async def test_a_host_that_refuses_a_forwarded_batch_is_logged(lines: Any) -> None:
    async def refuse(*_: Any) -> RemoteResponse:
        return RemoteResponse(401)

    plat = App(
        MENU_CATALOG,
        mode="production",
        logger=lines,
        forward_publishes=[ForwardTarget(url="https://shop.test/x", key=KEY, transport=refuse)],
    )
    await plat.publish("menu:5", [ops.remove("i1")])
    await forwarded(plat)
    assert lines == ['error: forwarding a batch of "menu:5" to https://shop.test/x: 401']


@pytest.mark.anyio
async def test_a_forwarded_batch_that_fails_to_render_is_logged(lines: Any) -> None:
    async def never(*_: Any) -> RemoteResponse:
        raise AssertionError("not sent")

    def bad_path(channel: str) -> str:
        raise RuntimeError("no path")

    plat = App(
        MENU_CATALOG,
        mode="production",
        logger=lines,
        forward_publishes=[
            ForwardTarget(url="https://shop.test/x", key=KEY, path=bad_path, transport=never)
        ],
    )
    await plat.publish("menu:5", [ops.remove("i1")])
    await forwarded(plat)
    assert lines == ['error: forwarding a batch of "menu:5" to https://shop.test/x failed']


_CURRENT: contextvars.ContextVar[str | None] = contextvars.ContextVar("current", default=None)


@pytest.mark.anyio
async def test_a_forwarded_batch_is_rendered_without_the_publishers_context_variables() -> None:
    posted: list[Any] = []
    h = host(Platform(), forward_publishes=[to_mall(posted)])

    @h.section("who")
    async def who(ctx: Any) -> Any:
        return node("MenuItem", props={"label": f"{ctx.user}/{_CURRENT.get()}"})

    _CURRENT.set("bob")
    await h.publish("page", [ops.replace("x", {"section": "who"})])
    await forwarded(h)
    assert posted[0]["ops"][0]["node"]["props"]["label"] == "None/None"


@pytest.mark.anyio
async def test_a_forwarded_batch_carries_what_its_own_remote_sections_add() -> None:
    posted: list[Any] = []
    h = host(Platform(), forward_publishes=[to_mall(posted)])
    await h.publish("page", [ops.replace("x", {"section": "menu", "params": {"store": "8"}})])
    await forwarded(h)
    (batch,) = posted
    shown, *added = batch["ops"]
    assert (shown["op"], shown["id"], shown["node"]["type"]) == ("replace", "x", "MenuList")
    assert shown["node"]["children"][0]["props"] == {"label": {"$state": "acme/label"}}
    assert added == [
        {"op": "setState", "values": {"acme/label": "Tea (8)"}},
        {"op": "subscribe", "channel": "acme/menu:8"},
    ]


@pytest.mark.anyio
@pytest.mark.parametrize("validate", [True, False])
async def test_a_forwarded_batch_is_validated_as_the_app_is_set_to(validate: bool) -> None:
    pytest.importorskip("jsonschema")
    posted: list[Any] = []
    lines = Lines()
    h = host(
        Platform(), forward_publishes=[to_mall(posted)], validate_output=validate, logger=lines
    )
    await h.publish("page", [ops.replace("x", node("MenuItem", props={"label": 5}))])
    await forwarded(h)
    assert len(posted) == 1  # in production, what isn't valid is sent and logged
    assert any("invalid output: " in ln for ln in lines) is validate


# ── The host ────────────────────────────────────────────────────────────────


@pytest.mark.anyio
async def test_publishes_a_platforms_signed_batches_on_the_hosts_channel_rewritten() -> None:
    h = host(Platform())
    calls: list[tuple[str, Any]] = []
    publish = h.publish

    async def spy(channel: str, lst: Any) -> int:
        calls.append((channel, lst))
        return await publish(channel, lst)

    h.publish = spy  # type: ignore[method-assign]
    plat = App(
        MENU_CATALOG,
        mode="production",
        forward_publishes=[
            ForwardTarget(
                url="https://shop.test/_viewdat/remote/acme/publish",
                key=KEY,
                channels=["menu:*"],
                path=lambda c: f"/menu/{c[5:]}",
                transport=to_app(h),
            )
        ],
    )
    await plat.publish(
        "menu:5",
        [
            ops.update("i1", props={"label": "Sold out"}),
            ops.replace(
                "i2", node("MenuItem", on={"press": server("menu.add", args={"sku": "x"})})
            ),
        ],
    )
    await plat.publish("other", [ops.remove("i1")])  # not a channel the host takes
    await forwarded(plat)
    assert calls == [
        (
            "acme/menu:5",
            [
                {"op": "update", "id": "acme/i1", "props": {"label": "Sold out"}},
                {
                    "op": "replace",
                    "id": "acme/i2",
                    "node": {
                        "type": "MenuItem",
                        "on": {
                            "press": {
                                "do": "server",
                                "event": "acme/menu.add",
                                "args": {"sku": "x"},
                                "sectionId": "/menu/5",
                            }
                        },
                    },
                },
            ],
        )
    ]


@pytest.mark.anyio
async def test_a_published_batch_rendering_a_remote_section_subscribes_its_channels() -> None:
    h = host(Platform())

    @h.channel("page")
    def can(ctx: Any) -> bool:
        return True

    t = TestClient(h)
    async with await t.stream(channels=["page"], headers=H) as s:
        assert (await s.next())["ops"] == []  # subscribed
        await h.publish(
            "page", [ops.replace("acme/list", {"section": "menu", "params": {"store": "8"}})]
        )
        msg = await s.next()
    assert [o["op"] for o in msg["ops"]] == ["replace", "setState", "subscribe"]
    assert msg["ops"][1:] == [
        {"op": "setState", "values": {"acme/label": "Tea (8)"}},
        {"op": "subscribe", "channel": "acme/menu:8"},
    ]


@pytest.mark.anyio
async def test_refuses_a_batch_with_a_long_channel_a_bad_path_or_too_large() -> None:
    h = host(Platform())

    async def send(batch: Any) -> Any:
        res = await deliver(h, batch)
        return res.status, _json.loads(res.body)["error"]["code"] if res.body else None

    assert await send({"channel": "x" * 252, "ops": []}) == (400, "invalid_request")
    assert await send({"channel": "x" * 251, "ops": []}) == (204, None)
    assert await send({"channel": "menu:5", "ops": [], "path": "/a/../b"}) == (
        400,
        "invalid_request",
    )
    too_big = {"channel": "menu:5", "ops": [], "path": "/" + "a" * (1 << 20)}
    assert await send(too_big) == (413, "payload_too_large")


@pytest.mark.parametrize(
    "name, valid",
    [("", False), ("a" * 256, True), ("a" * 257, False), ("🍵" * 128, True), ("🍵" * 129, False)],
)
def test_a_channel_names_length_is_what_javascript_calls_it(name: str, valid: bool) -> None:
    assert valid_channel(name) is valid
