"""Serving requests (spec/http.md): routing, the view and event pipelines, and the stream, section,
preview and theme endpoints. ``App`` holds what is registered; this reads it."""

from __future__ import annotations

import asyncio
import dataclasses
import inspect
import random
import re
from collections.abc import Callable, Mapping, Sequence
from typing import TYPE_CHECKING, Any
from urllib.parse import urlsplit

import pydantic

from . import _json
from ._catalog import CatalogInfo
from ._client import CatalogRef, ClientInfo, parse_client
from ._encode import PROTOCOL_VERSION, Encoder
from ._errors import PrefixedLogger, ViewdatError
from ._expand import (
    DeferEnv,
    ExpandEnv,
    expand_document,
    expand_one,
    expand_ops,
)
from ._http import (
    COMPRESS_THRESHOLD,
    CONTENT_TYPE,
    accepts_gzip,
    cache_headers,
    compress_body,
    dumps,
    etag_of,
    matches_etag,
    pick_encoding,
)
from ._plan import (
    UNSET,
    EventDef,
    is_async,
    maybe,
)
from ._probe import check, probe
from ._progressive import ViewOut, accepts_ndjson, render_progressive
from ._progressive import respond as respond_progressive
from ._remote import RemoteSink, claim_ids, merged_cache, send_request, with_sink, with_sink_ops
from ._request import Context, Request, Response, too_large
from ._seal import Sealing, open_request
from ._sse import (
    decode_component,
    parse_channels,
    parse_last_event_id,
    raw_query_param,
)
from ._tasks import in_thread
from ._types import DIMENSIONS, Dimension, Op, VariantKey, as_source_document
from .remote import ForwardTarget, Remote, shared_transport, sign_batch

if TYPE_CHECKING:
    from ._app import App

_JSON_CT = re.compile(r"^application/json\b", re.I)
#: Section manifest and preview responses: compressed, so they vary by Accept-Encoding.
_JSON_HEADERS = {"Cache-Control": "no-store", "Vary": "Accept-Encoding"}
_EVENT_HEADERS = {"Cache-Control": "no-store", "Vary": "Accept-Encoding"}
_THEME_ID = re.compile(r"[A-Za-z0-9._@-]{1,128}")
_THEME_HEADERS = {"Cache-Control": "public, max-age=31536000, immutable", "Vary": "Accept-Encoding"}
#: The fields of an encoded empty document with nothing else: answered 204 (http.md §3.2).
_EMPTY_KEYS = {"viewdat", "path", "root"}
_REMOTE_PUBLISH = re.compile(r"/_viewdat/remote/([^/]+)/publish")


def _empty_view(version_tag: str | None, inm: str | None, headers: dict[str, str]) -> ViewOut:
    """An empty view (http.md §3.2): ``204``, with the ETag of the empty output."""
    etag = version_tag or etag_of(b"")
    if version_tag is None and matches_etag(inm, etag):
        return ViewOut(304, etag, headers)
    return ViewOut(204, etag, headers)


