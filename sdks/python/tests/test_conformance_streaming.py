"""spec/conformance/fixtures/{progressive,stream}: runners in the shape of each fixture's
``expect``, driven through the ASGI adapter (sdks/typescript/test/streaming-fixtures.ts is the
TypeScript counterpart)."""

from __future__ import annotations

import asyncio
import contextlib
import os
import re
import secrets
from typing import Any
from urllib.parse import quote, urlsplit

import pytest
from asgi_driver import SseReader, request
from conftest import SHOP_CATALOG, Lines, load_fixtures

from viewdat import App, MemoryBackend, StreamOptions, _json, defer
from viewdat._jcs import jcs
from viewdat._sse import parse_last_event_id

PROGRESSIVE = load_fixtures("progressive")
STREAM = load_fixtures("stream")

#: The defer timeout the runner configures (seconds); ``timeout`` parts never finish.
RUNNER_DEFER_TIMEOUT = 0.15


def substitute(v: Any, values: dict[str, str]) -> Any:
    """Replaces ``{user}`` and ``{locale}`` in strings with the render context's."""
    if isinstance(v, str):
        return re.sub(r"\{(user|locale)\}", lambda m: values[m.group(1)], v)
    if isinstance(v, list):
        return [substitute(x, values) for x in v]
    if isinstance(v, dict):
        return {k: substitute(x, values) for k, x in v.items()}
    return v


def stub_sections(app: App, sections: dict[str, Any] | None, convert: Any) -> None:
    def stub(spec: dict[str, Any]) -> Any:
        def render(ctx: Any) -> Any:
            if "error" in spec:
                raise RuntimeError(f"stub {spec['error']}")
            values = {"user": str(ctx.user or ""), "locale": ctx.client.locale or ""}
            return convert(substitute(spec["output"], values))

        return render

    for name, spec in (sections or {}).items():
        app.section(name, varies=spec.get("varies"))(stub(spec))


# ── progressive ─────────────────────────────────────────────────────────────


class Gates:
    def __init__(self, opened: bool) -> None:
        self.opened = opened
        self.waits: dict[int, asyncio.Event] = {}
        self.dones: dict[int, asyncio.Event] = {}
        self.orders: list[int] = []
        self.names: dict[int, str] = {}

    def _ev(self, m: dict[int, asyncio.Event], k: int) -> asyncio.Event:
        return m.setdefault(k, asyncio.Event())

    async def wait(self, k: int) -> None:
        if not self.opened:
            await self._ev(self.waits, k).wait()

    def release(self, k: int) -> None:
        self._ev(self.waits, k).set()

    def done(self, k: int) -> None:
        self._ev(self.dones, k).set()

    async def settled(self, k: int) -> None:
        # A part the SDK cancels before its task ever starts never runs its `finally`, so it
        # never signals `done`. The conformance README treats a cancelled part as settled:
        # wait a bounded time, then move on (the response lines are still compared exactly).
        with contextlib.suppress(TimeoutError):
            await asyncio.wait_for(self._ev(self.dones, k).wait(), 2.0)


def converter(gates: Gates) -> Any:
    def convert(v: Any) -> Any:
        if isinstance(v, list):
            return [convert(x) for x in v]
        if not isinstance(v, dict):
            return v
        if isinstance(v.get("defer"), str) and "type" not in v:
            r = v["render"]
            # A timeout part never finishes: it fails when the defer timeout passes.
            order = None if r.get("timeout") else v.get("order")
            if order is not None:
                gates.orders.append(order)
                gates.names[order] = v["defer"]

            async def render(r: dict[str, Any] = r, order: int | None = order) -> Any:
                try:
                    if r.get("timeout"):
                        await asyncio.Event().wait()
                    if order is not None:
                        await gates.wait(order)
                    if r.get("error"):
                        raise RuntimeError(f"stub defer {v['defer']} failed")
                    return convert(r["node"])
                finally:
                    if order is not None:
                        gates.done(order)

            fb = v.get("fallback")
            return defer(
                v["defer"],
                convert(v["placeholder"]),
                render,
                fallback=convert(fb) if fb is not None else None,
            )
        return {k: x if k in ("props", "on", "params") else convert(x) for k, x in v.items()}

    return convert


def progressive_app(fx: dict[str, Any], opened: bool) -> tuple[App, Gates, str]:
    gates = Gates(opened)
    convert = converter(gates)
    app = App(
        SHOP_CATALOG,
        mode=fx.get("mode", "production"),
        logger=Lines(),
        defer_timeout=RUNNER_DEFER_TIMEOUT,
    )
    stub_sections(app, fx.get("sections"), convert)
    source = fx["source"]
    path = source.get("path") or "/"

    def view(ctx: Any) -> Any:
        doc = {k: x for k, x in source.items() if k != "viewdat"}
        return convert(doc)

    app.route(urlsplit(path).path).view(view)
    return app, gates, path


