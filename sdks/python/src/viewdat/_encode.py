"""Canonical encoding (protocol §1) with catalog-version checks (catalog-format §3)."""

from __future__ import annotations

import os
import re
from collections.abc import Mapping, Sequence
from typing import Any

from ._catalog import CatalogInfo, CompView, VersionView, load_catalog
from ._errors import Logger, ViewdatError, default_logger
from ._nodes import to_ops
from ._seal import Sealing, Unsealable
from ._types import Action, Mode, Node, Op, SrcMark

#: The version this server speaks: the `viewdat` of every document and the `Viewdat-Protocol` of
#: every response, whatever the client advertised (protocol §8).
PROTOCOL_VERSION = "1.0"
PROTOCOL_MAJOR = 1
BUILTIN_ACTIONS = frozenset(
    (
        "navigate",
        "back",
        "openUrl",
        "setState",
        "toggleState",
        "apply",
        "sequence",
        "refresh",
        "server",
    )
)

#: The ops a server action's ``optimistic`` may hold: those the client can take back (§7.3.2).
OPTIMISTIC_OPS = frozenset(("replace", "update", "insert", "remove", "move", "root", "setState"))


def sends_event(a: Any) -> bool:
    """Whether running ``a`` sends an event: a ``server`` action, or a sequence with one in it.
    A ``run`` op can't (protocol §6.9)."""
    if not isinstance(a, Mapping):
        return False
    if a.get("do") == "server":
        return True
    steps = a.get("actions") if a.get("do") == "sequence" else None
    return isinstance(steps, (list, tuple)) and any(sends_event(s) for s in steps)


#: A theme id (protocol §2).
_THEME_ID = re.compile(r"[A-Za-z0-9._@-]{1,128}")
#: The facts an ``$env`` reference may read, and the values ``eq`` may compare with (§4.4).
_ENV_DOMAINS: dict[str, frozenset[str] | type[bool] | None] = {
    "breakpoint": None,  # the catalog's breakpoint group
    "orientation": frozenset(("portrait", "landscape")),
    "colorScheme": frozenset(("light", "dark")),
    "reducedMotion": bool,
}

_MISSING: Any = object()
_SKIP: Any = object()


def _seg(s: Any) -> str:
    return f"{s[0]}[{s[1]}]" if type(s) is tuple else s


