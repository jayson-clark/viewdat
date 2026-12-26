"""The app: registration, publishing, and the server's lifecycle. ``App.handle`` is
framework-agnostic; ``App.asgi()`` adapts it to ASGI (FastAPI, Starlette, any ASGI server)."""

from __future__ import annotations

import asyncio
import concurrent.futures
import contextlib
import contextvars
import inspect
import os
import re
from collections.abc import AsyncIterator, Awaitable, Callable, Mapping, Sequence
from dataclasses import dataclass
from typing import Any, Literal, Protocol, overload

import pydantic

from ._catalog import CatalogInfo, load_catalog
from ._cors import Cors, _Rules
from ._errors import Logger, ViewdatError, default_logger, quoted
from ._expand import DEFAULT_DEFER_TIMEOUT, SectionDef, sealed_event
from ._http import dumps
from ._identity import IdentityError, default_identity
from ._nodes import to_ops
from ._pipeline import Pipeline
from ._plan import (
    UNSET,
    EventDef,
    ViewDef,
    adapter,
    hints,
    plan_event,
    plan_params,
    validate_json_strict,
    validation_message,
)
from ._publish import resolve_defers, warn_inline
from ._remote.forward import Forwarder
from ._request import Context, Request, Response
from ._routing import PARAM, Routes, path_keys, shape
from ._seal import SealKeys
from ._sse import valid_channel
from ._stream import StreamHub, StreamMetrics, StreamOptions
from ._tasks import is_async
from ._types import Dimension, Mode
from .channels import ChannelBackend, MemoryBackend
from .remote import DEFAULT_TIMEOUT, ForwardTarget, Remote, RemoteKey, Transport

_SECTION_NAME = re.compile(r"[a-z][A-Za-z0-9]*(\.[a-z][A-Za-z0-9]*)*")


class DedupeStore(Protocol):
    """Remembers event responses by ``Viewdat-Idempotency-Key`` so retried requests aren't applied
    twice (http.md §5). Scope keys by user: idempotency keys come from clients.
    Methods may be async."""

    def get(self, idempotency_key: str, ctx: Context) -> Any:
        """The response body remembered for this key, or ``None``."""
        ...

    def set(self, idempotency_key: str, ctx: Context, body: bytes) -> Any:
        """Remembers the response body for this key."""
        ...


def _env_mode() -> Mode | None:
    """``VIEWDAT_MODE``: ``development`` or ``production`` (surrounding whitespace trimmed,
    otherwise exact); empty or unset is ``None``; anything else raises ``ValueError``."""
    raw = os.environ.get("VIEWDAT_MODE", "").strip()
    if not raw:
        return None
    if raw == "development" or raw == "production":
        return raw
    raise ValueError(f'VIEWDAT_MODE must be "development" or "production", not {raw!r}')


@dataclass(slots=True)
class _ChannelRoute:
    pattern: str
    regex: re.Pattern[str]
    keys: tuple[str, ...]
    authorize: Callable[[Context], Any]
    #: Whether ``authorize`` runs in a worker thread.
    thread: bool