async def run_progressive(fx: dict[str, Any]) -> dict[str, Any]:
    app, gates, path = progressive_app(fx, False)
    p, _, q = path.partition("?")
    ex = await request(
        app.asgi(),
        "GET",
        p,
        query=q,
        headers={"Accept": "application/vnd.viewdat+ndjson, application/vnd.viewdat+json;q=0.9"},
    )
    if ex.status != 200:
        await ex.done()
        progressive: Any = {"error": _json.loads(ex.body())["error"]["code"]}
    elif "ndjson" not in ex.headers["content-type"]:
        await ex.done()
        progressive = {"plain": True}
    else:
        # Release parts one by one in `order`, letting each one's line out before the next.
        sent = [
            {op["id"] for op in ln["ops"] if "id" in op}
            for ln in fx["expect"]["progressive"].get("lines", ())[1:]
        ]
        released: set[str] = set()
        for k in sorted(gates.orders):
            gates.release(k)
            await gates.settled(k)
            released.add(gates.names[k])
            # The document's line, and one for each part released so far that sends one.
            lines = 1 + sum(1 for ids in sent if ids & released)
            while b"".join(ex.chunks).count(b"\n") < lines and await ex.changed(1.0):
                pass
        await ex.done()
        progressive = {"lines": [_json.loads(ln) for ln in ex.body().split(b"\n") if ln]}

    app2, _, _ = progressive_app(fx, True)
    ex2 = await request(
        app2.asgi(), "GET", p, query=q, headers={"Accept": "application/vnd.viewdat+json"}
    )
    await ex2.done()
    body = _json.loads(ex2.body())
    plain = {"document": body} if ex2.status == 200 else {"error": body["error"]["code"]}
    return {"progressive": progressive, "plain": plain}


def same(a: Any, b: Any) -> bool:
    return jcs(a) == jcs(b)


@pytest.mark.parametrize("name", sorted(PROGRESSIVE))
def test_progressive(name: str) -> None:
    fx = PROGRESSIVE[name]
    got = asyncio.run(run_progressive(fx))
    want = fx["expect"]
    if "lines" in want["progressive"]:
        assert "lines" in got["progressive"], got["progressive"]
        gl, wl = got["progressive"]["lines"], want["progressive"]["lines"]
        assert [jcs(x) for x in gl] == [jcs(x) for x in wl]
    else:
        assert got["progressive"] == want["progressive"]
    assert same(got["plain"], want["plain"]), got["plain"]


# ── stream ──────────────────────────────────────────────────────────────────


class Reader(SseReader):
    """Messages without `age`, the time since a channel's last publish, which varies by run."""

    async def take(self, n: int, wait: float = 1.0, settle: float = 0.02) -> list[Any]:
        got = await super().take(n, wait, settle)
        return [{k: v for k, v in m.items() if k != "age"} for m in got]


class Rebase:
    """Streaming Appendix A.8: a Redis channel's first seq is not 1 (it starts at the server's
    clock), so a Redis run compares each ``seq`` as its offset from the channel's first baseline
    (the number before its first publish), and writes ``Last-Event-ID`` the same way."""

    def __init__(self) -> None:
        self.base: dict[str, int] = {}

    def published(self, channel: str, seq: int) -> None:
        self.base.setdefault(channel, seq - 1)

    def seq(self, channel: str, seq: int, baseline: bool = False) -> int:
        if baseline:
            self.base.setdefault(channel, seq)  # a channel nobody published to: its baseline
        return seq - self.base.get(channel, 0)

    def messages(self, msgs: list[Any]) -> list[Any]:
        return [
            {**m, "seq": self.seq(m["channel"], m["seq"], m.get("ops") == [])} if "seq" in m else m
            for m in msgs
        ]

    def body(self, body: dict[str, Any]) -> dict[str, Any]:
        chans = {c: {**v, "seq": self.seq(c, v["seq"], True)} for c, v in body["channels"].items()}
        return {**body, "channels": chans}

    def header(self, value: str) -> str:
        out = []
        for item in value.split(","):
            one = parse_last_event_id(item)
            if len(one) == 1:
                (ch, n), *_ = one.items()
                out.append(f"{quote(ch, safe='')}:{self.base.get(ch, 0) + n}")
            else:
                out.append(item)  # junk stays junk
        return ",".join(out)


