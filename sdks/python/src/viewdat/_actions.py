"""Action builders (protocol §7). Keyword arguments are snake_case and map to the wire's
camelCase (``concurrency_key`` → ``concurrencyKey``, ``on_error`` → ``onError``). ``None``
means "not set"; fields equal to their default are omitted by the encoder."""

from __future__ import annotations

from collections.abc import Iterable, Mapping, Sequence
from typing import Any, Literal

from ._types import Action, Concurrency, Op, Presentation, StateRef


def _with_once(out: Action, once: bool | None) -> Action:
    if once is not None:
        out["once"] = once
    return out


def server(
    event: str,
    *,
    args: Mapping[str, Any] | None = None,
    send: Literal["all", "none"] | Sequence[str] | None = None,
    pending: str | None = None,
    concurrency: Concurrency | None = None,
    concurrency_key: str | None = None,
    debounce: int | None = None,
    on_error: Action | None = None,
    optimistic: Iterable[Op] | None = None,
    section_id: str | None = None,
    seal: bool | None = None,
    once: bool | None = None,
) -> Action:
    """``{"do": "server", "event": ..., ...}`` (protocol §7.3). ``section_id`` is normally stamped
    by section expansion; set it only to override.

    ``seal=True`` makes the app send the action's ``args`` sealed (as ``sealed``, in place of
    ``args``; protocol §7.3.1), which a ``sealed=True`` event handler requires. It needs the
    app's ``seal_keys``. Sealed args are tamper-proof, not encrypted: the client can read them.
    They must be constants (no state references).

    ``optimistic`` lists ops (``replace``, ``update``, ``insert``, ``remove``, ``move``,
    ``root``, ``setState``) the client shows at dispatch, as a preview removed when the request
    settles (protocol §7.3.2). Section references aren't allowed in them."""
    out: Action = {"do": "server", "event": event}
    if seal:
        out["seal"] = True
    if args is not None:
        out["args"] = dict(args)
    if send is not None:
        out["send"] = send if isinstance(send, str) else list(send)
    if pending is not None:
        out["pending"] = pending
    if concurrency is not None:
        out["concurrency"] = concurrency
    if concurrency_key is not None:
        out["concurrencyKey"] = concurrency_key
    if debounce is not None:
        out["debounce"] = debounce
    if section_id is not None:
        out["sectionId"] = section_id
    if optimistic is not None:
        out["optimistic"] = list(optimistic)
    if on_error is not None:
        out["onError"] = on_error
    return _with_once(out, once)


def navigate(
    to: str | StateRef,
    *,
    replace: bool | StateRef | None = None,
    presentation: Presentation | None = None,
    once: bool | None = None,
) -> Action:
    """Opens an in-app path (protocol §7.2): ``replace`` replaces the current entry, and
    ``presentation`` asks for a modal or sheet. Absolute URLs are invalid; use ``open_url``."""
    out: Action = {"do": "navigate", "to": to}
    if replace is not None:
        out["replace"] = replace
    if presentation is not None:
        out["presentation"] = presentation
    return _with_once(out, once)


def back(*, once: bool | None = None) -> Action:
    """Goes back in the app's navigation, or dismisses a presented view."""
    return _with_once({"do": "back"}, once)


def open_url(url: str | StateRef, *, once: bool | None = None) -> Action:
    """Opens a URL outside the app, if the client's ``allowUrls`` allows it."""
    return _with_once({"do": "openUrl", "url": url}, once)


def set_state(values: Mapping[str, Any], *, once: bool | None = None) -> Action:
    """Merges into state; ``None`` deletes a key. Values may be references."""
    return _with_once({"do": "setState", "values": dict(values)}, once)


def toggle_state(key: str, *, once: bool | None = None) -> Action:
    """Flips a boolean state key (an unset key becomes ``True``)."""
    return _with_once({"do": "toggleState", "key": key}, once)


def apply(ops: Iterable[Op], *, once: bool | None = None) -> Action:
    """Applies ops locally, with no network (protocol §7.2)."""
    return _with_once({"do": "apply", "ops": list(ops)}, once)


def sequence(*actions: Action, once: bool | None = None) -> Action:
    """Runs actions in order: ``sequence(a, b, c)`` or ``sequence(a, b, once=True)``."""
    for a in actions:
        if not isinstance(a, Mapping):
            raise TypeError(
                f"sequence(a, b, ...) takes actions as arguments, not {type(a).__name__}: "
                "unpack a list with sequence(*actions)"
            )
    return _with_once({"do": "sequence", "actions": list(actions)}, once)


def refresh(
    *, keep: Sequence[str] | None = None, within: int | None = None, once: bool | None = None
) -> Action:
    """Reloads the view: ``keep`` names the state keys that keep their value, and ``within``
    (ms) spreads the refreshes of a broadcast."""
    out: Action = {"do": "refresh"}
    if keep is not None:
        out["keep"] = list(keep)
    if within is not None:
        out["within"] = within
    return _with_once(out, once)


def action(
    name: str, /, params: Mapping[str, Any] | None = None, *, once: bool | None = None
) -> Action:
    """An app action with untyped params: ``action("toast.show", {"text": "Saved"}, once=True)``.
    Params are an explicit dict (wire names, ``None`` values dropped), so a param can never
    collide with an option such as ``once``. Generated modules have typed builders
    (``toast_show(text=...)``)."""
    out: Action = {"do": name}
    if params:
        for k, v in params.items():
            if v is not None:
                out[k] = v
    return _with_once(out, once)
