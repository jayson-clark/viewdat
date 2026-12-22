"""Progressive documents (streaming §1): how the lines follow the parts as they finish, fail, time
out, or are cancelled."""

from __future__ import annotations

import asyncio
import itertools
import zlib
from collections.abc import Callable
from typing import Any

import pytest
from asgi_driver import Exchange, request
from conftest import SHOP_CATALOG, Lines
from helpers import req, run
from shop_components import Stack, Text

from viewdat import App, Document, _json, defer, ops, section
from viewdat.testing import TestClient

ND = {"Accept": "application/vnd.viewdat+ndjson, application/vnd.viewdat+json;q=0.9"}


class Parts:
    """Deferred renders that finish when a test says so, and what became of each."""

    def __init__(self) -> None:
        self.gates: dict[str, asyncio.Event] = {}
        self.ended: dict[str, str] = {}

    def part(self, id: str, fails: bool = False, **kw: Any) -> Any:
        gate = self.gates[id] = asyncio.Event()

        async def render() -> Any:
            try:
                await gate.wait()
            except asyncio.CancelledError:
                self.ended[id] = "cancelled"
                raise
            self.ended[id] = "rendered"
            if fails:
                raise RuntimeError(f"{id} is down")
            return Text(text=id)

        return defer(id, Text(text="..."), render, **kw)

    async def finish(self, *ids: str) -> None:
        """Lets the renders of ``ids`` end, one after the other."""
        for id in ids:
            self.gates[id].set()
            while id not in self.ended:
                await asyncio.sleep(0)
            await turns()


async def turns(n: int = 20) -> None:
    """Lets everything that is ready run."""
    for _ in range(n):
        await asyncio.sleep(0)


def app_of(root: Callable[[], Any], lines: Lines | None = None, **kw: Any) -> App:
    app = App(SHOP_CATALOG, mode="production", logger=lines if lines is not None else Lines(), **kw)
    app.route("/").view(lambda ctx: Document(root=root()))
    return app


async def load(app: App) -> Exchange:
    return await request(app.asgi(), "GET", "/", headers=ND)


def sent(ex: Exchange) -> list[Any]:
    """The first line's deferred ids, then what each line after it puts in place of which."""
    first, *rest = (_json.loads(ln) for ln in ex.body().split(b"\n") if ln)
    return [
        first["deferred"],
        *((ln["ops"][0]["id"], ln["ops"][0]["node"]["props"]["text"]) for ln in rest),
    ]


@pytest.mark.anyio
@pytest.mark.parametrize("order", [*itertools.permutations("abc")])
async def test_sends_parts_in_the_order_they_finish(order: tuple[str, ...]) -> None:
    p = Parts()
    ex = await load(app_of(lambda: Stack(children=[p.part(i) for i in "abc"])))
    for n, id in enumerate(order, 1):
        await p.finish(id)
        assert sent(ex) == [["a", "b", "c"], *((i, i) for i in order[:n])]
        assert ex.ended == (n == 3)
    await ex.done()


@pytest.mark.anyio
async def test_sends_parts_that_finish_together() -> None:
    p = Parts()
    ex = await load(app_of(lambda: Stack(children=[p.part(i) for i in "abc"])))
    for gate in p.gates.values():
        gate.set()
    await ex.done()
    assert sent(ex)[0] == ["a", "b", "c"]
    assert sorted(sent(ex)[1:]) == [("a", "a"), ("b", "b"), ("c", "c")]


@pytest.mark.anyio
async def test_sends_parts_that_finish_before_the_document_after_it_in_their_order() -> None:
    p, slow = Parts(), asyncio.Event()
    app = app_of(lambda: Stack(children=[*(p.part(i) for i in "abc"), section("slow")]))

    @app.section("slow")
    async def render(ctx: Any) -> Any:
        await slow.wait()
        return Text(text="slow")

    loading = asyncio.ensure_future(load(app))
    while len(p.gates) < 3:
        await asyncio.sleep(0)
    await p.finish("c", "a")
    assert not loading.done()
    slow.set()
    ex = await loading
    await turns()
    assert sent(ex) == [["a", "b", "c"], ("c", "c"), ("a", "a")] and not ex.ended
    await p.finish("b")
    assert sent(ex)[3:] == [("b", "b")]
    await ex.done()


