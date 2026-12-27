"""The remote ids of a response (sections §8.2)."""

from __future__ import annotations

from collections.abc import Awaitable, Callable, Collection, Container, Sequence
from typing import Any, TypeGuard

from .._errors import Logger, quoted
from .._types import is_node
from .._walk import below, map_children
from .errors import failed


class RemoteIds:
    """The remote ids (``ns/...``) one response shows (sections §8.2): a client refuses a whole
    page, or an answer's ops, that has one twice."""

    __slots__ = ("_remotes", "_logger", "_shown", "_placeholder_ids", "_taken", "_placeholder")

    def __init__(
        self,
        remotes: Container[str],
        logger: Logger,
        shown: set[str] | None = None,
        placeholder: Callable[[], Awaitable[list[str]]] | None = None,
    ) -> None:
        self._remotes = remotes
        self._logger = logger
        self._shown: set[str] = set() if shown is None else shown
        #: For a deferred part: the ids of the placeholder it replaces, which it may use too.
        self._placeholder_ids: set[str] = set()
        #: The ids this document, answer, or part has taken.
        self._taken: set[str] = set()
        self._placeholder = placeholder

    def for_part(self, placeholder: Callable[[], Awaitable[list[str]]]) -> RemoteIds:
        """For the part of a progressive response that replaces a placeholder with the ids
        ``placeholder`` gives: it may use those too."""
        return RemoteIds(self._remotes, self._logger, self._shown, placeholder)

    async def ready(self) -> None:
        """Before a part takes ids: the document has taken its own, so what it shows never
        depends on how fast the part is."""
        if self._placeholder is not None:
            ids = await self._placeholder()
            self._placeholder = None
            self._placeholder_ids.update(ids)

    def replaced(self) -> None:
        """The part is sent: what only its placeholder showed is gone."""
        self._shown -= self._placeholder_ids - self._taken
        self._placeholder_ids.clear()

    def dropped(self) -> None:
        """What the part rendered isn't shown after all: its placeholder still is, or its
        fallback comes next."""
        self._release(set(self._taken))

    def _take(self, ids: Collection[str]) -> None:
        self._shown.update(ids)
        self._taken.update(ids)

    def _release(self, ids: set[str]) -> None:
        self._taken -= ids
        self._shown -= ids - self._placeholder_ids

    def is_remote(self, nid: Any) -> TypeGuard[str]:
        return isinstance(nid, str) and "/" in nid and nid.partition("/")[0] in self._remotes

    def _is_taken(self, nid: str) -> bool:
        return nid in self._shown and (nid in self._taken or nid not in self._placeholder_ids)

    def remote_ids_in(self, out: Any) -> list[str]:
        """The remote ids in ``out``. What a section reference or a defer in it shows isn't
        there yet."""
        if not is_node(out):
            return []
        ids = [out["id"]] if self.is_remote(out.get("id")) else []
        for c in below(out):
            ids += self.remote_ids_in(c)
        return ids

    def claim(self, out: Any) -> Callable[[], None]:
        """Takes the ids in the output of a section or a deferred part, which fails when one of
        them is shown already. Returns how to give them back, for output that isn't shown after
        all."""
        ids: set[str] = set()
        for nid in self.remote_ids_in(out):
            if nid in ids or self._is_taken(nid):
                raise failed(f'another remote section of this response already has the id "{nid}"')
            ids.add(nid)
        self._take(ids)
        return lambda: self._release(ids)

    def own(self, n: Any, name: str | None = None) -> Any:
        """Takes the ids in nodes the host wrote itself, with what ``ctx.section()`` or
        ``remote.view()`` returned among them. There is no fallback to show in place of an id that
        comes again, so that node goes without one. ``name``: the id a ``replace`` is for, which
        its node has to have."""
        if not is_node(n):
            return n
        nid = n.get("id")
        if name is not None and nid != name and self.is_remote(name if nid is None else nid):
            n = {**n, "id": name}
            nid = name
        if self.is_remote(nid):
            if self._is_taken(nid):
                self._logger.error(
                    f"two nodes of one response have the remote id {quoted(nid)}: the "
                    "second is sent without it"
                )
                n = {k: v for k, v in n.items() if k != "id"}
            else:
                self._take((nid,))
        return map_children(n, self.own)

    def own_ops(self, ops: Sequence[Any]) -> list[Any]:
        """``own`` for the ops of a batch, in their order: an id is free again once an op took
        away the node that had it."""
        # Of each id the batch puts in the page, the id around it, and the other way round.
        around: dict[str, str | None] = {}
        inside: dict[str | None, list[str]] = {}

        def put(nid: str, parent: str | None) -> None:
            around[nid] = parent
            inside.setdefault(parent, []).append(nid)

        def place(n: Any, parent: str | None) -> None:
            if not is_node(n):
                return
            if (nid := n.get("id")) is not None:
                put(nid, parent)
                parent = nid
            for c in below(n):
                place(c, parent)

        def gone(ids: list[str]) -> None:
            while ids:
                nid = ids.pop()
                lst = inside.pop(nid, ())
                around.pop(nid, None)
                self._release({nid})
                ids += [c for c in lst if c in around and around[c] == nid]

        out: list[Any] = []
        for o in ops:
            kind, target = o.get("op"), o.get("id")
            if kind == "insert":
                o = {**o, "nodes": [self.own(n) for n in o["nodes"]]}
                for n in o["nodes"]:
                    place(n, o.get("parent"))
            elif kind == "replace":
                parent = around.get(target) if target is not None else None
                if target is not None:
                    gone([target])
                node = self.own(o["node"], target)
                o = {**o, "node": node}
                if target is not None and is_node(node):
                    node = {**node, "id": target}
                place(node, parent)
            elif kind == "root":
                gone(list(around))
                if o.get("node") is not None:
                    o = {**o, "node": self.own(o["node"])}
                    place(o["node"], None)
            elif kind == "remove" and target is not None:
                gone([target])
            elif kind == "move" and target in around:
                put(target, o.get("parent"))
            out.append(o)
        return out
