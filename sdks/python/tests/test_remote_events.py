"""Events of a platform's view, which the host forwards to it (sections §8.3), and what an event
of the host adds when it shows such a view."""

from __future__ import annotations

from typing import Any

import pytest
from conftest import Lines
from remote_host import Platform, answering, fallback_host, get, host, host_of, host_with, post

from viewdat import _json, ops


@pytest.mark.anyio
async def test_forwards_the_platforms_events_and_rewrites_the_answer() -> None:
    p = Platform()
    res = await post(
        host(p),
        {
            "event": "acme/menu.add",
            "args": {"sku": "tea"},
            "state": {"acme/note": "hot", "mine": 1},
            "sectionId": "/menu/5",
        },
        {"Viewdat-Idempotency-Key": "k-1"},
    )
    assert res.status == 200
    assert _json.loads(res.body)["ops"] == [
        {"op": "update", "id": "acme/i1", "props": {"label": "tea added hot"}},
        {"op": "setState", "values": {"acme/adding": False}},
    ]
    assert p.seen[0]["body"] == {
        "event": "menu.add",
        "args": {"sku": "tea"},
        "state": {"note": "hot"},
    }
    assert p.seen[0]["headers"]["viewdat-idempotency-key"] == "k-1"


@pytest.mark.anyio
async def test_passes_sealed_args_through_and_errors_back_with_their_ops() -> None:
    h = host(Platform())
    _, doc = await get(h)
    press = doc["root"]["children"][0]["children"][1]["on"]["press"]
    res = await post(
        h, {"event": press["event"], "sealed": press["sealed"], "sectionId": press["sectionId"]}
    )
    assert res.status == 409
    body = _json.loads(res.body)
    assert body["error"] == {"code": "menu.sold_out", "message": "Sold out"}
    assert body["ops"] == [{"op": "remove", "id": "acme/i2"}]


@pytest.mark.anyio
async def test_a_host_event_re_rendering_it_gets_its_state_and_channels_after_its_ops() -> None:
    h = host(Platform())

    @h.event("page.store")
    def store(ctx: Any) -> Any:
        return [
            ops.replace(
                "acme/list", {"section": "menu", "params": {"store": "6"}, "id": "acme/list"}
            )
        ]

    res = await post(h, {"event": "page.store"})
    out = _json.loads(res.body)["ops"]
    assert [o["op"] for o in out] == ["replace", "setState", "subscribe"]
    assert out[0]["id"] == "acme/list"
    assert out[1:] == [
        {"op": "setState", "values": {"acme/label": "Tea (6)"}},
        {"op": "subscribe", "channel": "acme/menu:6"},
    ]


@pytest.mark.anyio
async def test_refuses_a_remote_event_without_its_platform_path() -> None:
    res = await post(host(Platform()), {"event": "acme/menu.add", "args": {"sku": "tea"}})
    assert res.status == 400
    assert _json.loads(res.body)["error"]["code"] == "invalid_request"


@pytest.mark.anyio
async def test_an_event_for_a_part_the_app_version_doesnt_have_is_unknown_event() -> None:
    t = answering(200, {"ops": []})
    res = await post(
        fallback_host(t),
        {"event": "acme/menu.add", "sectionId": "/menu/5"},
        {"Viewdat-Catalog": "shop@1"},
    )
    assert res.status == 400
    error = _json.loads(res.body)["error"]
    assert error["code"] == "unknown_event"
    assert "this app version doesn't have the catalog part" in error["message"]
    assert t.seen == []


@pytest.mark.anyio
async def test_a_lone_surrogate_is_a_bad_request() -> None:
    h = host_with(Platform())
    for body in (b'{"event":"\\ud83d"}', b'{"event":"reload","args":{"a":"\\ud83d"}}'):
        res = await post(h, body)
        assert (res.status, _json.loads(res.body)["error"]["code"]) == (400, "invalid_request")


@pytest.mark.anyio
@pytest.mark.parametrize(
    "status, want",
    [
        *((s, s) for s in (400, 404, 409, 422, 429, 503)),
        *((s, 422) for s in (403, 418, 426)),
        *((s, 502) for s in (500, 504, 600, 999)),
    ],
)
async def test_an_events_error_never_has_a_status_about_the_host(status: int, want: int) -> None:
    answer = {"error": {"code": "menu.no", "message": "No"}, "ops": [{"op": "remove", "id": "x"}]}
    res = await post(host_of([], status, answer), {"event": "acme/x", "sectionId": "/list"})
    assert res.status == want
    ops = [{"op": "remove", "id": "acme/x"}]
    # Production never sends the message of a 5xx.
    error = answer["error"] if want < 500 else {"code": "menu.no"}
    assert _json.loads(res.body) == {"error": error, "ops": ops}


@pytest.mark.anyio
async def test_a_platforms_error_stays_on_one_log_line_and_is_answered_as_it_is() -> None:
    code = "down\n[viewdat] a"
    message = f"b\n[viewdat] mode: development {'y' * 10_000}"
    app = fallback_host(answering(503, {"error": {"code": code, "message": message}}))
    app.logger = lines = Lines()  # type: ignore[assignment]
    res = await post(app, {"event": "acme/x", "sectionId": "/menu/5"})
    assert res.status == 503
    assert _json.loads(res.body)["error"]["code"] == code
    (line,) = [str(x) for x in lines if "POST" in str(x)]
    assert r'"down\n[viewdat] a": "b\n[viewdat] mode: development yyy' in line
    assert "\n" not in line and len(line) < 500
