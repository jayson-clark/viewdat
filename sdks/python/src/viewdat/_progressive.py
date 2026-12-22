"""Progressive documents (streaming §1): the document with placeholders first, then one NDJSON
line per deferred part as it completes."""

from __future__ import annotations

import asyncio
import dataclasses
import inspect
from collections import deque
from collections.abc import AsyncIterator, Callable, Mapping
from dataclasses import dataclass
from typing import Any

from ._encode import PROTOCOL_VERSION, Encoder
from ._errors import Logger, ViewdatError
from ._expand import (
    DeferEnv,
    ExpandEnv,
    close_unstarted,
    expand_defer_fallback,
    expand_document,
    inline_env,
    resolve_defer,
    stamp_node,
)
from ._http import NDJSON_CONTENT_TYPE, LineCompressor, dumps, pick_encoding
from ._nodes import find_node
from ._remote import RemoteSink, with_sink, with_sink_ops
from ._request import Response
from ._types import Node

#: Builds an encoder for one response; the argument is the view path seals are bound to
#: (``None``: a document uses its own).
EncoderFor = Callable[[str | None], Encoder]


@dataclass(slots=True)
class ViewOut:
    """The outcome of loading a view."""

    status: int
    etag: str
    headers: dict[str, str]
    document: dict[str, Any] | None = None
    #: The JSON body (a progressive response: the first line).
    body: bytes = b""
    #: Progressive responses: the remaining lines, in completion order.
    parts: AsyncIterator[bytes] | None = None
    cancel: Callable[[], None] | None = None


@dataclass(slots=True)
class _Part:
    task: asyncio.Future[bytes | None]
    line: bytes | None = None
    order: int | None = None
    on_done: Callable[[bytes | None], None] | None = None


class _Lines:
    """Lines in the order their parts settle; ends when every deferred part has settled."""

    __slots__ = ("_lines", "_remaining", "_waiter")

    def __init__(self, remaining: int) -> None:
        self._lines: deque[bytes] = deque()
        self._remaining = remaining
        self._waiter: asyncio.Future[None] | None = None

    def settle(self, line: bytes | None) -> None:
        self._remaining -= 1
        if line is not None:
            self._lines.append(line)
        w = self._waiter
        if w is not None:
            self._waiter = None
            if not w.done():
                w.set_result(None)

    async def iterate(self) -> AsyncIterator[bytes]:
        while True:
            if self._lines:
                yield self._lines.popleft()
                continue
            if self._remaining <= 0:
                return
            w = self._waiter = asyncio.get_running_loop().create_future()
            await w


def accepts_ndjson(accept: str | None) -> bool:
    """Whether an Accept header takes progressive documents (streaming §1.1)."""
    if not accept or "ndjson" not in accept:
        return False
    for part in accept.lower().split(","):
        t, *params = part.strip().split(";")
        if t.strip() != NDJSON_CONTENT_TYPE:
            continue
        for p in params:
            p = p.strip()
            if p.startswith("q="):
                try:
                    return float(p[2:]) > 0
                except ValueError:
                    return False
        return True
    return False


def deferred_ids(root: Mapping[str, Any], tasks: Mapping[str, Any]) -> list[str]:
    """Ids of ``tasks`` in document order: depth first, a node before its children, then its
    slots by name, then its fallback."""
    out: dict[str, None] = {}

    def walk(n: Mapping[str, Any]) -> None:
        nid = n.get("id")
        if nid is not None and nid in tasks:
            out[nid] = None
        for c in n.get("children") or ():
            walk(c)
        slots = n.get("slots")
        if slots:
            for k in sorted(slots):
                for c in slots[k]:
                    walk(c)
        fb = n.get("fallback")
        if fb:
            walk(fb)

    walk(root)
    return list(out)