async def run_stream(fx: dict[str, Any], redis_url: str | None = None) -> dict[str, Any]:
    rb = Rebase() if redis_url else None
    backend: Any
    if redis_url:
        from viewdat.redis import RedisBackend

        # The replay buffer keeps the last `retain` batches: Redis trims approximately, so the
        # runner trims exactly after each publish, standing for a log that exactly follows it.
        backend = RedisBackend(redis_url, prefix="t" + secrets.token_hex(6))
    else:
        backend = MemoryBackend(replay_batches=fx.get("retain", 1000), replay_seconds=0)

    async def publish(channel: str, o: list[Any]) -> None:
        seq = await app.publish(channel, o)
        if rb is not None:
            rb.published(channel, seq)
            await backend._client.xtrim(  # noqa: SLF001
                f"{backend._p}:log:{channel}",  # noqa: SLF001
                maxlen=fx.get("retain", 1000),
                approximate=False,
            )

    # Fixture limits are named like the TypeScript options: maxReplay -> max_replay.
    limits = {
        re.sub(r"[A-Z]", lambda m: "_" + m.group(0).lower(), k): v
        for k, v in (fx.get("limits") or {}).items()
    }
    app = App(
        SHOP_CATALOG,
        mode=fx.get("mode", "production"),
        logger=Lines(),
        auth=None
        if fx.get("anonymous")
        else lambda req: req.headers.get("authorization") or "anonymous",
        stream=StreamOptions(backend=backend, **limits),
        sync_handlers="inline",
    )
    allowed = set(fx.get("authorized") or [])
    app.channel("*")(lambda ctx, params: params["*"] in allowed)
    stub_sections(app, fx.get("sections"), lambda s: s)
    asgi = app.asgi()
    for h in fx.get("history") or []:
        await publish(h["channel"], h["ops"])

    async def open_(c: dict[str, Any] | None) -> SseReader | dict[str, Any]:
        c = c or {}
        headers = {"Accept": "text/event-stream", "Authorization": c.get("user", "u1")}
        if "lastEventId" in c:
            last = c["lastEventId"]
            headers["Last-Event-ID"] = rb.header(last) if rb else last
        if "locale" in c:
            headers["Viewdat-Locale"] = c["locale"]
        q = f"channels={c['channels']}" if "channels" in c else ""
        ex = await request(asgi, "GET", "/_viewdat/stream", query=q, headers=headers)
        if ex.status != 200:
            # A refused connection: its status, error code, and Retry-After (when sent).
            await ex.done()
            refusal: dict[str, Any] = {
                "status": ex.status,
                "error": _json.loads(ex.body())["error"]["code"],
            }
            if "retry-after" in ex.headers:
                refusal["retryAfter"] = ex.headers["retry-after"]
            return refusal
        return Reader(ex)

    main = await open_(fx.get("connect"))
    assert isinstance(main, SseReader), main
    hello, *initial = await main.take(len(fx.get("expect") or []) + 1)
    if rb:
        initial = rb.messages(initial)
    conns: list[SseReader | None] = [main]
    others = []
    for o in fx.get("others") or []:
        c = await open_(o)
        rest = {k: x for k, x in o.items() if k != "expect"}
        if isinstance(c, dict):
            conns.append(None)  # keeps `from` indexes aligned with `others`
            others.append({**rest, "expect": c})
            continue
        conns.append(c)
        _, *init = await c.take(len(o["expect"]) + 1)
        others.append({**rest, "expect": rb.messages(init) if rb else init})
    steps: list[Any] = []
    for step in fx.get("steps") or []:
        if "publish" in step:
            steps.append({"publish": step["publish"]})
            await publish(step["publish"]["channel"], step["publish"]["ops"])
        elif "messages" in step:
            frm = step.get("from", 0)
            msgs = await conns[frm].take(len(step["messages"]))
            if rb:
                msgs = rb.messages(msgs)
            steps.append({"messages": msgs, "from": frm} if frm else {"messages": msgs})
    live = [c for c in conns if c is not None]
    for c in live:
        c.ex.disconnect()
    for c in live:
        await c.ex.done()
    assert app.stream_metrics().connections == 0
    if redis_url:
        await backend.aclose()
        from test_redis import wipe

        await wipe(backend._p)  # noqa: SLF001
    return {"hello": hello, "expect": initial, "others": others, "steps": steps}


@pytest.mark.parametrize("name", sorted(STREAM))
def test_stream(name: str) -> None:
    check_stream(STREAM[name], asyncio.run(run_stream(STREAM[name])))


@pytest.mark.skipif(not os.environ.get("REDIS_URL"), reason="REDIS_URL is not set")
@pytest.mark.parametrize("name", sorted(STREAM))
def test_stream_on_redis(name: str) -> None:
    url = os.environ["REDIS_URL"]
    if "retain" in STREAM[name]:
        # Redis trims approximately (XTRIM ~), so a buffer of exactly N batches can't be
        # reproduced; the TypeScript runner skips these too.
        pytest.skip("retain needs an exact replay buffer")
    check_stream(STREAM[name], asyncio.run(run_stream(STREAM[name], url)))


def check_stream(fx: dict[str, Any], got: dict[str, Any]) -> None:
    assert set(got["hello"]) <= {"recoveryWindow"}
    assert [jcs(m) for m in got["expect"]] == [jcs(m) for m in fx.get("expect") or []]
    for g, w in zip(got["others"], fx.get("others") or [], strict=True):
        if isinstance(w["expect"], dict):
            assert g["expect"] == w["expect"]
        else:
            assert [jcs(m) for m in g["expect"]] == [jcs(m) for m in w["expect"]]
    for i, (g, w) in enumerate(zip(got["steps"], fx.get("steps") or [], strict=True)):
        assert same(g, w), f"step {i}: {_json.dumps(g).decode()}"