class Route:
    """The view at a path pattern and the events it receives (``app.route("/cart")``)::

    cart = app.route("/cart")

    @cart.view(varies=["user"])
    async def cart_view(ctx): ...

    @cart.event("cart.remove", state=CartState)
    async def remove(ctx, args: RemoveArgs): ...
    """

    __slots__ = ("_app", "pattern")

    def __init__(self, app: App, pattern: str) -> None:
        self._app = app
        self.pattern = pattern

    @overload
    def view[F: Callable[..., Any]](
        self,
        handler: F,
        *,
        version: Callable[..., Any] | None = None,
        varies: Sequence[Dimension] | None = None,
        cache: str | None = None,
    ) -> F: ...
    @overload
    def view[F: Callable[..., Any]](
        self,
        handler: None = None,
        *,
        version: Callable[..., Any] | None = None,
        varies: Sequence[Dimension] | None = None,
        cache: str | None = None,
    ) -> Callable[[F], F]: ...
    def view(
        self,
        handler: Callable[..., Any] | None = None,
        *,
        version: Callable[..., Any] | None = None,
        varies: Sequence[Dimension] | None = None,
        cache: str | None = None,
    ) -> Any:
        """Registers the view of this route, as ``@route.view``, ``@route.view(varies=...)``,
        or ``route.view(fn)``. The handler takes ``ctx`` and the path parameters it names, and
        returns a ``Document`` (or a dict with a ``root``); ``None`` makes it an empty view
        (``204``, http.md §3.2); raise ``ViewdatError("not_found", status=404)`` for a 404.

        ``version`` is a cheap version function with the same parameters; a match answers 304
        before rendering (http.md §3.1). ``varies`` says what the output depends on (http.md
        §7; default: everything, including the user; in development a render that reads
        something it doesn't declare fails with ``500 undeclared_varies``), and ``cache`` sets
        ``Cache-Control``."""

        def register(fn: Callable[..., Any]) -> Callable[..., Any]:
            self._app._add_view(self.pattern, fn, version, varies, cache)
            return fn

        return register(handler) if handler is not None else register

    def event[F: Callable[..., Any]](
        self, name: str, *, state: Any = UNSET, sealed: bool = False
    ) -> Callable[[F], F]:
        """Registers an event handler for the views matching this route::

            @cart.event("cart.remove", sealed=True, state=CartState)
            async def remove(ctx, args: RemoveArgs): ...

        The handler takes ``ctx``, then the validated args (any parameter name, typed by its
        annotation; unannotated, a dict), and returns a list of ops. The state keys the action
        sent are ``ctx.state``, validated against ``state`` (a pydantic model or any type
        pydantic validates; a dict without it).

        ``sealed=True`` accepts the event only with a genuine ``sealed`` made for its event and
        this path, which the action gets from ``server(..., seal=True)``, and runs with the
        sealed args: ``400 invalid_seal`` for anything else, then the usual args validation. It
        needs the app's ``seal_keys``."""

        def register(fn: F) -> F:
            self._app._add_event(self.pattern, name, fn, state, sealed)
            return fn

        return register