class Encoder:
    """Encodes source output into canonical wire form (protocol §1: defaults and empties
    omitted) and, given a catalog, checks it against the client's catalog version in the same
    single pass of dict lookups. One encoder handles one response.

    Too new (or unknown) for the client:

    - a component: the node is kept if it has a ``fallback`` valid at the client's version (the
      client renders the fallback and the node stays targetable), otherwise it is removed (and an
      op whose node is removed is dropped);
    - a prop, event, slot, token value, app action, or app-action param: stripped.

    In development each of these raises ``ViewdatError("catalog_incompatible")`` instead.
    """

    def __init__(
        self,
        catalog: CatalogInfo | Mapping[str, Any] | str | os.PathLike[str] | None = None,
        *,
        version: int | None = None,
        mode: Mode = "development",
        validate: bool | None = None,
        logger: Logger | None = None,
        sealing: Sealing | None = None,
        src: bool | None = None,
    ) -> None:
        #: Seals ``seal: true`` actions. Without it they keep their plain ``args`` (previews,
        #: channel renders, standalone use).
        self.sealing: Sealing | None = sealing
        self.info: CatalogInfo | None = load_catalog(catalog) if catalog is not None else None
        if version is None:
            version = self.info.version if self.info else 1 << 62
        self.version: int = version
        self.view: VersionView | None = self.info.at(version) if self.info else None
        self.dev: bool = mode == "development"
        self.validate: bool = self.dev if validate is None else validate
        #: Development checks of ``$env`` references (protocol §4.4): every development
        #: response, as in the other SDKs, whether or not output validation is on.
        self._env_check: bool = self.dev
        #: Whether ``$src`` marks the SDK computed are written (development, previews).
        self._src: bool = self.dev if src is None else src
        self.logger: Logger = logger if logger is not None else default_logger
        if self.dev and self.validate and self.info is not None and not _warned_no_jsonschema:
            _warn_if_no_jsonschema(self.logger)
        self._has_transitions = bool(self.info and "transition" in self.info.tokens)
        # > 0 while encoding a subtree the client never renders (unknown type with a fallback).
        self._unchecked = 0
        self._path: list[Any] = []
        self._ids: set[str] | None = None
        # What was stripped (production): (what, suffix, path), formatted when logged.
        self._stripped: list[tuple[str, str, tuple[Any, ...]]] = []

    # ── Entry points ──────────────────────────────────────────────────────

    def document(self, d: Mapping[str, Any]) -> dict[str, Any]:
        if self.sealing is not None:
            self.sealing = self.sealing.with_path(d.get("path"))
        self._ids = set() if self.dev else None
        self._path = ["root"]
        src = d["root"]
        # ``None``: an empty document (protocol §2.1).
        root = None if src is None else self._node(src)
        self._path = []
        if root is None and src is not None:
            self._flush()
            raise ViewdatError(
                "upgrade_required",
                f"the document root ({_describe(d['root'])}) is not available at "
                f"{self._client_name()} and has no valid fallback",
                status=426,
            )
        out: dict[str, Any] = {
            "viewdat": PROTOCOL_VERSION,
            "path": d.get("path") or "/",
            "root": root,
        }
        st = d.get("state")
        if st:
            out["state"] = st
        sub = d.get("channels")
        if sub:
            out["channels"] = list(sub)
        meta = d.get("meta")
        if meta:
            out["meta"] = meta
        theme = d.get("theme")
        if theme is not None:
            self._theme_id(theme)
            out["theme"] = theme
        opts = d.get("options")
        if opts:
            o = {}
            if opts.get("refreshOnFocus"):
                o["refreshOnFocus"] = True
            offline = opts.get("offline")
            if offline:
                o["offline"] = "first" if offline == "first" else True
            if o:
                out["options"] = o
        self._ids = None
        self._flush()
        return out

    def ops(self, lst: Sequence[Any]) -> list[Op]:
        """Encodes a batch. Falsy entries are skipped; ops emptied by stripping are dropped."""
        out: list[Op] = []
        self._path = []
        for i, o in enumerate(to_ops(lst)):
            self._ids = set() if self.dev else None
            self._path.append(("ops", i))
            enc = self._op(o)
            self._path.pop()
            if enc is not None:
                out.append(enc)
        self._ids = None
        self._flush()
        return out

    def node(self, src: Mapping[str, Any]) -> Node | None:
        """Encodes one node; ``None`` if it was removed (production)."""
        self._ids = set() if self.dev else None
        self._path = []
        try:
            return self._node(src)
        finally:
            self._ids = None
            self._flush()

    def action(self, a: Mapping[str, Any]) -> Action | None:
        """Encodes one action; ``None`` if it was stripped (production)."""
        self._path = []
        try:
            return self._action(a)
        finally:
            self._flush()

    # ── Nodes ─────────────────────────────────────────────────────────────

    def _node(self, n: Any) -> Node | None:
        if (type(n) is not dict and not isinstance(n, Mapping)) or type(n.get("type")) is not str:
            if isinstance(n, Mapping) and isinstance(n.get("section"), str):
                raise self._fail("invalid_output", f'unexpanded section reference "{n["section"]}"')
            raise self._fail("invalid_output", f"not a node: {n!r}")
        view = self.view
        if view is None or self._unchecked:
            return self._body(n, None)
        t = n["type"]
        cv = view.components.get(t)
        if cv is None:
            since = self.info.component_since(t)  # type: ignore[union-attr]
            fb_src = n.get("fallback")
            if fb_src:
                # The client renders the fallback; the node itself stays so ops can target it.
                self._path.append("fallback")
                fb = self._node(fb_src)
                self._path.pop()
                if fb is not None:
                    self._unchecked += 1
                    try:
                        out = self._body(n, None, skip_fallback=True)
                    finally:
                        self._unchecked -= 1
                    out["fallback"] = fb
                    return out
            self._reject(
                f"unknown component {t}"
                if since is None
                else f"component {t} needs {self._at(since)}",
                "and has no valid fallback",
            )
            return None
        return self._body(n, cv)

    def _body(self, n: Mapping[str, Any], cv: CompView | None, skip_fallback: bool = False) -> Node:
        t = n["type"]
        out: Node = {"type": t}
        g = n.get
        nid = g("id")
        if nid is not None:
            out["id"] = nid
            ids = self._ids
            if ids is not None:
                if nid in ids:
                    raise self._fail("invalid_output", f'duplicate id "{nid}"')
                ids.add(nid)
        props = g("props")
        if props:
            if self._env_check:
                self._scan_env(props)
            if cv is None:
                clean = props
                for v in props.values():
                    if v is None:
                        clean = {k: v for k, v in props.items() if v is not None}
                        break
                if clean:
                    out["props"] = clean
            else:
                allowed = cv.props
                kept: dict[str, Any] | None = None
                dirty = False
                for k, v in props.items():
                    if v is None:
                        dirty = True
                        continue
                    tok = allowed.get(k, _MISSING)
                    if tok is _MISSING:
                        since = self.info.prop_since(t, k)  # type: ignore[union-attr]
                        self._reject(
                            f"unknown prop {t}.{k}"
                            if since is None
                            else f"prop {t}.{k} needs {self._at(since)}"
                        )
                        dirty = True
                        continue
                    if k in cv.maps and isinstance(v, Mapping) and "base" in v:
                        m = self._breakpoint_map(v, tok, t, k)
                        if m is not v:
                            dirty = True
                            if m is None:
                                continue
                            v = m
                    elif tok is not None and not self._token_ok(tok, v, t, k, False):
                        dirty = True
                        continue
                    if kept is None:
                        kept = {}
                    kept[k] = v
                if kept:
                    out["props"] = kept if dirty else props
        if cv is not None and self.validate:
            self._validate_props(t, out.get("props"))
        children = g("children")
        if children:
            if cv is not None and not cv.children:
                self._reject(f"{t} does not accept children")
            else:
                types = self._allowed_types(t, "children", cv) if self.validate else None
                lst = self._list(children, "children", types)
                if lst:
                    out["children"] = lst
        slots = g("slots")
        if slots:
            enc_slots: dict[str, list[Node]] | None = None
            for s, arr in slots.items():
                if not arr:
                    continue
                if cv is not None and s not in cv.slots and s != "children":
                    since = self.info.slot_since(t, s)  # type: ignore[union-attr]
                    self._reject(
                        f"unknown slot {t}.{s}"
                        if since is None
                        else f"slot {t}.{s} needs {self._at(since)}"
                    )
                    continue
                types = self._allowed_types(t, s, cv) if self.validate else None
                lst = self._list(arr, "slots." + s, types)
                if lst:
                    if enc_slots is None:
                        enc_slots = {}
                    enc_slots[s] = lst
            if enc_slots:
                out["slots"] = enc_slots
        on = g("on")
        if on:
            enc_on: dict[str, Action] | None = None
            for e, a in on.items():
                if not a:
                    continue
                if cv is not None and e not in cv.events:
                    since = self.info.event_since(t, e)  # type: ignore[union-attr]
                    self._reject(
                        f"unknown event {t}.{e}"
                        if since is None
                        else f"event {t}.{e} needs {self._at(since)}"
                    )
                    continue
                self._path.append("on." + e)
                act = self._action(a)
                self._path.pop()
                if act is not None:
                    if enc_on is None:
                        enc_on = {}
                    enc_on[e] = act
            if enc_on:
                out["on"] = enc_on
        vis = g("visible", True)
        if vis is not True and vis is not None:
            if self._env_check:
                self._scan_env(vis)
            out["visible"] = vis
        if not skip_fallback:
            fb_src = g("fallback")
            if fb_src:
                # This client knows the type, so it never renders the fallback: encode unchecked.
                self._unchecked += 1
                self._path.append("fallback")
                try:
                    fb = self._node(fb_src)
                    if fb is not None:
                        out["fallback"] = fb
                finally:
                    self._path.pop()
                    self._unchecked -= 1
        if self._src:
            mark = g("$src")
            if type(mark) is SrcMark:
                out["$src"] = dict(mark)
        return out

    def _list(self, src: Sequence[Any], at: str, types: frozenset[str] | None) -> list[Node]:
        out: list[Node] = []
        path = self._path
        for i, s in enumerate(src):
            path.append((at, i))
            c = self._node(s)
            if c is not None and types is not None and c["type"] not in types:
                self._invalid(
                    f"{c['type']} is not allowed here (allowed: {', '.join(sorted(types))})"
                )
            path.pop()
            if c is not None:
                out.append(c)
        return out

    def _allowed_types(self, t: str, slot: str, cv: CompView | None) -> frozenset[str] | None:
        if cv is None or not self.validate:
            return None
        c = self.info.components.get(t)  # type: ignore[union-attr]
        if c is None:
            return None
        return c.children_types if slot == "children" else c.slot_types.get(slot)

    # ── Actions ───────────────────────────────────────────────────────────

    def _action(self, a: Mapping[str, Any]) -> Action | None:
        d = a.get("do")
        if type(d) is not str:
            raise self._fail("invalid_output", f"not an action: {a!r}")
        out: Action
        if d == "server":
            out = {"do": "server", "event": a["event"]}
            v = a.get("args")
            if v is not None:
                if self._env_check:
                    self._scan_env(v)
                out["args"] = v
            v = a.get("send")
            if v is not None and v != "none":
                out["send"] = v
            v = a.get("pending")
            if v is not None:
                out["pending"] = v
            v = a.get("concurrency")
            if v is not None and v != "queue":
                out["concurrency"] = v
            v = a.get("concurrencyKey")
            if v is not None and v != a["event"]:
                out["concurrencyKey"] = v
            v = a.get("debounce")
            if v is not None:
                out["debounce"] = v
            v = a.get("sectionId")
            if v is not None:
                out["sectionId"] = v
            sealed = a.get("sealed")  # already encoded (an error's recovery ops): kept
            if a.get("seal") is True and self.sealing is not None:
                try:
                    sealed = self.sealing.seal(a["event"], a.get("args"))
                except Unsealable as e:
                    raise ViewdatError(
                        "internal",
                        f'event "{a["event"]}" can\'t be sealed: {e}, at {self._where()}',
                        status=500,
                    ) from None
            if sealed:
                out["sealed"] = sealed
                out.pop("args", None)
            v = a.get("optimistic")
            if v:
                enc: list[Op] = []
                for i, o in enumerate(v):
                    self._path.append(("optimistic", i))
                    kind = o.get("op") if isinstance(o, Mapping) else None
                    if kind not in OPTIMISTIC_OPS:
                        raise self._fail(
                            "invalid_output", f"op {kind!r} is not allowed in optimistic (§7.3.2)"
                        )
                    r = self._op(o)
                    self._path.pop()
                    if r is not None:
                        enc.append(r)
                if enc:
                    out["optimistic"] = enc
            v = a.get("onError")
            if v:
                self._path.append("onError")
                e = self._action(v)
                self._path.pop()
                if e is not None:
                    out["onError"] = e
        elif d == "navigate":
            out = {"do": "navigate", "to": a["to"]}
            v = a.get("replace")
            if v is not None and v is not False:
                out["replace"] = v
            v = a.get("presentation")
            if v is not None and v != "push":
                out["presentation"] = v
        elif d == "back":
            out = {"do": "back"}
        elif d == "openUrl":
            out = {"do": "openUrl", "url": a["url"]}
        elif d == "setState":
            if self._env_check:
                self._scan_env(a["values"])
            out = {"do": "setState", "values": a["values"]}
        elif d == "toggleState":
            out = {"do": "toggleState", "key": a["key"]}
        elif d == "refresh":
            out = {"do": "refresh"}
            v = a.get("keep")
            if v:
                out["keep"] = v
            v = a.get("within")
            if v is not None:
                out["within"] = v
        elif d == "apply":
            enc: list[Op] = []
            for i, o in enumerate(a["ops"]):
                self._path.append(("ops", i))
                r = self._op(o)
                self._path.pop()
                if r is not None:
                    enc.append(r)
            out = {"do": "apply", "ops": enc}
        elif d == "sequence":
            steps: list[Action] = []
            for i, s in enumerate(a["actions"]):
                self._path.append(("actions", i))
                r = self._action(s)
                self._path.pop()
                if r is not None:
                    steps.append(r)  # a stripped step is skipped; the rest still run
            out = {"do": "sequence", "actions": steps}
        else:
            app = self._app_action(d, a)
            if app is None:
                return None
            out = app
        if a.get("once"):
            out["once"] = True
        return out

    def _app_action(self, d: str, a: Mapping[str, Any]) -> Action | None:
        view = self.view
        checking = view is not None and not self._unchecked
        allowed: dict[str, frozenset[str] | None] | None = None
        if checking:
            if "." not in d:
                self._reject(f'unknown built-in action "{d}"')
                return None
            allowed = view.actions.get(d)  # type: ignore[union-attr]
            if allowed is None:
                since = self.info.action_since(d)  # type: ignore[union-attr]
                self._reject(
                    f"unknown app action {d}"
                    if since is None
                    else f"app action {d} needs {self._at(since)}"
                )
                return None
        elif d in BUILTIN_ACTIONS:
            return dict(a)  # a built-in this encoder doesn't list (a future minor version)
        out: Action = {"do": d}
        for k, v in a.items():
            if k == "do" or k == "once" or v is None:
                continue
            if allowed is not None:
                tok = allowed.get(k, _MISSING)
                if tok is _MISSING:
                    since = self.info.param_since(d, k)  # type: ignore[union-attr]
                    self._reject(
                        f"unknown param {d}.{k}"
                        if since is None
                        else f"param {d}.{k} needs {self._at(since)}"
                    )
                    continue
                if tok is not None and not self._token_ok(tok, v, d, k, True):
                    continue
            if self._env_check:
                self._scan_env(v)
            out[k] = v
        if checking and self.validate:
            self._validate_params(d, out)
        return out

    # ── Ops ───────────────────────────────────────────────────────────────

    def _op(self, o: Mapping[str, Any]) -> Op | None:
        kind = o.get("op")
        if kind == "replace":
            self._path.append("node")
            node = self._node(o["node"])
            self._path.pop()
            if node is None:
                return None
            return self._target({"op": "replace", "id": o["id"], "node": node}, o)
        if kind == "root":
            if "node" not in o:
                raise self._fail("invalid_output", "root needs a node (or None) (protocol §6.13)")
            src = o["node"]
            if src is None:
                node = None
            else:
                self._path.append("node")
                node = self._node(src)
                self._path.pop()
                if node is None:
                    return None
            # It names no target, so it takes no ``ifExists``.
            return self._target({"op": "root", "node": node}, {"animate": o.get("animate")})
        if kind == "insert":
            nodes = self._list(o["nodes"], "nodes", None)
            if not nodes:
                return None
            out: Op = {"op": "insert", "parent": o["parent"], "nodes": nodes}
            v = o.get("slot")
            if v is not None and v != "children":
                out["slot"] = v
            v = o.get("at")
            if v is not None and v != "end":
                out["at"] = v
            return self._target(out, o)
        if kind == "update":
            out = {"op": "update", "id": o["id"]}
            v = o.get("props")
            if v:
                if self._env_check:
                    self._scan_env(v)
                out["props"] = v
            on = o.get("on")
            if on:
                enc_on: dict[str, Any] | None = None
                for e, a in on.items():
                    if a is None:
                        if enc_on is None:
                            enc_on = {}
                        enc_on[e] = None
                        continue
                    self._path.append("on." + e)
                    act = self._action(a)
                    self._path.pop()
                    if act is not None:
                        if enc_on is None:
                            enc_on = {}
                        enc_on[e] = act
                if enc_on:
                    out["on"] = enc_on
            v = o.get("visible")
            if v is not None:
                if self._env_check:
                    self._scan_env(v)
                out["visible"] = v
            if o.get("ifExists"):
                out["ifExists"] = True
            return out
        if kind == "remove":
            return self._target({"op": "remove", "id": o["id"]}, o)
        if kind == "move":
            out = {"op": "move", "id": o["id"], "parent": o["parent"]}
            v = o.get("slot")
            if v is not None and v != "children":
                out["slot"] = v
            v = o.get("at")
            if v is not None and v != "end":
                out["at"] = v
            return self._target(out, o)
        if kind == "setState":
            if self._env_check:
                self._scan_env(o["values"])
            return {"op": "setState", "values": o["values"]}
        if kind == "theme":
            tid = o["theme"]
            if tid is not None:
                self._theme_id(tid)
            return {"op": "theme", "theme": tid}
        if kind == "meta":
            return {"op": "meta", "values": o["values"]}
        if kind == "run":
            act_src = o.get("action") or {}
            if sends_event(act_src):
                raise self._fail(
                    "invalid_output", "run can't dispatch a server action (protocol §6.9)"
                )
            self._path.append("action")
            act = self._action(act_src)
            self._path.pop()
            return {"op": "run", "action": act} if act is not None else None
        if kind == "subscribe" or kind == "unsubscribe":
            return {"op": kind, "channel": o["channel"]}
        raise self._fail("invalid_output", f"unknown op {kind!r}")

    def _target(self, out: Op, o: Mapping[str, Any]) -> Op:
        """Copies ``animate`` and ``ifExists``, omitting defaults."""
        a = o.get("animate")
        if a is not None and a is not False:
            if (
                type(a) is str
                and self._has_transitions
                and self.view is not None
                and not self._unchecked
            ):
                if a in self.view.tokens.get("transition", ()):
                    out["animate"] = a
                else:
                    since = self.info.token_since("transition", a)  # type: ignore[union-attr]
                    self._reject(
                        f'unknown transition "{a}"'
                        if since is None
                        else f'transition "{a}" needs {self._at(since)}',
                        "(using the default animation)",
                    )
                    out["animate"] = True
            else:
                out["animate"] = a
        if o.get("ifExists"):
            out["ifExists"] = True
        return out

    # ── Checks ────────────────────────────────────────────────────────────

    def _theme_id(self, tid: Any) -> None:
        if self.dev and not (type(tid) is str and _THEME_ID.fullmatch(tid)):
            raise self._fail(
                "invalid_output", f"theme id {tid!r} must be 1 to 128 characters of A-Za-z0-9._@-"
            )

    def _scan_env(self, v: Any) -> None:
        """Development: checks the ``$env`` references inside a value (protocol §4.4)."""
        if isinstance(v, Mapping):
            if "$env" in v:
                self._check_env(v)
            elif "$literal" not in v:
                for x in v.values():
                    self._scan_env(x)
        elif isinstance(v, (list, tuple)):
            for x in v:
                self._scan_env(x)

    def _check_env(self, ref: Mapping[str, Any]) -> None:
        key = ref["$env"]
        if type(key) is not str or key not in _ENV_DOMAINS:
            raise self._fail("invalid_output", f"unknown $env key {key!r}")
        dom = _ENV_DOMAINS[key]
        if key == "breakpoint":
            info = self.info
            if info is None:
                return
            group = info.tokens.get("breakpoint")
            if group is None:
                raise self._fail(
                    "invalid_output",
                    'a $env "breakpoint" needs the catalog to declare a breakpoint token group',
                )
            dom = frozenset(group)
        if "min" in ref:
            mn = ref["min"]
            if key != "breakpoint":
                raise self._fail(
                    "invalid_output", f'$env "{key}": min is allowed only on breakpoint'
                )
            if "eq" in ref:
                raise self._fail(
                    "invalid_output", '$env "breakpoint": min and eq can\'t be combined'
                )
            if not (type(mn) is str and mn in dom):  # type: ignore[operator]
                raise self._fail(
                    "invalid_output", f'$env "breakpoint": min {mn!r} is not a breakpoint'
                )
            self._env_since(mn)
            return
        if "eq" not in ref:
            return
        eq = ref["eq"]
        ok = type(eq) is bool if dom is bool else type(eq) is str and eq in dom  # type: ignore[operator]
        if not ok:
            raise self._fail("invalid_output", f'$env "{key}": eq {eq!r} is not one of its values')
        if key == "breakpoint":
            self._env_since(eq)

    def _env_since(self, name: str) -> None:
        """A breakpoint named in ``eq`` or ``min`` that is newer than the client: development
        fails like a too-new token value (production sends it; the client resolves ``null``)."""
        view = self.view
        if view is None or self._unchecked or name in view.tokens.get("breakpoint", ()):
            return
        since = self.info.token_since("breakpoint", name)  # type: ignore[union-attr]
        self._reject(f"$env breakpoint {name} needs {self._at(since or 0)}")

    def _breakpoint_map(
        self, v: Mapping[str, Any], tok: frozenset[str] | None, t: str, k: str
    ) -> Mapping[str, Any] | None:
        """A breakpoint map prop (catalog-format §2–§3): a key naming a breakpoint the client
        doesn't have is removed and the prop keeps the rest; a too-new token value removes the
        prop (``None``)."""
        view = self.view
        assert view is not None
        bps = view.tokens.get("breakpoint", frozenset())
        out: Mapping[str, Any] = v
        for key in v:
            if key != "base" and key not in bps:
                since = self.info.token_since("breakpoint", key)  # type: ignore[union-attr]
                self._reject(
                    f'{t}.{k}: "{key}" is not a breakpoint token'
                    if since is None
                    else f"{t}.{k}: breakpoint {key} needs {self._at(since)}"
                )
                out = {b: x for b, x in v.items() if b == "base" or b in bps}
                break
        if tok is not None:
            for x in out.values():
                if not self._token_ok(tok, x, t, k, False):
                    return None
        return out

    def _token_ok(self, ok: frozenset[str], v: Any, owner: str, key: str, param: bool) -> bool:
        """Token values (or lists of them) must exist at the client's version. References are
        checked by the client."""
        if type(v) is str:
            if v in ok:
                return True
            return self._token_reject(v, owner, key, param)
        if isinstance(v, (list, tuple)):
            for item in v:
                if type(item) is str and item not in ok:
                    return self._token_reject(item, owner, key, param)
        return True

    def _token_reject(self, value: str, owner: str, key: str, param: bool) -> bool:
        info = self.info
        assert info is not None
        if param:
            group = info.actions[owner].params.token.get(key, "?")
        else:
            group = info.components[owner].props.token.get(key, "?")
        since = info.token_since(group, value)
        subject = f"{owner}.{key}"
        self._reject(
            f'{subject}: "{value}" is not a {group} token'
            if since is None
            else f"{subject}: token {group}.{value} needs {self._at(since)}"
        )
        return False

    def _validate_props(self, t: str, props: Mapping[str, Any] | None) -> None:
        info = self.info
        assert info is not None
        c = info.components.get(t)
        if c is None:
            return
        _validate_shape(
            info, ("components", t, "props"), c.props.required, props or {}, t, self._invalid
        )

    def _validate_params(self, name: str, params: Mapping[str, Any]) -> None:
        info = self.info
        assert info is not None
        a = info.actions.get(name)
        if a is None:
            return
        rest = {k: v for k, v in params.items() if k != "do"}
        _validate_shape(
            info, ("actions", name, "params"), a.params.required, rest, name, self._invalid
        )

    # ── Reporting ─────────────────────────────────────────────────────────

    def _reject(self, what: str, suffix: str = "") -> None:
        """Something too new or unknown: raises in development, records for the log in
        production."""
        if self.dev:
            tail = f" {suffix}" if suffix else ""
            msg = f"{what}{tail} (client has {self._client_name()}) at {self._where()}"
            raise ViewdatError("catalog_incompatible", msg, status=500)
        self._stripped.append((what, suffix, tuple(self._path)))

    def _invalid(self, what: str) -> None:
        """A shape error found by validation: raises in development, logs in production
        (sampled validation)."""
        msg = f"{what} at {self._where()}"
        if self.dev:
            raise ViewdatError("invalid_output", msg, status=500)
        self.logger.error(f"invalid output: {msg}")

    def _fail(self, code: str, what: str) -> ViewdatError:
        return ViewdatError(code, f"{what} at {self._where()}", status=500)

    @property
    def stripped(self) -> list[str]:
        """Messages for what was stripped (production) and not yet logged."""
        client = self._client_name()
        return [
            f"{what}{' ' + suffix if suffix else ''} (client has {client}) at "
            + (".".join(_seg(x) for x in path) or "(top)")
            for what, suffix, path in self._stripped
        ]

    def _flush(self) -> None:
        if self._stripped:
            msgs = self.stripped
            lines = "\n  ".join(msgs)
            self.logger.warning(f"stripped {len(msgs)} item(s) too new for the client:\n  {lines}")
            self._stripped = []

    def _where(self) -> str:
        return ".".join(_seg(s) for s in self._path) or "(top)"

    def _client_name(self) -> str:
        return f"{self.info.name if self.info else 'catalog'}@{self.version}"

    def _at(self, since: int) -> str:
        return f"{self.info.name if self.info else 'catalog'}@{since}"


