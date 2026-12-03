"""The windowing helper for infinite lists (docs/guide/interactivity.md, long feeds)."""

from __future__ import annotations

from collections.abc import Callable

from . import ops
from ._types import Action, Op, Source


def feed_window(
    *,
    list_id: str,
    page: int,
    node: Source,
    max_pages: int,
    placeholder: Callable[[int], Source],
    end_reached: Action | None = None,
) -> list[Op]:
    """The ops that keep an infinite list bounded: append the page just loaded, swap the oldest
    real page for its placeholder (``if_exists``, so a page that is already gone is no error),
    and point the list's ``endReached`` at the next page. Page ids come from the page number,
    so the server remembers nothing::

        [*ops.set_state(...), *feed_window(list_id="feed", page=n, node=feed_page(n), max_pages=5,
                                      placeholder=placeholder, end_reached=more(n + 1))]

    ``node`` and ``placeholder(n)`` must carry the id of page ``n``. Loading page ``n`` swaps
    page ``n - max_pages`` for ``placeholder(n - max_pages)``, whose ``on_appear`` loads it back.
    ``end_reached`` is the list's next ``endReached`` action; ``None`` (no more
    pages) removes the handler."""
    out = [ops.insert(list_id, node)]
    if page - max_pages >= 0:
        out.append(ops.replace(placeholder(page - max_pages), if_exists=True))
    out.append(ops.update(list_id, on={"endReached": end_reached}))
    return out
