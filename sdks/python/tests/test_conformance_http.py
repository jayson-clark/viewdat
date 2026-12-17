"""spec/conformance/fixtures/{encode,http}: catalog-version encoding and server HTTP behavior,
driven through the ASGI adapter (the JavaScript reference runners are the TypeScript SDK's)."""

from __future__ import annotations

import asyncio
import base64
import gzip
import hmac
import json
from typing import Any

import pytest
from asgi_driver import request
from conftest import FIXTURES, Lines, load_fixtures
from test_conformance_args import SHAPES

from viewdat import App, Cors, ViewdatError, _json
from viewdat._jcs import jcs

ENCODE = load_fixtures("encode")
HTTP = load_fixtures("http")
CATALOGS = FIXTURES.parent / "catalogs"


def catalog(ref: Any) -> Any:
    """A catalog named by a fixture (a file in catalogs/) or given inline."""
    if isinstance(ref, str):
        return json.loads((CATALOGS / f"{ref}.json").read_text())
    return ref


def decode(body: bytes, encoding: str | None) -> bytes:
    if encoding == "gzip":
        return gzip.decompress(body)
    if encoding == "br":
        import brotli  # type: ignore[import-not-found,unused-ignore]

        return brotli.decompress(body)
    return body


def stub_result(spec: dict[str, Any]) -> Any:
    """What a stub view or event does: return a document or ops, or raise."""
    if "throw" in spec:
        raise RuntimeError(spec["throw"])
    if "error" in spec:
        e = spec["error"]
        raise ViewdatError(e["code"], e.get("message"), status=e["status"], ops=e.get("ops"))
    if spec.get("empty"):
        return None
    if "document" in spec:
        return spec["document"]
    return spec["ops"]


def section_params(spec: dict[str, Any]) -> dict[str, Any]:
    """The ``params``/``meta`` options of a section stub."""
    kw: dict[str, Any] = {}
    if "params" in spec:
        kw["params"] = SHAPES[spec["params"]]
    if "meta" in spec:
        kw["meta"] = spec["meta"]
    if "varies" in spec:
        kw["varies"] = spec["varies"]
    return kw


def read_dimensions(ctx: Any, reads: list[str]) -> None:
    """Reads the context dimensions a stub declares (the development varies check sees them)."""
    for dim in reads:
        if dim == "user":
            ctx.user  # noqa: B018
        elif dim == "locale":
            ctx.client.locale  # noqa: B018
        elif dim == "timezone":
            ctx.client.timezone  # noqa: B018
        elif dim == "platform":
            ctx.client.platform  # noqa: B018
        elif dim == "catalog":
            ctx.client.supports("Text")


def section_stub(spec: dict[str, Any]) -> Any:
    def render(ctx: Any) -> Any:
        read_dimensions(ctx, spec.get("reads") or [])
        if "error" in spec:
            raise RuntimeError(f"stub {spec['error']}")
        return spec["output"]

    return render


# ── encode ──────────────────────────────────────────────────────────────────


async def run_encode(fx: dict[str, Any]) -> tuple[int, Any]:
    app = App(catalog(fx["catalog"]), mode=fx.get("mode", "production"), logger=Lines())
    info = app.info
    headers = {"Accept": "application/vnd.viewdat+json", "Viewdat-Protocol": "1.0"}
    if "client" in fx:
        headers["Viewdat-Catalog"] = f"{info.name}@{fx['client']}"
    inp = fx["input"]
    if fx.get("as", "Document") == "Document":
        app.route(inp["path"]).view(lambda ctx: inp)
        ex = await request(app.asgi(), "GET", inp["path"], headers=headers)
    else:
        app.route("/").event("fx.encode")(lambda ctx: inp["ops"])
        headers["Content-Type"] = "application/json"
        ex = await request(app.asgi(), "POST", "/", headers=headers, body=b'{"event":"fx.encode"}')
    await ex.done()
    return ex.status, _json.loads(ex.body())


@pytest.mark.parametrize("name", sorted(ENCODE))
def test_encode(name: str) -> None:
    fx = ENCODE[name]
    status, body = asyncio.run(run_encode(fx))
    want = fx["expect"]
    if "status" in want:
        assert (status, body["error"]["code"]) == (want["status"], want["error"]), body
    else:
        assert status == 200, body
        key = "document" if "document" in want else "batch"
        assert jcs(body) == jcs(want[key])