class App:
    """A Viewdat app::

        app = App(catalog="catalog.json", auth=lambda request: sessions.user(request))

        @app.route("/cart").view
        async def cart(ctx): ...

        fastapi_app.mount("/ui", app.asgi())     # or app.serve()

    ``catalog`` is a catalog.json path, its parsed JSON (generated modules export it as
    ``CATALOG``), or a ``CatalogInfo``. ``mode`` defaults to the ``VIEWDAT_MODE`` environment
    variable (``development`` or ``production``, surrounding whitespace trimmed; anything else
    raises); if that is unset or empty, to ``"production"``. The resolved mode is logged once
    (``INFO`` on the ``viewdat`` logger).

    ``auth`` is ``auth(request)``, sync or async, returning the user (or raising a
    ``ViewdatError``). ``identity`` maps that user to a stable string: the owner of stream
    connections, the ``user`` variant, and part of version ETags. Without it, the identity is
    ``user.id``, else ``user.sub`` (attribute or key), else the user itself when it is a string
    or integer. It is resolved where it is used: a user that can't be identified works until
    one of those needs it, which answers ``500 internal`` and logs a configuration error.

    ``sync_handlers`` says where non-async handlers, views, sections, version functions,
    channel authorizers, the ``auth`` hook, a remote's ``headers``, and a sync ``DedupeStore``
    run: ``"thread"`` (default) in a worker thread so blocking work doesn't stall the event loop,
    or ``"inline"`` on the event loop (fastest for functions that never block).
    Async functions always run on the loop.

    ``seal_keys`` (``[(kid, secret), ...]``): the first key seals ``seal=True``
    actions and every key opens ``sealed=True`` events (protocol §7.3.1); a secret is at
    least 32 bytes (UTF-8). ``cors=Cors(origins=[...])`` turns on the CORS helper (http.md §9).
    ``authorize_preview=authorize`` (a function of the request's ``ctx``, sync or async, returning a
    bool) serves the section manifest and previews (sections §6). All three are off by default.

    ``forward_publishes=[ForwardTarget(url=..., key=...)]``: on a platform whose views other
    servers show as remote sections (sections §8.4), every batch published on a channel a target
    takes is also posted, signed, to that host.
    """

    #: ``"thread"`` or ``"inline"``: where sync user functions run.
    sync_handlers: Literal["thread", "inline"]
    #: The catalog's version tables.
    info: CatalogInfo
    mode: Mode
    #: Whether the app runs in development mode.
    dev: bool
    #: The mount prefix of every view path (``""`` at the root).
    base_path: str
    logger: Logger
    #: ``True``/``False``, or a sample rate (``0.01``) for production. ``None``: development.
    validate_output: bool | float | None
    #: Event request bodies past this answer 413.
    max_body_bytes: int
    #: Whether responses are compressed (gzip, or brotli with ``viewdat[brotli]``).
    compress: bool
    dedupe: DedupeStore | None
    #: Mixed into version ETags, so a deploy invalidates them.
    build_id: str | None
    #: Default timeout of a ``defer`` render, in seconds (streaming §1.3).
    defer_timeout: float
    stream_options: StreamOptions

    def __init__(
        self,
        catalog: str | os.PathLike[str] | Mapping[str, Any] | CatalogInfo,
        *,
        mode: Mode | None = None,
        base_path: str = "",
        auth: Callable[[Request], Any] | None = None,
        logger: Logger | None = None,
        identity: Callable[[Any], str] | None = None,
        validate_output: bool | float | None = None,
        max_body_bytes: int = 1 << 20,
        compress: bool = True,
        dedupe: DedupeStore | None = None,
        build_id: str | None = None,
        sync_handlers: Literal["thread", "inline"] = "thread",
        defer_timeout: float = DEFAULT_DEFER_TIMEOUT,
        stream: StreamOptions | None = None,
        seal_keys: Sequence[tuple[str, str]] | None = None,
        cors: Cors | None = None,
        authorize_preview: Callable[[Context], Any] | None = None,
        forward_publishes: Sequence[ForwardTarget] | None = None,
    ) -> None:
        if sync_handlers not in ("thread", "inline"):
            raise ValueError(f'sync_handlers must be "thread" or "inline", not {sync_handlers!r}')
        self.sync_handlers = sync_handlers
        self._threaded = sync_handlers == "thread"
        self.info = load_catalog(catalog)
        source = "mode="
        if mode is None:
            mode = _env_mode()
            source = "VIEWDAT_MODE" if mode is not None else "default"
            if mode is None:
                mode = "production"
        elif mode not in ("development", "production"):
            raise ValueError(f'mode must be "development" or "production", not {mode!r}')
        self.mode = mode
        self.dev = mode == "development"
        self.base_path = base_path.rstrip("/")
        self.logger = logger if logger is not None else default_logger
        self.logger.info(f"{self.mode} mode ({source})")
        self.validate_output = validate_output
        self.max_body_bytes = max_body_bytes
        self.compress = compress
        self.dedupe = dedupe
        self.build_id = build_id
        self._keys = SealKeys(seal_keys) if seal_keys is not None else None
        self._cors: _Rules | None = cors._compile() if cors is not None else None
        if authorize_preview is not None and not callable(authorize_preview):
            raise ValueError("authorize_preview is the authorize(ctx) function")
        self._authorize_preview = authorize_preview
        self._sections_base = self.base_path + "/_viewdat/sections"
        self._themes_base = self.base_path + "/_viewdat/themes"
        self._preview_path = self.base_path + "/_viewdat/preview"
        self._theme_resolver: Callable[..., Any] | None = None
        self._stream_path = self.base_path + "/_viewdat/stream"
        self._auth = auth
        self._identity = identity
        #: Set by ``drain_streams()``: new stream connections are refused (503 shutting_down).
        self._closing = False
        #: Seconds the shutdown waits for batches that are being forwarded.
        self._shutdown_timeout = 10.0
        #: The event loop serving requests, for ``publish_threadsafe``.
        self._loop: asyncio.AbstractEventLoop | None = None
        self._views: Routes[ViewDef] = Routes()
        #: The shapes of the patterns with a view or an event: the one that matches a path owns its
        #: events (http.md §4).
        self._owners: Routes[str] = Routes()
        #: Per event name, its handlers by path, each with the shape of its pattern.
        self._path_events: dict[str, Routes[tuple[str, EventDef]]] = {}
        self._global_events: dict[str, EventDef] = {}
        self._sections: dict[str, SectionDef] = {}
        self.defer_timeout = defer_timeout
        self.stream_options = stream if stream is not None else StreamOptions()
        self._channel_routes: list[_ChannelRoute] = []
        self._hub_instance: StreamHub | None = None
        #: The context variables where the app was made, which are no request's.
        self._vars = contextvars.copy_context()
        self._backend_instance: ChannelBackend | None = None
        self._backend_started = False
        #: Platforms whose views this app shows as remote sections (sections §8), by namespace.
        self._remotes: dict[str, Remote] = {}
        self._pipeline = Pipeline(self)
        self._forwarder = Forwarder(
            forward_publishes or (), self._pipeline.encode_for_hosts, self.logger, self._vars
        )

    def identity_of(self, user: Any) -> str:
        """The identity of a user returned by the ``auth`` hook (see ``identity``): ``""`` for
        no user (anonymous; it matches only other anonymous requests). Raises
        ``IdentityError`` (``500 internal``) when the user can't be identified."""
        if user is None:
            return ""
        f = self._identity
        if f is None:
            return default_identity(user)
        v = f(user)
        if type(v) is not str or not v:
            raise IdentityError(
                "internal",
                f"identity() returned {v!r}, not a non-empty string",
                status=500,
            )
        return v

    def _in_thread(self, fn: Callable[..., Any]) -> bool:
        """Whether a function of the app runs in a worker thread (``sync_handlers``)."""
        return self._threaded and not is_async(fn)

    # ── Registration ──────────────────────────────────────────────────────

    def route(self, pattern: str) -> Route:
        """The view and events at a path pattern (``/p/:slug`` or ``/p/{slug}``): register
        them with ``@route.view`` and ``@route.event(name)``."""
        if not isinstance(pattern, str) or not pattern.startswith("/"):
            raise ValueError(f'route "{pattern}" must start with "/"')
        return Route(self, pattern)

    def _add_view(
        self,
        pattern: str,
        fn: Callable[..., Any],
        version: Callable[..., Any] | None,
        varies: Sequence[Dimension] | None,
        cache: str | None,
    ) -> None:
        if pattern in self._views:
            raise ValueError(f'view "{pattern}" is registered twice')
        keys, what = path_keys(pattern), f'view "{pattern}"'
        d = ViewDef(
            render=plan_params(fn, keys, what),
            version=plan_params(version, keys, f"{what} version") if version is not None else None,
            varies=list(varies) if varies is not None else None,
            cache=cache,
            render_thread=self._in_thread(fn),
            version_thread=version is not None and self._in_thread(version),
        )
        self._views.add(pattern, d)
        self._own(pattern)

    def _own(self, pattern: str) -> None:
        if pattern not in self._owners:
            self._owners.add(pattern, shape(pattern))

    def _plan(self, name: str, fn: Callable[..., Any], state: Any, sealed: bool) -> EventDef:
        if sealed and self._keys is None:
            raise ValueError(f'event "{name}" is sealed, but the app has no seal_keys')
        return plan_event(name, fn, state, thread=self._in_thread(fn), sealed=sealed)

    def _add_event(
        self, pattern: str, name: str, fn: Callable[..., Any], state: Any, sealed: bool
    ) -> None:
        d = self._plan(name, fn, state, sealed)
        routes = self._path_events.setdefault(name, Routes())
        if pattern in routes:
            raise ValueError(f'event "{name}" is registered twice for "{pattern}"')
        routes.add(pattern, (shape(pattern), d))
        self._own(pattern)

    def event[F: Callable[..., Any]](
        self, name: str, *, state: Any = UNSET, sealed: bool = False
    ) -> Callable[[F], F]:
        """Registers a global event, routed by name on any path: the events a section's output
        sends (``@app.event("recs.dismiss")``; the name must be namespaced). Handlers are the
        same as ``route.event``'s."""
        if "." not in name:
            raise ValueError(f'global event "{name}" must be namespaced (e.g. "recs.dismiss")')

        def register(fn: F) -> F:
            if name in self._global_events:
                raise ValueError(f'global event "{name}" is registered twice')
            self._global_events[name] = self._plan(name, fn, state, sealed)
            return fn

        return register

    def remote(
        self,
        ns: str,
        *,
        base_url: str,
        part: str,
        headers: Callable[[Context], Any] | None = None,
        publish_keys: Sequence[RemoteKey | tuple[str, str]] = (),
        timeout: float = DEFAULT_TIMEOUT,
        transport: Transport | None = None,
    ) -> Remote:
        """Registers another Viewdat server, the platform, whose views this app shows as remote
        sections (sections §8). Its ids, state keys, events, and channels go under ``ns/``;
        events named ``ns/...`` are forwarded to it, and batches it signs are published on
        ``ns/{channel}``. Show one of its views from a section's render::

            acme = app.remote("acme", base_url="https://menu.acme.com/ui", part="acme-menu")

            @app.section("menu")
            async def menu(ctx, params: MenuParams):
                return await acme.view(ctx, f"/menu/{params.store}")

        ``part`` is the catalog part the platform's catalog is (catalog-format §4): the platform
        gets the visitor's version of it. ``headers(ctx)`` (sync or async) adds headers to every
        request to the platform, typically a short-lived token for the visitor (sections §8.5).
        ``publish_keys`` (``[(kid, secret), ...]``) are the keys the platform signs forwarded
        batches with, under the same rule as ``seal_keys``; without them the publish endpoint
        refuses everything. ``timeout`` is in seconds; ``transport`` sends the requests (default:
        ``viewdat.remote.default_transport``, the standard library's ``urllib``)."""
        if ns in self._remotes:
            raise ValueError(f'remote "{ns}" is registered twice')
        r = Remote(
            ns,
            base_url=base_url,
            part=part,
            headers=headers,
            publish_keys=publish_keys,
            timeout=timeout,
            transport=transport,
            info=self.info,
            thread=headers is not None and self._in_thread(headers),
        )
        self._remotes[ns] = r
        return r

    def section[F: Callable[..., Any]](
        self,
        name: str,
        *,
        params: Any = UNSET,
        varies: Sequence[Dimension] | None = None,
        meta: Mapping[str, Any] | None = None,
    ) -> Callable[[F], F]:
        """Registers a section that references can name (spec/sections.md)::

            @app.section("cart.badge", varies=["catalog"])
            def badge(ctx, params: BadgeParams): ...

        The render function takes ``ctx`` and optionally the validated params (typed by
        ``params=`` or the parameter's annotation) and returns one node, or ``None`` to show
        nothing (not a failure: no fallback applies). ``varies`` says what
        the output depends on (default: everything; in development a render that reads
        something it doesn't declare fails with ``500 undeclared_varies``)."""
        if not _SECTION_NAME.fullmatch(name):
            raise ValueError(f'section name "{name}" must be camelCase or namespace.name')

        def register(fn: F) -> F:
            if name in self._sections:
                raise ValueError(f'section "{name}" is registered twice')
            ps = list(inspect.signature(fn).parameters.values())
            takes_params = len(ps) >= 2 and ps[1].kind not in (ps[1].VAR_KEYWORD,)
            tp = (
                params
                if params is not UNSET
                else (
                    hints(fn, [ps[1].name], f'section "{name}"').get(ps[1].name)
                    if takes_params
                    else None
                )
            )
            ad = adapter(tp)
            parse: Callable[[Any], Any] | None = None
            schema = None
            if ad is not None:

                def parse_params(v: Any, _ad: pydantic.TypeAdapter[Any] = ad) -> Any:
                    try:
                        return validate_json_strict(_ad, v)
                    except pydantic.ValidationError as e:
                        raise ValueError(validation_message(e)) from None

                parse = parse_params

                try:
                    schema = ad.json_schema()
                except Exception:
                    schema = None
            render_fn = fn if takes_params else (lambda ctx, _p, _f=fn: _f(ctx))
            self._sections[name] = SectionDef(
                render_fn,
                parse,
                list(varies) if varies is not None else None,
                dict(meta) if meta else None,
                schema,
                self._in_thread(fn),
            )
            return fn

        return register

    def themes[F: Callable[..., Any]](self, fn: F) -> F:
        """Registers the theme resolver (http.md §10), as ``@app.themes``::

            @app.themes
            def themes(ctx, id: str):
                return THEMES.get(id)      # a theme resource (protocol §15.2), or None: 404

        It runs for ``GET /_viewdat/themes/{id}`` with an anonymous ``ctx``, and its output may
        depend on nothing but ``id``: responses are cached forever by id. In development a
        theme the catalog doesn't declare, or one that sets ``breakpoint`` (breakpoint widths are
        client configuration), fails with ``500 invalid_output``."""
        if self._theme_resolver is not None:
            raise ValueError("the theme resolver is registered twice")
        self._theme_resolver = fn
        return fn

    def sections_manifest(self) -> dict[str, Any]:
        """The registered sections as JSON, for editors (sections §6.1): ``{"sections": {name:
        {"params": JSON Schema, "meta"?: {...}}}}``. A section without params has ``{"type":
        "object"}``. ``python -m viewdat sections export`` prints the text the endpoint serves."""
        out: dict[str, Any] = {}
        for name, s in self._sections.items():
            entry: dict[str, Any] = {"params": s.params_schema or {"type": "object"}}
            if s.meta:
                entry["meta"] = s.meta
            out[name] = entry
        return {"sections": out}

    # ── Channels (streaming §2) ─────────────────────────────────────────────

    def channel[F: Callable[..., Any]](self, pattern: str) -> Callable[[F], F]:
        """Authorizes subscriptions to the channels matching ``pattern``: literal segments and
        ``:param`` (or ``{param}``) segments separated by ``/`` (``"order/:id"``), and optionally
        a last ``*`` segment matching the rest of the name, slashes included (``params["*"]``;
        ``"*"`` alone matches every channel)::

            @app.channel("order/:id")
            async def can_watch(ctx, id: str) -> bool: ...

        The function takes ``ctx`` (the stream request's context, with ``ctx.user``) and the
        pattern's parameters by name (or ``params`` for all of them), and returns a bool (sync
        or async). The first matching pattern decides; a channel no pattern matches, a function
        that raises (logged), and a name longer than 256 characters are all ``forbidden``.
        Registering a channel turns on the ``/_viewdat/stream`` endpoint."""
        if not isinstance(pattern, str) or not pattern:
            raise ValueError("channel pattern must be a non-empty string")

        def register(fn: F) -> F:
            if any(r.pattern == pattern for r in self._channel_routes):
                raise ValueError(f'channel "{pattern}" is registered twice')
            keys: list[str] = []
            parts: list[str] = []
            segs = pattern.split("/")
            for i, seg in enumerate(segs):
                m = PARAM.match(seg)
                if m:
                    keys.append(m.group(1) or m.group(2))
                    parts.append("([^/]+)")
                elif seg == "*" and i == len(segs) - 1:
                    keys.append("*")
                    parts.append("(.+)")
                else:
                    parts.append(re.escape(seg))
            self._channel_routes.append(
                _ChannelRoute(
                    pattern,
                    re.compile("^" + "/".join(parts) + "\\Z", re.S),
                    tuple(keys),
                    plan_params(fn, [k for k in keys if k != "*"], f'channel "{pattern}"'),
                    self._in_thread(fn),
                )
            )
            return fn

        return register

    @property
    def backend(self) -> ChannelBackend:
        """The channel backend (``StreamOptions.backend``, or an in-memory one)."""
        b = self._backend_instance
        if b is None:
            b = self._backend_instance = self.stream_options.backend or MemoryBackend()
        return b

    async def publish(self, channel: str, ops: Sequence[Any]) -> int:
        """Publishes a source batch to a channel and returns its seq (streaming §2.1.1). The
        batch may contain section references, which the server holding each subscriber's
        connection expands with that subscriber's context, once per variant. Defers are awaited
        here, since a published batch travels as JSON. Inline nodes go to every subscriber
        unchanged: in development the SDK warns about string props on them.

        With ``forward_publishes``, the batch is then posted to each target that takes the
        channel (sections §8.4), in the background: hosts that are slow to answer don't hold up
        ``publish``, and a failure is logged."""
        if not valid_channel(channel):
            raise TypeError("publish: the channel must be a string of 1 to 256 characters")
        if not isinstance(ops, (list, tuple)):
            raise TypeError(f"publish({quoted(channel)}): expected a list of ops")
        lst = await resolve_defers(self, to_ops(ops))
        for o in lst:
            if (ev := sealed_event(o)) is not None:
                raise ViewdatError(
                    "internal",
                    f'publish({quoted(channel)}): the action for event "{ev}" is sealed, but a '
                    "published batch has no view path to seal for (protocol §7.3.1)",
                    status=500,
                )
        if self.dev:
            warn_inline(self, channel, lst)
        seq = await self.backend.publish(channel, dumps(lst).decode())
        self._forwarder.forward(channel, lst)
        return seq

    def stream_metrics(self) -> StreamMetrics:
        """Stream tier counters for this instance (docs/guide/performance.md, Measuring)."""
        return self._hub.metrics() if self._hub_instance is not None else StreamMetrics()

    def publish_threadsafe(
        self, channel: str, ops: Sequence[Any]
    ) -> concurrent.futures.Future[int]:
        """``publish`` from another thread (a sync handler running under
        ``sync_handlers="thread"``, a worker, a callback): schedules it on the event loop
        serving this app and returns a ``concurrent.futures.Future`` of the seq. Call
        ``.result()`` on it to wait. Raises ``RuntimeError`` when called on that loop's own
        thread (``await app.publish(...)`` there) or before the app has served a request or
        entered ``lifespan()``."""
        loop = self._loop
        if loop is None or loop.is_closed():
            raise RuntimeError(
                "publish_threadsafe: the app has no running event loop yet (it is captured on "
                "the first request or in app.lifespan())"
            )
        try:
            running = asyncio.get_running_loop()
        except RuntimeError:
            running = None
        if running is loop:
            raise RuntimeError(
                "publish_threadsafe was called on the event loop's thread: "
                "use `await app.publish(...)`"
            )
        return asyncio.run_coroutine_threadsafe(self.publish(channel, ops), loop)

    def drain_streams(self) -> None:
        """Starts a graceful shutdown of the stream tier: every stream connection held by this
        instance is closed (clients reconnect elsewhere and replay), and new ones are refused
        with ``503 shutting_down`` and ``Retry-After: 1`` from now on.

        Safe to call from any thread and from a signal handler or ``uvicorn.Server.handle_exit``,
        including one that runs on the loop's own thread: while the event loop serving this app
        is running (recorded on the first request or in ``lifespan()``), the closing is
        scheduled on it with ``call_soon_threadsafe``, which also wakes a loop idle in
        ``select``. With no running loop it closes synchronously. It never raises."""
        self._closing = True
        hub = self._hub_instance
        if hub is None:
            return
        try:
            loop = self._loop
            if loop is not None and loop.is_running():
                try:
                    loop.call_soon_threadsafe(hub.close_all)
                    return
                except RuntimeError:  # the loop closed in between
                    pass
            hub.close_all()
        except Exception:  # a shutdown hook must not stop the shutdown
            self.logger.error("drain_streams: closing the stream connections failed", exc_info=True)

    def lifespan(self, _app: object = None) -> contextlib.AbstractAsyncContextManager[None]:
        """An async context manager for the server's lifespan: it records the event loop (for
        ``publish_threadsafe``) and starts the channel backend on entry, and closes streams
        and the backend on exit (also when the start failed), once the batches being forwarded to
        other hosts have been posted (at most 10 s, or ``serve``'s ``shutdown_timeout``). Pass it
        to FastAPI or Starlette, whose lifespan events don't reach mounted apps::

            api = FastAPI(lifespan=viewdat_app.lifespan)

        or nest it in your own lifespan (``async with viewdat_app.lifespan(): yield``). uvicorn
        waits for open responses before running lifespan shutdown, so also close streams when
        the shutdown signal arrives (``app.serve()`` does) or set ``timeout_graceful_shutdown``.

        An app can be started again after it has stopped, but not with a ``RedisBackend``, which
        is closed for good.
        """
        return self._lifespan()

    @contextlib.asynccontextmanager
    async def _lifespan(self) -> AsyncIterator[None]:
        self._loop = asyncio.get_running_loop()
        if self._closing:  # served before (a test suite that starts the server more than once)
            self._closing = False
            self._hub_instance = None
            self._backend_started = False
        backend = self.backend
        try:
            # A backend that holds connections (Redis) starts with the server and closes with it.
            start = getattr(backend, "start", None)
            if start is not None:
                await start()
                self._backend_started = True
            yield
        finally:
            self._closing = True
            if self._hub_instance is not None:
                self._hub_instance.close_all()  # already on the loop
            try:
                await self._forwarder.finish(self._shutdown_timeout)
            finally:
                aclose = getattr(backend, "aclose", None)
                if aclose is not None:
                    await aclose()

    def serve(
        self,
        *,
        host: str | None = None,
        port: int | None = None,
        asgi: Callable[..., Awaitable[None]] | None = None,
        log_level: str = "warning",
        shutdown_timeout: int = 10,
    ) -> None:
        """Serves the app with uvicorn (``pip install 'viewdat[serve]'``) until SIGINT or
        SIGTERM, and blocks until it has stopped.

        The host and port are the arguments, else the ``HOST`` and ``PORT`` environment
        variables, else ``127.0.0.1:8787``. On a signal, stream connections are
        closed first (clients reconnect elsewhere and replay), then the server stops, with
        ``shutdown_timeout`` seconds (default 10) as a backstop for responses still open, and as
        long again for batches still being forwarded.
        ``asgi`` is the application to serve when this app is mounted in a bigger one (the FastAPI
        app whose ``lifespan`` is ``app.lifespan``); by default, ``app.asgi()``."""
        try:
            import uvicorn
        except ImportError:
            raise RuntimeError("app.serve() needs uvicorn: pip install 'viewdat[serve]'") from None
        viewdat = self
        self._shutdown_timeout = shutdown_timeout

        class Server(uvicorn.Server):
            def handle_exit(self, sig: int, frame: Any) -> None:
                viewdat.drain_streams()
                super().handle_exit(sig, frame)

        config = uvicorn.Config(
            asgi if asgi is not None else self.asgi(),
            host=host or os.environ.get("HOST") or "127.0.0.1",
            port=port if port is not None else int(os.environ.get("PORT") or 8787),
            log_level=log_level,
            timeout_graceful_shutdown=shutdown_timeout,
        )
        Server(config).run()

    @property
    def _hub(self) -> StreamHub:
        h = self._hub_instance
        if h is None:
            h = self._hub_instance = StreamHub(
                backend=self.backend,
                logger=self.logger,
                dev=self.dev,
                sections=self._sections,
                render=self._pipeline.render_for_connection,
                authorize=lambda conn, ch: self._pipeline.authorize_channel(conn.context[0], ch),
                options=self.stream_options,
                context=self._vars,
            )
        return h

    # ── HTTP ──────────────────────────────────────────────────────────────

    def asgi(self) -> Callable[..., Awaitable[None]]:
        """An ASGI app: ``fastapi_app.mount("/ui", app.asgi())``, Starlette's
        ``Mount("/ui", app=app.asgi())``, or served directly (``uvicorn module:asgi_app``)."""
        from ._asgi import asgi_app

        return asgi_app(self)

    async def handle(self, request: Request) -> Response:
        """Serves one request: ``GET``/``HEAD`` load a view, ``POST`` sends an event."""
        return await self._pipeline.handle(request)


__all__ = ["App", "DedupeStore", "Route"]