class Pipeline:
    """Serves an app's requests. Shared by ``App.handle`` and ``viewdat.testing``."""

    __slots__ = ("app", "_flights", "_forwards")

    def __init__(self, app: App) -> None:
        self.app = app
        #: In-flight event requests with an idempotency key, for single-flight (http.md §5).
        self._flights: dict[tuple[str, str], asyncio.Future[tuple[list[Op], bytes]]] = {}
        #: The last forward of each host and channel, while it runs: the next waits for it.
        self._forwards: dict[tuple[str, str], asyncio.Task[None]] = {}

    async def handle(self, request: Request) -> Response:
        """Serves one request: ``GET``/``HEAD`` load a view, ``POST`` sends an event."""
        rules = self.app._cors
        if rules is None:
            return await self._handle(request)
        origin = request.headers.get("origin")
        if origin is not None and origin not in rules.origins:
            origin = None
        if (
            origin is not None
            and request.method == "OPTIONS"
            and request.headers.get("access-control-request-method")
        ):
            # A preflight is answered before routing and authentication (http.md §9).
            return Response(204, rules.preflight(origin))
        response = await self._handle(request)
        rules.decorate(response.headers, origin)
        return response

    async def _handle(self, request: Request) -> Response:
        method = request.method
        loop = self.app._loop
        if loop is None or loop.is_closed():
            self.app._loop = asyncio.get_running_loop()
        label: str | None = None
        try:
            p = request.path
            base = self.app._sections_base
            if p.startswith(base) and (len(p) == len(base) or p[len(base)] == "/"):
                return await self._handle_sections(request, p[len(base) :])
            tb = self.app._themes_base
            if p.startswith(tb) and (len(p) == len(tb) or p[len(tb)] == "/"):
                return await self._handle_theme(request, p[len(tb) :])
            if p == self.app._preview_path:
                return await self._handle_preview(request)
            if self.app._remotes and p.startswith(self.app.base_path + "/_viewdat/remote/"):
                rm = _REMOTE_PUBLISH.fullmatch(p[len(self.app.base_path) :])
                remote = self.app._remotes.get(rm.group(1)) if rm else None
                if remote is not None:
                    return await self._remote_publish(request, remote)
            if p == self.app._stream_path and self.app._channel_routes:
                if method != "GET":
                    raise ViewdatError(
                        "method_not_allowed",
                        f"{method} is not allowed",
                        status=405,
                        headers={"Allow": "GET"},
                    )
                return await self.open_stream(request, UNSET)
            if method in ("GET", "HEAD"):
                progressive = method == "GET" and accepts_ndjson(request.headers.get("accept"))
                r = await self.run_view(request, UNSET, None, progressive)
                headers = dict(r.headers)
                if r.etag:
                    headers["ETag"] = r.etag
                if r.status == 304 or r.status == 204:
                    return Response(
                        r.status,
                        [*headers.items(), ("Viewdat-Protocol", PROTOCOL_VERSION)],
                    )
                if r.parts is not None:
                    return respond_progressive(
                        r,
                        headers,
                        request.headers.get("accept-encoding") if self.app.compress else None,
                        self.app.logger,
                    )
                return await self._respond(request, 200, r.body, headers, method == "HEAD")
            if method == "POST":
                body = _event_envelope(await self._read_json(request, "event requests"))
                label = _event_label(body)
                idempotency_key = request.headers.get("viewdat-idempotency-key") or None
                _, out = await self.run_event(request, body, UNSET, idempotency_key, None)
                return await self._respond(request, 200, out, _EVENT_HEADERS, False)
            err = ViewdatError("method_not_allowed", f"{method} is not allowed", status=405)
            return await self._respond(
                request,
                405,
                _error_body(err, self.app.dev),
                {"Allow": "GET, HEAD, POST", "Cache-Control": "no-store"},
                False,
            )
        except Exception as e:  # noqa: BLE001 - every failure becomes an error envelope
            return await self._error_response(request, e, method == "HEAD", label)

    async def _remote_publish(self, request: Request, remote: Remote) -> Response:
        """``POST /_viewdat/remote/{ns}/publish``: a platform's signed channel batch, published
        on ``ns/{channel}`` (sections §8.4)."""
        if request.method != "POST":
            raise ViewdatError(
                "method_not_allowed",
                f"{request.method} is not allowed",
                status=405,
                headers={"Allow": "POST"},
            )
        # Read within the body limit (413) before the signature is checked.
        body = await request.body(self.app.max_body_bytes)
        channel, ops = remote._receive_batch(request.headers.get("viewdat-signature"), body)
        await self.app.publish(channel, ops)
        return Response(204, [("Viewdat-Protocol", PROTOCOL_VERSION)])

    async def _read_json(self, request: Request, what: str) -> Any:
        """The JSON body of an event request or a preview: ``Viewdat-Protocol`` present (CSRF
        protection), ``application/json``, within ``max_body_bytes``."""
        if not request.headers.get("viewdat-protocol"):
            raise ViewdatError(
                "missing_protocol",
                f"{what} must send Viewdat-Protocol (CSRF protection)",
                status=400,
            )
        if not _JSON_CT.match(request.headers.get("content-type") or ""):
            raise ViewdatError(
                "unsupported_media_type", f"{what} must be application/json", status=415
            )
        cl = request.headers.get("content-length")
        if cl and cl.isdigit() and int(cl) > self.app.max_body_bytes:
            raise too_large(self.app.max_body_bytes)
        raw = await request.body(self.app.max_body_bytes)
        try:
            return _json.loads(raw)
        except _json.JSONDecodeError:
            raise ViewdatError(
                "invalid_request", "the request body is not JSON", status=400
            ) from None

    # ── Stream endpoint (streaming §2.2) ──────────────────────────────────

    def _admit_stream(self) -> None:
        """Refuses a new stream connection while shutting down or over capacity."""
        if self.app._closing:
            self.app._hub.m.refused += 1
            raise ViewdatError(
                "shutting_down",
                "this server is shutting down",
                status=503,
                headers={"Retry-After": "1"},
            )
        hub = self.app._hub_instance
        if hub is not None and len(hub) >= self.app.stream_options.max_connections:
            hub.m.refused += 1
            raise ViewdatError(
                "overloaded",
                "too many stream connections on this server",
                status=503,
                headers={"Retry-After": "5"},
            )

    async def _connect(
        self, request: Request, rel: str, user: Any
    ) -> tuple[str, tuple[Context, ExpandEnv, ClientInfo], dict[str, str]]:
        """Authenticates a stream connection and returns its identity, its
        context (what rendering needs, not the request that opened it), and its variant parts."""
        self._admit_stream()
        # Authentication runs before the response starts: a rejected request gets the usual
        # JSON error.
        ctx, env = await self.context(request, rel, {}, user)
        identity = ctx.identity  # the connection's owner
        client = ctx.client
        if not self.app._backend_started:
            start = getattr(self.app.backend, "start", None)
            if start is not None:
                await start()  # a shared backend must be reachable before it holds a connection
            self.app._backend_started = True
        # Authentication and the backend took time: the server may have started closing.
        self._admit_stream()
        ctx.request = request.detached()
        parts = {
            "locale": client.locale or "",
            "timezone": client.timezone or "",
            "platform": client.platform or "",
            "catalog": f"{client.catalog.name}@{client.catalog.version}",
            "user": identity,
        }
        return identity, (ctx, env, client), parts

    async def open_stream(self, request: Request, user: Any) -> Response:
        """``GET /_viewdat/stream``: authenticates, then opens a connection with the channels of
        the request. Shared by ``handle`` and ``viewdat.testing``."""
        # A decoding query parser would turn %2C into a separator: read the raw parameter.
        channels = parse_channels(raw_query_param(request.query_string, "channels"))
        if channels is None:
            raise ViewdatError(
                "invalid_request",
                "the channels parameter isn't valid percent-encoding",
                status=400,
            )
        identity, context, parts = await self._connect(request, "/_viewdat/stream", user)
        opts = self.app.stream_options
        gzip = (self.app.compress if opts.compress is None else opts.compress) and accepts_gzip(
            request.headers.get("accept-encoding")
        )
        hub = self.app._hub
        conn, writer = hub.open(
            user=identity,
            context=context,
            parts=parts,
            channels=channels,
            last_event_id=parse_last_event_id(request.headers.get("last-event-id")),
            gzip=bool(gzip),
        )
        headers = [
            ("Content-Type", "text/event-stream"),
            ("Cache-Control", "no-store"),
            ("Viewdat-Protocol", PROTOCOL_VERSION),
            # Proxies like nginx would otherwise hold messages back.
            ("X-Accel-Buffering", "no"),
        ]
        if writer.compressed:
            headers.append(("Content-Encoding", "gzip"))
        return Response(
            200,
            headers,
            stream=writer.chunks(),
            close=lambda: hub.close(conn),
            set_abort_handler=writer.set_abort_handler,
        )

    # ── Section manifest and preview (sections §6.2) ───────────────────────

    async def _handle_sections(self, request: Request, rest: str) -> Response:
        """The checks come in the order of sections §6.2, and the first that fails answers."""
        cfg = self.app._authorize_preview
        if cfg is None:
            raise ViewdatError("not_found", f"no view at {request.path}", status=404)
        name: str | None = None
        if rest:
            parts = rest.split("/")
            if len(parts) != 3 or parts[0] or parts[2] != "preview" or not parts[1]:
                raise ViewdatError("not_found", f"no view at {request.path}", status=404)
            try:
                name = decode_component(parts[1])
            except ValueError:
                name = parts[1]  # not a section: answered 404 below
        ctx, env = await self._section_gate(
            request, "POST" if name is not None else "GET", "/_viewdat/sections"
        )
        if name is None:
            return await self._respond(
                request,
                200,
                _json.dumps(self.app.sections_manifest(), sort_keys=True),
                _JSON_HEADERS,
                False,
                "application/json",
            )
        body = await self._read_json(request, "previews")
        if not isinstance(body, dict) or (
            "params" in body and not isinstance(body["params"], dict)
        ):
            raise ViewdatError("invalid_request", "expected { params? }", status=400)
        section = self.app._sections.get(name)
        if section is None:
            raise ViewdatError("not_found", f'no section "{name}"', status=404)
        params = body.get("params") or {}
        if section.parse is not None:
            try:
                section.parse(params)
            except ValueError as e:
                raise ViewdatError("invalid_params", str(e), status=400) from None
        # The reference has no id, so nothing is stamped; a preview never seals.
        node = await expand_one({"section": name, "params": params}, env, None, 1)
        out = self._encoder(ctx.client, None, None, preview=True).node(node)
        if out is None:
            raise ViewdatError(
                "upgrade_required",
                f'section "{name}" is not available at the client\'s catalog version',
                status=426,
            )
        return await self._respond(
            request, 200, dumps({"node": out}), _JSON_HEADERS, False, "application/json"
        )

    async def _section_gate(
        self, request: Request, allow: str, rel: str, src: bool | None = None
    ) -> tuple[Context, ExpandEnv]:
        """The checks of sections §6.2 up to the envelope: the method, authentication, and
        ``authorize``. Returns the request's context."""
        cfg = self.app._authorize_preview
        assert cfg is not None
        if request.method != allow:
            raise ViewdatError(
                "method_not_allowed",
                f"{request.method} is not allowed",
                status=405,
                headers={"Allow": allow},
            )
        ctx, env = await self.context(request, rel, {}, UNSET, src)
        try:
            if self.app._threaded and not is_async(cfg):
                ok = await in_thread(cfg, ctx)
            else:
                ok = cfg(ctx)
            if inspect.isawaitable(ok):
                ok = await ok
        except ViewdatError:
            raise
        except Exception as e:  # noqa: BLE001 - a failing authorize is not an allow
            raise ViewdatError("internal", f"sections authorize raised: {e}", status=500) from e
        if not ok:
            raise ViewdatError("forbidden", "not allowed to use the section endpoints", status=403)
        return ctx, env

    async def _handle_preview(self, request: Request) -> Response:
        """``POST /_viewdat/preview``: a whole source document, expanded (sections §6.3)."""
        if self.app._authorize_preview is None:
            raise ViewdatError("not_found", f"no view at {request.path}", status=404)
        ctx, env = await self._section_gate(request, "POST", "/_viewdat/preview", True)
        body = await self._read_json(request, "previews")
        doc: Any = body.get("document") if isinstance(body, dict) and len(body) == 1 else None
        root = doc.get("root", False) if isinstance(doc, dict) else False
        path = doc.get("path") if isinstance(doc, dict) else None
        if (
            not (
                root is None
                or isinstance(root, dict)
                and (isinstance(root.get("type"), str) or isinstance(root.get("section"), str))
            )
            or not isinstance(path, str)
            or not path.startswith("/")
        ):
            raise ViewdatError(
                "invalid_request", "expected { document: <source document> }", status=400
            )
        expanded = await expand_document(doc, env)
        out = self._encoder(ctx.client, None, preview=True, src=True).document(expanded)
        return await self._respond(
            request, 200, dumps({"document": out}), _JSON_HEADERS, False, "application/json"
        )

    async def _handle_theme(self, request: Request, rest: str) -> Response:
        """``GET /_viewdat/themes/{id}``: public and immutable (http.md §10)."""
        fn = self.app._theme_resolver
        if fn is None:
            raise ViewdatError("not_found", f"no view at {request.path}", status=404)
        if request.method not in ("GET", "HEAD"):
            raise ViewdatError(
                "method_not_allowed",
                f"{request.method} is not allowed",
                status=405,
                headers={"Allow": "GET, HEAD"},
            )
        parts = rest.split("/")
        if len(parts) != 2 or parts[0] or not parts[1]:
            raise ViewdatError("not_found", f"no view at {request.path}", status=404)
        try:
            tid = decode_component(parts[1])
        except ValueError:
            tid = ""
        if not _THEME_ID.fullmatch(tid):
            raise ViewdatError("unknown_theme", "no such theme", status=404)
        info = self.app.info
        ctx = Context(
            request,
            "/_viewdat/themes",
            {},
            None,
            ClientInfo("1.0", CatalogRef(info.name, info.version), _info=info),
            self.app.mode,
            self.app.identity_of,
        )
        if self.app._threaded and not is_async(fn):
            theme = await in_thread(fn, ctx, tid)
        else:
            theme = fn(ctx, tid)
        if inspect.isawaitable(theme):
            theme = await theme
        if theme is None:
            raise ViewdatError("unknown_theme", "no such theme", status=404)
        if isinstance(theme, pydantic.BaseModel):
            theme = theme.model_dump(mode="json", exclude_none=True)
        theme = {k: v for k, v in theme.items() if v}
        if self.app.dev:
            _check_theme(self.app.info, theme)
        body = dumps(theme)
        etag = etag_of(body)
        headers = {**_THEME_HEADERS, "ETag": etag}
        if matches_etag(request.headers.get("if-none-match"), etag):
            return Response(304, [*headers.items(), ("Viewdat-Protocol", PROTOCOL_VERSION)])
        return await self._respond(
            request, 200, body, headers, request.method == "HEAD", "application/json"
        )

    async def _respond(
        self,
        request: Request,
        status: int,
        body: bytes,
        headers: Mapping[str, str],
        head: bool,
        content_type: str = CONTENT_TYPE,
    ) -> Response:
        h = [
            (k, v)
            for k, v in headers.items()
            if k.lower() not in ("content-type", "viewdat-protocol")
        ]
        h.append(("Content-Type", content_type))
        h.append(("Viewdat-Protocol", PROTOCOL_VERSION))
        if head:
            return Response(status, h)
        if self.app.compress and len(body) > COMPRESS_THRESHOLD:
            enc = pick_encoding(request.headers.get("accept-encoding"), len(body))
            if enc:
                h.append(("Content-Encoding", enc))
                return Response(status, h, await compress_body(body, enc))
        return Response(status, h, body)

    def failure(self, request: Request, e: Exception, label: str | None = None) -> ViewdatError:
        """The ``ViewdatError`` for a failure of any kind, logged when it is a 5xx."""
        err = e if isinstance(e, ViewdatError) else ViewdatError("internal", str(e), status=500)
        if err.status >= 500:
            where = f"{request.method} {request.path}" + (f" ({label})" if label else "")
            self.app.logger.error(
                f"{where}: {err.code}: {err.message}",
                exc_info=e if err is not e else (e.__cause__ or None),
            )
        return err

    async def _error_response(
        self, request: Request, e: Exception, head: bool, label: str | None = None
    ) -> Response:
        err = self.failure(request, e, label)
        headers = {"Cache-Control": "no-store", **(err.headers or {})}
        return await self._respond(
            request, err.status, _error_body(err, self.app.dev), headers, head
        )

    # ── Pipelines (shared by HTTP and viewdat.testing) ─────────────────────

    def rel_path(self, path: str) -> str:
        if not self.app.base_path:
            return path or "/"
        if path == self.app.base_path:
            return "/"
        if path.startswith(self.app.base_path + "/"):
            return path[len(self.app.base_path) :]
        raise ViewdatError("not_found", f"{path} is outside {self.app.base_path}", status=404)

    def _should_validate(self, force: bool | None) -> bool:
        if force:
            return True
        v = self.app.validate_output
        if v is None:
            return self.app.dev
        if isinstance(v, bool):
            return v
        return random.random() < v

    async def context(
        self,
        request: Request,
        rel: str,
        params: dict[str, str],
        user: Any,
        src: bool | None = None,
    ) -> tuple[Context, ExpandEnv]:
        client = parse_client(request.headers, self.app.info)
        if user is UNSET:
            auth = self.app._auth
            if auth is None:
                user = None
            else:
                if self.app._threaded and self.app._auth_sync:
                    user = await in_thread(auth, request)
                else:
                    user = auth(request)
                if inspect.isawaitable(user):
                    user = await user
        qs = request.query_string
        ctx = Context(
            request,
            rel + f"?{qs}" if qs else rel,
            params,
            user,
            client,
            self.app.mode,
            self.app.identity_of,
        )
        env = ExpandEnv(
            self.app._sections,
            self.app.dev,
            self.app.logger,
            ctx._copy,
            self.app._threaded,
            defer=DeferEnv(self.app.defer_timeout),
            src=self.app.dev if src is None else src,
        )
        ctx._env = env
        if self.app._remotes:
            # What remote sections add to the response (sections §8.1).
            ctx._remote_sink = RemoteSink()
            env.claim = self._claims(ctx._remote_sink)
        return ctx, env

    def _claims(self, sink: RemoteSink) -> Callable[[Any, bool], Callable[[], None]]:
        """The part of an expansion's env that keeps the remote ids of one response apart."""
        return lambda out, check: claim_ids(out, sink.ids, self.app._remotes, check)

    def _encoder(
        self,
        client: ClientInfo,
        validate: bool | None,
        path: str | None = None,
        *,
        preview: bool = False,
        src: bool | None = None,
    ) -> Encoder:
        """An encoder for one response to ``client``. ``path`` is the view path seals
        are bound to (a document uses its own); a preview never seals."""
        return Encoder(
            self.app.info,
            version=client.catalog.version,
            mode=self.app.mode,
            validate=self._should_validate(validate),
            logger=self.app.logger,
            sealing=None if preview else Sealing(self.app._keys, path),
            src=src,
        )

    async def run_view(
        self, request: Request, user: Any, validate: bool | None, progressive: bool = False
    ) -> ViewOut:
        """Loads the view of a request (http.md §3). Shared by ``handle`` and
        ``viewdat.testing``: ``user`` bypasses the auth hook, ``validate`` forces output
        validation."""
        rel = self.rel_path(request.path)
        m = self.app._views.match(rel)
        if m is None:
            raise ViewdatError("not_found", f"no view at {rel}", status=404)
        d, params = m
        ctx, env = await self.context(request, rel, params, user)
        client = ctx.client
        vary, cc = cache_headers(d.varies, d.cache)
        headers = {"Vary": vary, "Cache-Control": cc}
        inm = request.headers.get("if-none-match")

        version_tag = None
        if d.version is not None:
            if self.app._threaded and d.sync_etag:
                v = await maybe(await in_thread(d.call_version, d.version, ctx))
            else:
                v = await maybe(d.call_version(d.version, ctx))
            if v is not None:
                variant = [
                    client.locale
                    if k == "locale"
                    else client.timezone
                    if k == "timezone"
                    else client.platform
                    if k == "platform"
                    else client.catalog.version
                    if k == "catalog"
                    else ctx.identity  # lazily: only a user-varying ETag needs it
                    for k in (d.varies if d.varies is not None else DIMENSIONS)
                ]
                version_tag = etag_of(
                    _json.dumps(
                        [self.app.build_id or "", str(v), client.protocol, ctx.path, variant]
                    )
                )
                if matches_etag(inm, version_tag):
                    return ViewOut(304, version_tag, headers)

        sink = ctx._remote_sink
        # Development: a view that declares ``varies`` is checked against what it reads.
        rctx = probe(ctx) if self.app.dev and d.varies is not None else ctx
        if self.app._threaded and d.sync:
            result = await maybe(await in_thread(d.call, d.fn, rctx))
        else:
            result = await maybe(d.call(d.fn, rctx))
        if rctx is not ctx:
            check(rctx, d.varies, f'view "{rel}"')  # type: ignore[arg-type]

        def final() -> dict[str, str]:
            """The headers once the remote sections have rendered: no more shareable than what
            they loaded (sections §8.1)."""
            if sink is None or not sink.used:
                return headers
            v: list[Dimension] | None = (
                list(dict.fromkeys([*d.varies, *sink.varies])) if d.varies is not None else None
            )
            fv, fc = cache_headers(v, merged_cache(d.cache, sink))
            return {"Vary": fv, "Cache-Control": fc}

        if result is None:
            return _empty_view(version_tag, inm, final())
        source = as_source_document(result)
        if not source.get("path"):
            source["path"] = ctx.path
        if progressive:
            out = await render_progressive(
                source,
                env,
                encoder=lambda path: self._encoder(client, validate, path),
                logger=self.app.logger,
                defer_timeout=self.app.defer_timeout,
                version_tag=version_tag,
                sink=sink,
            )
            if out.parts is not None:
                out.headers = final()
                return out
            document = out.document  # nothing deferred: plain JSON, with its content-hash ETag
            assert document is not None
        else:
            expanded = await expand_document(source, env)
            document = self._encoder(client, validate).document(with_sink(expanded, sink))
        headers = final()
        if (
            document["root"] is None
            and document.keys() == _EMPTY_KEYS
            and (document["path"] == ctx.path)
        ):
            # An empty document with nothing else is the 204's long form (http.md §3.2).
            return _empty_view(version_tag, inm, headers)
        body = dumps(document)
        etag = version_tag or etag_of(body)
        if version_tag is None and matches_etag(inm, etag):
            return ViewOut(304, etag, headers)
        return ViewOut(200, etag, headers, document, body)

    async def run_event(
        self,
        request: Request,
        req: Mapping[str, Any],
        user: Any,
        idempotency_key: str | None,
        validate: bool | None,
    ) -> tuple[list[Op], bytes]:
        """Runs an event request's handler (http.md §4). Shared by ``handle`` and
        ``viewdat.testing``. Returns the encoded ops and the response body."""
        rel = self.rel_path(request.path)
        name = req["event"]
        if self.app._remotes:
            # A remote's event (``ns/event``) goes to its platform, after the visitor is
            # authenticated (sections §8.3).
            slash = name.find("/")
            remote = self.app._remotes.get(name[:slash]) if slash > 0 else None
            if remote is not None:
                rctx, _ = await self.context(request, rel, {}, user)
                encoder = self._encoder(rctx.client, validate)
                try:
                    forwarded = encoder.ops(await remote._forward(rctx, req, idempotency_key))
                except ViewdatError as e:
                    if not e.ops:
                        raise
                    raise ViewdatError(
                        e.code,
                        e.message,
                        status=e.status,
                        ops=encoder.ops(e.ops),
                        headers=e.headers,
                    ) from e
                return forwarded, dumps({"ops": forwarded})
        route: tuple[EventDef, dict[str, str]] | None = None
        scoped = self.app._path_events.get(name)
        if scoped is not None:
            route = scoped.match(rel)
        if route is None:
            g = self.app._global_events.get(name)
            if g is not None:
                route = (g, {})
        if route is None:
            raise ViewdatError(
                "unknown_event", f'no handler for event "{name}" at {rel}', status=400
            )
        d, params = route
        ctx, env = await self.context(request, rel, params, user)
        # After authentication (in ``_context``). A ``sealed`` sent to a handler that isn't sealed
        # is a misconfiguration (``seal=True`` on the action, no ``sealed`` on the handler).
        if not d.sealed and req.get("sealed") is not None:
            raise ViewdatError(
                "invalid_seal",
                f'the event "{name}" carries a sealed, but its handler is not registered sealed',
                status=400,
            )
        sealed_args = None
        if d.sealed:
            assert self.app._keys is not None
            sealed_args = open_request(self.app._keys, req.get("sealed"), name, rel)
        args = None
        if d.parse_args is not None:
            args = d.parse_args(sealed_args if sealed_args is not None else req.get("args") or {})
        ctx.event = name
        ctx.state = d.parse_state(req.get("state") or {})
        sid = req.get("sectionId")
        if sid is not None:
            ctx.section_id = sid
        if idempotency_key:
            ctx.idempotency_key = idempotency_key

        async def finish(lst: Sequence[Any]) -> list[Op]:
            expanded = with_sink_ops(await expand_ops(lst, env), ctx._remote_sink)
            return self._encoder(ctx.client, validate, rel).ops(expanded)

        async def execute() -> tuple[list[Op], bytes]:
            dedupe = self.app.dedupe
            thread = self.app._threaded and self.app._dedupe_sync
            if dedupe is not None and idempotency_key:
                if thread:
                    cached = await maybe(await in_thread(dedupe.get, idempotency_key, ctx))
                else:
                    cached = await maybe(dedupe.get(idempotency_key, ctx))
                if cached is not None:
                    raw = cached.encode() if isinstance(cached, str) else bytes(cached)
                    return _json.loads(raw)["ops"], raw
            try:
                extra = () if d.parse_args is None else (args,)
                if self.app._threaded and d.sync:
                    result = await maybe(await in_thread(d.fn, ctx, *extra))
                else:
                    result = await maybe(d.fn(ctx, *extra))
            except ViewdatError as e:
                # Encode recovery ops on an error in this client's context too.
                # Never change e: an app may raise the same error for every client.
                if not e.ops:
                    raise
                raise ViewdatError(
                    e.code,
                    e.message,
                    status=e.status,
                    ops=await finish(e.ops),
                    headers=e.headers,
                ) from e
            if not isinstance(result, (list, tuple)):
                raise ViewdatError(
                    "internal", f'event "{name}" must return a list of ops', status=500
                )
            ops = await finish(result)
            body = dumps({"ops": ops})
            if dedupe is not None and idempotency_key:
                try:
                    if thread:
                        await maybe(await in_thread(dedupe.set, idempotency_key, ctx, body))
                    else:
                        await maybe(dedupe.set(idempotency_key, ctx, body))
                except Exception as e:  # noqa: BLE001
                    # The event ran: failing it now would invite the user to run it again.
                    self.app.logger.error(f'dedupe.set failed for event "{name}"', exc_info=e)
            return ops, body

        if self.app.dedupe is None or not idempotency_key:
            return await execute()
        # Single-flight (http.md §5): a retry that arrives while the first attempt is running
        # waits for its result instead of running the handler again.
        key = (ctx.identity, idempotency_key)
        flight = self._flights.get(key)
        if flight is None:
            flight = self._flights[key] = asyncio.ensure_future(execute())
            flight.add_done_callback(lambda _: self._flights.pop(key, None))
        return await asyncio.shield(flight)

    # ── Channels (called by the stream hub) ────────────────────────────────

    async def authorize_channel(self, ctx: Context, channel: str) -> bool:
        for r in self.app._channel_routes:
            m = r.regex.match(channel)
            if m is None:
                continue
            c = ctx._copy(ctx.section_id)
            c.params = {k: m.group(i + 1) for i, k in enumerate(r.keys)}
            try:
                if self.app._threaded and r.sync:
                    v = await in_thread(r.call, r.fn, c)
                else:
                    v = r.call(r.fn, c)
                return bool(await maybe(v))
            except ViewdatError as e:
                if e.code == "not_found":  # a path parameter that didn't convert
                    return False
                raise
        return False

    async def render_for_connection(
        self, conn: Any, ops: list[Any], label: str
    ) -> tuple[list[Op], set[VariantKey]]:
        ctx, env, client = conn.context
        logger = PrefixedLogger(self.app.logger, label)
        # Every section this render expands (nested ones and ctx.section() calls included)
        # reports its `varies`.
        varies: set[VariantKey] = set()
        # Production rules for every subscriber: failures are removed, too-new output stripped
        # (streaming §2.2.2).
        renv = dataclasses.replace(
            env, lenient=True, logger=logger, track=varies.update, no_seal=True
        )
        base = ctx._copy(ctx.section_id)
        base._env = renv
        # A fresh sink per render: what this render's remote sections add goes to its own
        # subscribers.
        sink = base._remote_sink = RemoteSink() if self.app._remotes else None
        renv.ctx = base._copy
        if sink is not None:
            renv.claim = self._claims(sink)
        expanded = with_sink_ops(await expand_ops(ops, renv), sink)
        if sink is not None:
            # The platform's answers say what they vary on; one it forbids storing is rendered
            # per subscriber (sections §8.1), guests too: the platform may tell visitors apart
            # that have no user here.
            varies.update(sink.varies)
            if sink.personal:
                varies.update(("user", "guest"))
        enc = Encoder(
            self.app.info,
            version=client.catalog.version,
            mode="production",
            validate=self._should_validate(None),
            logger=logger,
        )
        return enc.ops(expanded), varies

    def forward_batch(
        self, channel: str, ops: Sequence[Any], targets: Sequence[ForwardTarget]
    ) -> list[asyncio.Task[None]]:
        """Posts a published batch, signed, to each host that shows this app's views as remote
        sections (sections §8.4): expanded once with a context that has no user, encoded for this
        app's own catalog version. A host gets a channel's batches one at a time, in the order
        they were published; the time a batch waits counts toward its timeout. The tasks never
        fail: the publish itself has already happened, so a failure (here or at a host) is
        logged."""
        encoded = asyncio.ensure_future(self._encode_forward(channel, ops))
        now = asyncio.get_running_loop().time()
        tasks: list[asyncio.Task[None]] = []
        for t in targets:
            key = (t.url, channel)
            task = asyncio.ensure_future(
                self._post_batch(channel, encoded, t, now + t.timeout, self._forwards.get(key))
            )
            self._forwards[key] = task

            def done(task: asyncio.Task[None], key: tuple[str, str] = key) -> None:
                if self._forwards.get(key) is task:
                    del self._forwards[key]

            task.add_done_callback(done)
            tasks.append(task)
        return tasks

    async def _encode_forward(self, channel: str, ops: Sequence[Any]) -> list[Op] | None:
        try:
            request = Request("GET", self.app.base_path + "/")
            ctx, env = await self.context(request, "/", {}, None)
            renv = dataclasses.replace(env, lenient=True, no_seal=True)
            base = ctx._copy(None)
            base._env = renv
            renv.ctx = base._copy
            return Encoder(
                self.app.info,
                version=ctx.client.catalog.version,
                mode="production",
                logger=self.app.logger,
            ).ops(await expand_ops(ops, renv))
        except Exception as e:  # noqa: BLE001 - logged: publish() has already returned
            self.app.logger.error(f'forwarding a batch of "{channel}" failed', exc_info=e)
            return None

    async def _post_batch(
        self,
        channel: str,
        encoded: asyncio.Future[list[Op] | None],
        t: ForwardTarget,
        deadline: float,
        before: asyncio.Task[None] | None,
    ) -> None:
        """Posts an encoded batch to one host by ``deadline``, after the one ``before`` it."""
        try:
            if before is not None:
                await asyncio.wait((before,))
            ops = await asyncio.shield(encoded)
            if ops is None:
                return
            left = deadline - asyncio.get_running_loop().time()
            if left <= 0:
                raise TimeoutError("it waited too long behind the channel's earlier batches")
            path = t.path(channel) if t.path is not None else "/"
            body = dumps({"channel": channel, "ops": ops, "path": path})
            headers = {
                "Content-Type": "application/json",
                "Viewdat-Signature": sign_batch(body, t.key),
            }
            transport = t.transport or shared_transport()
            res = await send_request(transport, left, "POST", t.url, headers, body)
            if not 200 <= res.status < 300:
                self.app.logger.error(f'forwarding a batch of "{channel}" to {t.url}: {res.status}')
        except Exception as e:  # noqa: BLE001 - one host failing doesn't fail the others
            self.app.logger.error(
                f'forwarding a batch of "{channel}" to {t.url} failed', exc_info=e
            )