# ── http ────────────────────────────────────────────────────────────────────


def build_http_app(fx: dict[str, Any], **options: Any) -> App:
    def auth(req: Any) -> dict[str, str]:
        h = req.headers.get("authorization") or ""
        if not h.startswith("Bearer "):
            raise ViewdatError("unauthorized", status=401)
        return {"id": h[len("Bearer ") :]}

    def idless(req: Any) -> dict[str, str]:
        return {"name": "x"}

    kw: dict[str, Any] = dict(options)
    if "maxBodyBytes" in fx:
        kw["max_body_bytes"] = fx["maxBodyBytes"]
    if "basePath" in fx:
        kw["base_path"] = fx["basePath"]
    if "sealKeys" in fx:
        kw["seal_keys"] = [(k["kid"], k["secret"]) for k in fx["sealKeys"]]
    if "cors" in fx:
        c = fx["cors"]
        kw["cors"] = Cors(
            c["origins"], credentials=c.get("credentials", False), headers=c.get("headers", ())
        )
    if "sectionsEndpoint" in fx:
        allow = fx["sectionsEndpoint"]["authorize"] == "allow"
        kw["authorize_preview"] = lambda ctx: allow
    app = App(
        catalog(fx["catalog"]),
        mode=fx.get("mode", "production"),
        logger=Lines(),
        auth=idless if fx.get("auth") == "idless" else auth if fx.get("auth") else None,
        **kw,
    )
    if "themes" in fx:
        themes = fx["themes"]

        def resolve(ctx: Any, id: str) -> Any:
            spec = themes.get(id)
            if spec is None:
                return None
            if "throw" in spec:
                raise RuntimeError(spec["throw"])
            return spec["theme"]

        app.themes(resolve)
    for name, spec in (fx.get("sections") or {}).items():
        app.section(name, **section_params(spec))(section_stub(spec))
    for path, spec in (fx.get("views") or {}).items():
        version = spec.get("version")

        def render(ctx: Any, _s: dict[str, Any] = spec, **params: Any) -> Any:
            read_dimensions(ctx, _s.get("reads") or [])
            out = stub_result(_s["render"])
            if not _s.get("echoParams"):
                return out
            text = "&".join(f"{k}={params[k]}" for k in sorted(params))
            root = {**out["root"], "props": {**out["root"]["props"], "text": text}}
            return {**out, "root": root}

        app.route(path).view(
            render,
            varies=spec.get("varies"),
            cache=spec.get("cache"),
            version=(lambda ctx, _v=version, **_: _v) if version is not None else None,
        )
    for ev in fx.get("events") or []:

        def handler(ctx: Any, args: Any, _r: dict[str, Any] = ev["result"]) -> Any:
            return stub_result(_r)

        if "args" in ev:
            handler.__annotations__["args"] = SHAPES[ev["args"]]
        sealed = bool(ev.get("sealed"))
        if "path" in ev:
            app.route(ev["path"]).event(ev["name"], sealed=sealed)(handler)
        else:
            app.event(ev["name"], sealed=sealed)(handler)
    return app


SET_HEADERS = {
    "vary",
    "cache-control",
    "allow",
    "access-control-allow-methods",
    "access-control-allow-headers",
    "access-control-expose-headers",
}


def as_set(v: str) -> set[str]:
    return {x.strip().lower() for x in v.split(",") if x.strip()}