@pytest.mark.anyio
async def test_a_client_that_leaves_in_the_middle_cancels_the_parts_still_rendering(
    lines: Lines,
) -> None:
    p = Parts()
    ex = await load(app_of(lambda: Stack(children=[p.part(i) for i in "abc"]), lines))
    await p.finish("b")
    assert sent(ex) == [["a", "b", "c"], ("b", "b")]
    ex.disconnect()
    await ex.done()
    await turns()
    assert p.ended == {"b": "rendered", "a": "cancelled", "c": "cancelled"}
    assert lines == []


@pytest.mark.anyio
@pytest.mark.parametrize("read", [0, 1, 2])
async def test_closing_a_response_cancels_its_parts_and_ends_its_body(read: int) -> None:
    """Whatever was read of it: nothing, the document, or a part too."""
    p = Parts()
    app = app_of(lambda: Stack(children=[p.part(i) for i in "ab"]))
    res = await app.handle(req("GET", "/", ND))
    assert res.stream is not None and res.close is not None
    body = aiter(res.stream)
    if read:
        assert b'"deferred":["a","b"]' in await anext(body)
    if read > 1:
        await p.finish("a")
        assert b'"id":"a"' in await anext(body)
    pending = asyncio.ensure_future(anext(body)) if read else None
    await turns()
    res.close()
    if pending is not None:
        with pytest.raises(StopAsyncIteration):
            await asyncio.wait_for(pending, 1)
    await turns()
    assert p.ended == {"a": "rendered" if read > 1 else "cancelled", "b": "cancelled"}


@pytest.mark.anyio
async def test_stopping_the_iteration_cancels_the_parts() -> None:
    p = Parts()
    app = app_of(lambda: Stack(children=[p.part(i) for i in "ab"]))
    res = await app.handle(req("GET", "/", ND))
    body: Any = res.stream
    await anext(body)
    waiting = asyncio.ensure_future(anext(body))
    await turns()
    waiting.cancel()
    with pytest.raises(asyncio.CancelledError):
        await waiting
    await turns()
    assert p.ended == {"a": "cancelled", "b": "cancelled"}


@pytest.mark.anyio
async def test_a_part_that_times_out_shows_its_fallback_or_stays_deferred(lines: Lines) -> None:
    p = Parts()
    app = app_of(
        lambda: Stack(
            children=[
                p.part("a", timeout=0.01),
                p.part("b", timeout=0.01, fallback=Text(text="no b")),
                p.part("c"),
            ]
        ),
        lines,
    )
    ex = await load(app)
    while len(p.ended) < 2:
        await asyncio.sleep(0.005)
    await turns()
    assert p.ended == {"a": "cancelled", "b": "cancelled"}
    assert sent(ex) == [["a", "b", "c"], ("b", "no b")] and not ex.ended
    await p.finish("c")
    await ex.done()
    assert sent(ex)[2:] == [("c", "c")]
    assert sorted(lines) == [
        'error: defer "a" timed out after 0.01 s; the id stays deferred',
        'error: defer "b" timed out after 0.01 s; using its fallback',
    ]


@pytest.mark.anyio
async def test_a_part_whose_fallback_fails_too_stays_deferred(lines: Lines) -> None:
    p = Parts()
    app = app_of(
        lambda: Stack(
            children=[p.part("a", fails=True, fallback=section("down")), p.part("b", fails=True)]
        ),
        lines,
    )

    @app.section("down")
    async def down(ctx: Any) -> Any:
        raise RuntimeError("down too")

    ex = await load(app)
    await p.finish("b", "a")
    await ex.done()  # no line for either, and the response still ends
    assert sent(ex) == [["a", "b"]]
    assert lines[0] == 'error: defer "b" raised: b is down; the id stays deferred'
    assert lines[1] == 'error: defer "a" raised: a is down; using its fallback'
    assert "down too" in lines[2] and 'defer "a"' in lines[-1]


@pytest.mark.anyio
@pytest.mark.parametrize("finished", [False, True])
async def test_a_part_whose_placeholder_isnt_in_the_document_is_dropped(finished: bool) -> None:
    p, slow = Parts(), asyncio.Event()

    def root() -> Any:
        unknown = {"type": "Unknown", "children": [p.part("lost")]}  # stripped in production
        return Stack(children=[unknown, p.part("kept"), section("slow")])

    app = app_of(root)

    @app.section("slow")
    async def render(ctx: Any) -> Any:
        await slow.wait()
        return Text(text="slow")

    loading = asyncio.ensure_future(load(app))
    while len(p.gates) < 2:
        await asyncio.sleep(0)
    await turns()
    if finished:
        await p.finish("lost")
    slow.set()
    ex = await loading
    await turns()
    assert p.ended == {"lost": "rendered" if finished else "cancelled"}
    await p.finish("kept")
    await ex.done()
    assert sent(ex) == [["kept"], ("kept", "kept")]