def _describe(s: Any) -> str:
    if isinstance(s, Mapping):
        if isinstance(s.get("type"), str):
            return s["type"]
        if isinstance(s.get("section"), str):
            return f"section {s['section']}"
    return repr(s)


# ── Validation (development, tests, sampled production) ─────────────────────


def _plain(v: Any) -> Any:
    """The value as the client would see it after resolution, or _SKIP if it holds a state
    reference (references are resolved, and validated, by the client)."""
    if isinstance(v, Mapping):
        if "$state" in v or "$env" in v:
            return _SKIP
        if "$literal" in v:
            return v["$literal"]
        out = {}
        for k, x in v.items():
            p = _plain(x)
            if p is _SKIP:
                return _SKIP
            out[k] = p
        return out
    if isinstance(v, (list, tuple)):
        lst = []
        for x in v:
            p = _plain(x)
            if p is _SKIP:
                return _SKIP
            lst.append(p)
        return lst
    return v


_jsonschema: Any = None


_warned_no_jsonschema = False


def _load_jsonschema() -> Any:
    global _jsonschema
    if _jsonschema is None:
        try:
            import jsonschema

            _jsonschema = jsonschema
        except ImportError:
            _jsonschema = False
    return _jsonschema


def _warn_if_no_jsonschema(logger: Logger) -> None:
    """Logs once (development mode) that full JSON Schema validation of props is off."""
    global _warned_no_jsonschema
    if _warned_no_jsonschema:
        return
    _warned_no_jsonschema = True
    if _load_jsonschema() is False:
        logger.warning(
            "jsonschema is not installed: props and app-action params are not fully validated "
            "against the catalog's JSON Schemas (only required keys and structure are checked). "
            "Install it with `pip install 'viewdat[validate]'`."
        )