def _check_theme(info: CatalogInfo, theme: Mapping[str, Any]) -> None:
    """Development: a theme resource may only set groups and values the catalog declares (never
    ``breakpoint``: widths are client configuration), and load fonts from absolute ``https:``
    URLs (protocol §15.2)."""

    def bad(what: str) -> ViewdatError:
        return ViewdatError("invalid_output", f"invalid theme: {what}", status=500)

    for part in ("tokens", "dark"):
        for group, values in (theme.get(part) or {}).items():
            if group == "breakpoint":
                raise bad(f"{part}.breakpoint: breakpoint widths are client configuration")
            declared = info.tokens.get(group)
            if declared is None:
                raise bad(f"{part}.{group} is not a token group of the catalog")
            for value in values:
                if value not in declared:
                    raise bad(f'{part}.{group}.{value} is not a value of the "{group}" group')
    for name, font in (theme.get("fonts") or {}).items():
        for weight, url in ((font or {}).get("files") or {}).items():
            u = urlsplit(url) if isinstance(url, str) else None
            if u is None or u.scheme != "https" or not u.netloc:
                raise bad(f"fonts.{name}.files.{weight} must be an absolute https: URL")


def _event_label(body: Mapping[str, Any]) -> str:
    label = f'event "{body["event"]}"'
    if "sectionId" in body:
        label += f' section "{body["sectionId"]}"'
    return label


def _event_envelope(b: Any) -> dict[str, Any]:
    if (
        not isinstance(b, dict)
        or not isinstance(b.get("event"), str)
        or not b["event"]
        or ("args" in b and not isinstance(b["args"], dict))
        or ("state" in b and not isinstance(b["state"], dict))
        or ("sectionId" in b and not isinstance(b["sectionId"], str))
        or ("sealed" in b and not isinstance(b["sealed"], str))
    ):
        raise ViewdatError(
            "invalid_request", "expected { event, args?, state?, sectionId?, sealed? }", status=400
        )
    return b


def _error_body(err: ViewdatError, dev: bool) -> bytes:
    # A 5xx message can carry internals (exception text, hosts, values), so production sends
    # only the code; the message is logged.
    error: dict[str, Any] = {"code": err.code}
    if dev or err.status < 500:
        error["message"] = err.message
    out: dict[str, Any] = {"error": error}
    if err.ops:
        try:
            out["ops"] = Encoder().ops(err.ops)  # canonical form (already encoded from events)
        except Exception:  # noqa: BLE001 - malformed recovery ops: send the error alone
            pass
    return dumps(out)