def prog_app(**kw: Any) -> tuple[App, dict[str, Any]]:
    state: dict[str, Any] = {"cancelled": False}
    app = App(SHOP_CATALOG, logger=Lines(), **kw)

    async def slow() -> Any:
        try:
            await asyncio.sleep(0.2)
        except asyncio.CancelledError:
            state["cancelled"] = True
            raise
        return Text(text="slow")

    @app.route("/home").view
    def home(ctx: Any) -> Any:
        return Document(
            root=Stack(
                id="root",
                children=[
                    Text(id="hdr", text="x" * 2000),
                    defer("fast", Text(text="..."), lambda: Text(text="fast")),
                    defer("slow", Text(text="..."), slow),
                ],
            )
        )

    return app, state


@pytest.mark.parametrize("encoding", ["gzip", "br"])
def test_ndjson_compressed_and_flushed_per_line(encoding: str) -> None:
    import brotli

    async def main() -> None:
        app, _ = prog_app()
        ex = await request(app.asgi(), "GET", "/home", headers={**ND, "Accept-Encoding": encoding})
        assert ex.headers["content-encoding"] == encoding
        assert "etag" not in ex.headers
        await ex.done()
        d: Any = zlib.decompressobj(31) if encoding == "gzip" else brotli.Decompressor()
        decoded = []
        for chunk in ex.chunks:
            out = d.decompress(chunk) if encoding == "gzip" else d.process(chunk)
            decoded.append(out)
        lines = [ln for c in decoded for ln in c.split(b"\n") if ln]
        assert _json.loads(lines[0])["deferred"] == ["fast", "slow"]
        assert [_json.loads(ln)["ops"][0]["id"] for ln in lines[1:]] == ["fast", "slow"]
        # Every line decoded as soon as its chunk arrived.
        assert all(c.endswith(b"\n") for c in decoded if c)

    run(main())


def test_ndjson_cancels_renders_when_the_client_goes_away() -> None:
    async def main() -> None:
        app, state = prog_app()
        ex = await request(app.asgi(), "GET", "/home", headers=ND)
        await ex.changed(0.5)
        await asyncio.sleep(0.02)
        ex.disconnect()
        await ex.done()
        await asyncio.sleep(0.01)
        assert state["cancelled"]

    run(main())


def test_ndjson_etag_only_from_a_version_function() -> None:
    async def main() -> None:
        app = App(SHOP_CATALOG, logger=Lines())

        @app.route("/v").view(version=lambda ctx: 7, varies=["catalog"])
        def v(ctx: Any) -> Any:
            return Document(
                root=Stack(children=[defer("d", Text(text="."), lambda: Text(text="d"))])
            )

        ex = await request(app.asgi(), "GET", "/v", headers=ND)
        await ex.done()
        tag = ex.headers["etag"]
        ex = await request(app.asgi(), "GET", "/v", headers={**ND, "If-None-Match": tag})
        await ex.done()
        assert ex.status == 304

    run(main())


def test_test_progressive_helper_and_plain_inlining() -> None:
    app, _ = prog_app()
    res = asyncio.run(TestClient(app).progressive("/home"))
    assert res.content_type == "application/vnd.viewdat+ndjson"
    assert res.lines[0]["deferred"] == ["fast", "slow"]
    assert [ln["ops"][0]["node"]["props"]["text"] for ln in res.lines[1:]] == ["fast", "slow"]
    doc = asyncio.run(TestClient(app).view("/home")).document
    assert doc is not None
    assert [c["props"]["text"] for c in doc["root"]["children"][1:]] == ["fast", "slow"]


def test_defer_in_event_response_is_awaited_inline_and_coroutine_objects_work() -> None:
    app = App(SHOP_CATALOG, logger=Lines())

    async def node() -> Any:
        return Text(text="later")

    @app.route("/x").event("x.go")
    def go(ctx: Any) -> Any:
        return [ops.replace("d", defer("d", Text(text="..."), node()))]

    assert asyncio.run(TestClient(app).event("/x", "x.go")) == [
        {
            "op": "replace",
            "id": "d",
            "node": {"type": "Text", "id": "d", "props": {"text": "later"}},
        }
    ]