def _schema_validator(info: CatalogInfo, where: tuple[str, ...], key: str) -> Any:
    """A JSON Schema validator for one property, if ``jsonschema`` is installed (the
    ``viewdat[validate]`` extra)."""
    if _load_jsonschema() is False:
        return None
    # Cached on the catalog itself: it goes away with it (an id()-keyed global cache never
    # would, and a recycled id could hand out another catalog's validator).
    validators = info._validators
    ck = (where, key)
    v = validators.get(ck)
    if v is None:
        node: Any = info.json
        for p in where:
            node = (node or {}).get(p)
        schema = ((node or {}).get("properties") or {}).get(key)
        if not isinstance(schema, Mapping):
            validators[ck] = False
            return None
        root = {**schema, "$defs": info.json.get("$defs") or {}}
        v = validators[ck] = _jsonschema.Draft202012Validator(root)
    return v or None


def _validate_shape(
    info: CatalogInfo,
    where: tuple[str, ...],
    required: Sequence[str],
    values: Mapping[str, Any],
    subject: str,
    report: Any,
) -> None:
    for key in required:
        if values.get(key) is None:
            report(f"{subject}.{key} is required")
    for key, v in values.items():
        p = _plain(v)
        if p is _SKIP:
            continue
        val = _schema_validator(info, where, key)
        if val is None:
            continue
        errors = [e.message for e in val.iter_errors(p)]
        if errors:
            report(f"{subject}.{key}: {'; '.join(errors)}")


def canonicalize(value: Any, as_: str = "Node") -> Any:
    """Canonical wire form of a source value, with no catalog checks: defaults and empties
    omitted (protocol §1). ``as_`` is ``"Node"``, ``"Document"``, ``"Op"``, ``"Batch"``, or
    ``"Action"``."""
    from ._types import as_source_document

    e = Encoder(mode="development")
    if as_ == "Document":
        return e.document(as_source_document(value))
    if as_ == "Op":
        out = e.ops([value])
        return out[0] if out else None
    if as_ == "Batch":
        return {"ops": e.ops(value["ops"] if isinstance(value, Mapping) else value)}
    if as_ == "Action":
        return e.action(value)
    return e.node(value)