async def run_http(fx: dict[str, Any]) -> None:
    app = build_http_app(fx)
    asgi = app.asgi()
    captured: dict[str, str] = {}
    for i, r in enumerate(fx["requests"]):
        where = f"request {i} ({r.get('description', '')})"
        method = r.get("method", "GET")
        headers: dict[str, Any] = {
            "Accept": "application/vnd.viewdat+json",
            "Viewdat-Protocol": "1.0",
        }
        if method == "POST":
            headers["Content-Type"] = "application/json"
        for k, v in (r.get("headers") or {}).items():
            for d in [d for d in headers if d.lower() == k.lower()]:
                del headers[d]
            if v is not None:
                for name, value in captured.items():
                    v = v.replace("{{" + name + "}}", value)
                headers[k] = v
        body = r.get("body")
        raw = b"" if body is None else body.encode() if isinstance(body, str) else _json.dumps(body)
        path, _, query = r["path"].partition("?")
        ex = await request(asgi, method, path, query=query, headers=headers, body=raw)
        await ex.done()
        want = r["expect"]
        got_h = {k.lower(): v for k, v in ex.headers.items()}
        if "status" in want:
            assert ex.status == want["status"], (where, ex.status, b"".join(ex.chunks))
        for name, w in (want.get("headers") or {}).items():
            g = got_h.get(name.lower())
            if w is None:
                assert g is None, (where, name, g)
            elif isinstance(w, str):
                assert g is not None, (where, name)
                if name.lower() in SET_HEADERS:
                    assert as_set(g) == as_set(w), (where, name, g)
                else:
                    assert g == w, (where, name, g)
            elif "capture" in w:
                assert g is not None, (where, name)
                captured[w["capture"]] = g
            elif "equals" in w:
                assert g == captured[w["equals"]], (where, name, g)
            elif "differs" in w:
                assert g != captured[w["differs"]], (where, name, g)
        data = b""
        if "body" in want or "bodyContains" in want or want.get("bodySorted"):
            data = decode(b"".join(ex.chunks), got_h.get("content-encoding"))
            if want.get("bodySorted"):
                assert data == sorted_json(_json.loads(data)), (where, data)
            if "bodyContains" in want:
                assert contains(_json.loads(data), want["bodyContains"]), (where, data)
        if "body" in want:
            wb = want["body"]
            if wb is None:
                assert data == b"", (where, data)
                continue
            gb = open_seals(_json.loads(data), fx.get("sealKeys") or [])
            if isinstance(wb, dict) and isinstance(wb.get("error"), dict):
                we, ge = wb["error"], gb.get("error") or {}
                assert ge.get("code") == we["code"], (where, gb)
                if isinstance(we.get("message"), bool):
                    assert ("message" in ge) == we["message"], (where, gb)
                wb = {k: v for k, v in wb.items() if k != "error"}
                gb = {k: v for k, v in gb.items() if k != "error"}
            assert jcs(gb) == jcs(wb), (where, gb)


def open_seals(v: Any, keys: list[dict[str, str]]) -> Any:
    """Each genuine `sealed` string becomes its opened form {kid, e, a, p}: SDKs serialize the
    payload differently, so fixtures compare the decoded one."""
    if isinstance(v, list):
        return [open_seals(x, keys) for x in v]
    if not isinstance(v, dict):
        return v
    out: dict[str, Any] = {}
    for k, x in v.items():
        parts = x.split(".") if k == "sealed" and isinstance(x, str) else []
        key = next((y for y in keys if len(parts) == 3 and y["kid"] == parts[0]), None)
        mac = (
            key
            and base64.urlsafe_b64encode(
                hmac.digest(key["secret"].encode(), f"{parts[0]}.{parts[1]}".encode(), "sha256")
            )
            .rstrip(b"=")
            .decode()
        )
        if key and mac == parts[2]:
            out[k] = {"kid": parts[0], **_json.loads(base64.urlsafe_b64decode(parts[1] + "==="))}
        else:
            out[k] = open_seals(x, keys)
    return out


def sorted_json(v: Any) -> bytes:
    """Compact JSON with the keys of every object sorted by UTF-16 code unit."""

    def walk(x: Any) -> Any:
        if isinstance(x, dict):
            return {k: walk(x[k]) for k in sorted(x, key=lambda s: s.encode("utf-16-be"))}
        if isinstance(x, list):
            return [walk(i) for i in x]
        return x

    return _json.dumps(walk(v))


def contains(got: Any, want: Any) -> bool:
    """``bodyContains``: an object holds every member given (each containing the given value);
    arrays and scalars are equal."""
    if isinstance(want, dict):
        return isinstance(got, dict) and all(
            k in got and contains(got[k], v) for k, v in want.items()
        )
    return bool(jcs(got) == jcs(want))


@pytest.mark.parametrize("name", sorted(HTTP))
def test_http(name: str) -> None:
    asyncio.run(run_http(HTTP[name]))