async def render_progressive(
    source: dict[str, Any],
    env: ExpandEnv,
    *,
    encoder: EncoderFor,
    logger: Logger,
    defer_timeout: float,
    version_tag: str | None,
    sink: RemoteSink | None = None,
) -> ViewOut:
    """Expands a view for a progressive response: defers are collected and started as they're
    met, the document is encoded with their placeholders, and each part becomes one line as it
    completes. Without deferred parts the document is returned alone."""
    tasks: dict[str, _Part] = {}
    finished = [0]
    part_env = dataclasses.replace(env, defer=DeferEnv(defer_timeout))
    expanded = asyncio.Event()
    tree: Any = None

    def env_of(did: str) -> ExpandEnv:
        if (ids := env.ids) is None:
            return part_env

        async def placeholder() -> list[str]:
            await expanded.wait()
            return ids.within(find_node(tree, did)) if tree is not None else []

        return dataclasses.replace(part_env, ids=ids.over(placeholder))

    def cancel() -> None:
        for t in tasks.values():
            t.task.cancel()

    def collect(d: Mapping[str, Any], sid: str | None, depth: int) -> None:
        did = d["defer"]
        if did in tasks:
            raise ViewdatError("invalid_output", f'two defers have the id "{did}"', status=500)
        part = _Part(
            asyncio.ensure_future(
                _render_part(d, sid, depth, env_of(did), encoder, source["path"], logger, sink)
            )
        )
        tasks[did] = part

        def done(t: asyncio.Future[bytes | None]) -> None:
            if t.cancelled():
                close_unstarted(d)
                line = None
            else:
                e = t.exception()
                if e is not None:
                    logger.error(f'defer "{did}" failed', exc_info=e)
                line = None if e is not None else t.result()
            part.line = line
            part.order = finished[0]
            finished[0] += 1
            if part.on_done is not None:
                part.on_done(line)

        part.task.add_done_callback(done)

    penv = dataclasses.replace(env, defer=DeferEnv(defer_timeout, collect))
    try:
        doc = await expand_document(source, penv)
        tree = doc["root"]
        expanded.set()
        document = encoder(None).document(with_sink(doc, sink))
    except BaseException:
        cancel()
        raise
    # Deferred ids in document order; a part whose placeholder didn't make it into the output
    # is cancelled.
    root = document["root"]
    deferred = deferred_ids(root, tasks) if root is not None else []
    kept = set(deferred)
    for did, t in tasks.items():
        if did not in kept:
            t.task.cancel()
    if not deferred:
        return ViewOut(200, "", {}, document)
    lines = _Lines(len(deferred))
    done = sorted(
        (tasks[i] for i in deferred if tasks[i].order is not None),
        key=lambda t: t.order,  # type: ignore[arg-type,return-value]
    )
    for t in done:
        lines.settle(t.line)
    for i in deferred:
        t = tasks[i]
        if t.order is None:
            t.on_done = lines.settle
    document["deferred"] = deferred
    return ViewOut(
        200,
        version_tag or "",
        {},
        document,
        dumps(document) + b"\n",
        parts=lines.iterate(),
        cancel=cancel,
    )


async def _render_part(
    d: Mapping[str, Any],
    sid: str | None,
    depth: int,
    env: ExpandEnv,
    encoder: EncoderFor,
    path: str,
    logger: Logger,
    sink: RemoteSink | None = None,
) -> bytes | None:
    """One deferred part as an NDJSON line, its fallback's line if it fails, or ``None``: the id
    stays deferred (streaming §1.3)."""
    did = d["defer"]

    def line(node: Node) -> bytes:
        stamped = stamp_node(node, sid) if sid is not None else node
        # A remote section rendered in this part adds its state and channels after it (sections
        # §8.1).
        ops = encoder(path).ops(
            with_sink_ops([{"op": "replace", "id": did, "node": stamped}], sink)
        )
        if not ops:
            raise ViewdatError(
                "catalog_incompatible",
                f"defer \"{did}\": the rendered node isn't available at the client's catalog",
                status=500,
            )
        if env.ids is not None:
            env.ids.replaced()
        return dumps({"ops": ops}) + b"\n"

    try:
        r = await resolve_defer(d, depth, sid, env)
        if not isinstance(r, ViewdatError):
            return line(r)
        error: Exception = r
    except Exception as e:  # noqa: BLE001 - becomes the fallback or a deferred id
        error = e
    if env.ids is not None:
        env.ids.dropped()
    msg = error.message if isinstance(error, ViewdatError) else str(error)
    cause = error.__cause__ or error
    if d.get("fallback") is not None:
        logger.error(f"{msg}; using its fallback", exc_info=cause)
        try:
            if env.ids is not None:
                await env.ids.ready()
            fb = expand_defer_fallback(d, depth, sid, inline_env(env))
            if inspect.isawaitable(fb):
                fb = await fb
            if fb:
                return line(fb)
        except Exception as e:  # noqa: BLE001
            if env.ids is not None:
                env.ids.dropped()
            logger.error(
                f'defer "{did}": its fallback failed too; the id stays deferred', exc_info=e
            )
            return None
    logger.error(f"{msg}; the id stays deferred", exc_info=cause)
    return None


def respond(
    out: ViewOut, headers: Mapping[str, str], accept_encoding: str | None, logger: Logger
) -> Response:
    """The document line, then one line per deferred part as it completes (streaming §1)."""
    h = list(headers.items())
    h.append(("Content-Type", NDJSON_CONTENT_TYPE))
    h.append(("Viewdat-Protocol", PROTOCOL_VERSION))
    # The size isn't known up front, and the first line is rarely under the 1 KiB threshold:
    # compress whenever accepted.
    enc = pick_encoding(accept_encoding)
    if enc:
        h.append(("Content-Encoding", enc))
    parts = out.parts
    cancel = out.cancel
    assert parts is not None and cancel is not None
    first = out.body

    async def body() -> AsyncIterator[bytes]:
        z = LineCompressor(enc) if enc else None
        try:
            yield z.write(first) if z else first
            async for line in parts:
                yield z.write(line) if z else line
            if z:
                yield z.end()
        except Exception as e:  # noqa: BLE001 - the response has started
            logger.error("progressive response failed", exc_info=e)
        finally:
            cancel()

    return Response(200, h, stream=body(), close=cancel)
