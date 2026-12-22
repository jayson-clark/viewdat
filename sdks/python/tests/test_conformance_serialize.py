"""spec/conformance/fixtures/serialize: each fixture's structure, built from its description
with the generated builders, must encode to JCS-identical JSON."""

from __future__ import annotations

from collections.abc import Callable
from typing import Any

import pytest
from conftest import SHOP_CATALOG, SPEC, load_fixtures
from helpers import canonicalize
from shop_components import (
    Button,
    LikeButton,
    Post,
    SearchField,
    Stack,
    Text,
    TextField,
    toast_show,
)

from viewdat import (
    Document,
    env,
    literal,
    navigate,
    node,
    ops,
    refresh,
    server,
    state,
)
from viewdat._encode import Encoder
from viewdat._jcs import jcs

FIXTURES = load_fixtures("serialize")
#: The `$env` fixtures need a catalog with a `breakpoint` token group.
THEMED = SPEC / "conformance" / "catalogs" / "themed.json"

BUILDERS: dict[str, Callable[[], tuple[Any, str]]] = {
    "concurrency-key-row": lambda: (
        Button(
            id="remove-B",
            label="Remove",
            on_press=server(
                "cart.remove",
                args={"sku": "B"},
                send="none",
                concurrency="drop",
                concurrency_key="remove-B",
            ),
        ),
        "Node",
    ),
    "defaults-omitted": lambda: (
        Stack(
            visible=True,
            children=[
                Button(
                    label="Orders",
                    on_press=navigate("/orders", presentation="push", replace=False),
                ),
                Button(
                    label="Pay", on_press=server("pay.submit", send="none", concurrency="queue")
                ),
                Text(
                    text="Pro only",
                    visible=state("plan", eq="pro"),
                    fallback=Text(text=""),
                ),
            ],
        ),
        "Node",
    ),
    "document-with-state-and-meta": lambda: (
        Document(
            path="/cart",
            root=Stack(
                id="root",
                gap="md",
                children=[TextField(value=state("promo"), placeholder="Promo code")],
            ),
            state={"promo": ""},
            meta={"title": "Cart"},
            channels=[],
        ),
        "Document",
    ),
    "event-response-batch": lambda: (
        {
            "ops": [
                ops.remove("item-A", if_exists=True),
                ops.insert("feed", Post(id="p9"), slot="children", at="end"),
                ops.insert("feed", [Text(text="New")], slot="header", at="start"),
                ops.replace("total", Text(text="$8")),
                ops.set_state({"applying": False}),
                toast_show(text="Removed"),
            ]
        },
        "Batch",
    ),
    "env-and-theme[0]": lambda: (node("Stack", visible=env("breakpoint", eq="md")), "Node"),
    "env-and-theme[1]": lambda: (
        node(
            "Text",
            props={"text": env("colorScheme")},
            visible=env("reducedMotion"),
        ),
        "Node",
    ),
    "env-and-theme[2]": lambda: (
        node("Stack", visible=env("breakpoint", eq="sm", not_=True)),
        "Node",
    ),
    "env-min[0]": lambda: (node("Stack", visible=env("breakpoint", min="md")), "Node"),
    "env-min[1]": lambda: (
        node("Stack", visible=env("breakpoint", min="lg", not_=True)),
        "Node",
    ),
    "env-and-theme[3]": lambda: (
        node(
            "Button",
            props={"label": "Go"},
            on={
                "press": server(
                    "x.go",
                    args={
                        "bp": env("breakpoint"),
                        "landscape": env("orientation", eq="landscape"),
                    },
                )
            },
        ),
        "Node",
    ),
    "empty-document": lambda: (
        Document(
            path="/regions/announcement",
            root=None,
            state={"seen": False},
            channels=["announcements/site-42"],
        ),
        "Document",
    ),
    "env-and-theme[4]": lambda: (
        Document(path="/x", root=node("Text", props={"text": "x"}), theme="brand@7"),
        "Document",
    ),
    "env-and-theme[5]": lambda: (ops.theme("brand@7"), "Op"),
    "env-and-theme[6]": lambda: (ops.theme(None), "Op"),
    "env-and-theme[7]": lambda: (
        {"ops": [ops.theme("seasonal.2026"), ops.meta({"title": "x"})]},
        "Batch",
    ),
    "keep-empty-args": lambda: (server("cart.clear", args={}), "Action"),
    "keep-update-visible-true": lambda: (ops.update("promo", visible=True), "Op"),
    "omit-animate-false": lambda: (ops.remove("row-1", animate=False), "Op"),
    "omit-concurrency-key-equal-to-event": lambda: (
        server("cart.remove", concurrency_key="cart.remove"),
        "Action",
    ),
    "omit-navigate-replace-false": lambda: (navigate("/orders", replace=False), "Op"),
    "omit-once-false": lambda: (server("impression", once=False), "Action"),
    "omit-refresh-keep-empty": lambda: (refresh(keep=[]), "Action"),
    "literal-and-negation": lambda: (
        Text(text=literal({"$state": "not a ref"}), visible=state("hidden", not_=True)),
        "Node",
    ),
    "optimistic-like": lambda: (
        LikeButton(
            id="like-42",
            liked=state("liked-42"),
            on_press=server(
                "post.setLike",
                args={"id": 42},
                send=["liked-42"],
                concurrency="latest",
                optimistic=[ops.set_state({"liked-42": state("liked-42", not_=True)})],
            ),
        ),
        "Node",
    ),
    "optimistic-remove-row": lambda: (
        Button(
            id="remove-A",
            label="Remove",
            on_press=server(
                "cart.remove",
                args={"sku": "A"},
                concurrency="drop",
                concurrency_key="remove-A",
                optimistic=[
                    ops.remove("item-A", animate=True),
                    ops.update("cart-badge", props={"count": 1}),
                ],
            ),
        ),
        "Node",
    ),
    "root-op": lambda: (ops.root(Text(id="flash", text="Sale"), animate=True), "Op"),
    "root-op-null": lambda: (ops.root(None), "Op"),
    "search-field": lambda: (
        SearchField(
            value=state("q"),
            on_change=server("search", send=["q"], debounce=250, concurrency="latest"),
            on_submit=navigate("/search", presentation="sheet"),
        ),
        "Node",
    ),
    "server-event-button": lambda: (
        Button(
            id="remove-A",
            label="Remove",
            busy=state("removing-A"),
            on_press=server(
                "cart.remove", args={"sku": "A"}, pending="removing-A", concurrency="drop"
            ),
        ),
        "Node",
    ),
}


def test_every_fixture_has_a_builder() -> None:
    assert sorted(BUILDERS) == sorted(FIXTURES)


@pytest.mark.parametrize("name", sorted(FIXTURES))
def test_serialize(name: str) -> None:
    fx = FIXTURES[name]
    value, as_ = BUILDERS[name]()
    assert as_ == fx.get("as", "Node")
    assert jcs(canonicalize(value, as_)) == jcs(fx["expect"])


@pytest.mark.parametrize("name", sorted(FIXTURES))
def test_serialize_through_the_catalog_checking_encoder(name: str) -> None:
    fx = FIXTURES[name]
    value, as_ = BUILDERS[name]()
    # The literal fixture puts an object in Text.text, which full validation rightly rejects.
    catalog = THEMED if name.startswith(("env-and-theme", "env-min")) else SHOP_CATALOG
    e = Encoder(catalog, mode="development", validate=name != "literal-and-negation")
    if as_ == "Document":
        out = e.document(value.to_dict())
    elif as_ == "Batch":
        out = {"ops": e.ops(value["ops"])}
    elif as_ == "Action":
        out = e.action(value)
    elif as_ == "Op":
        out = e.ops([value])[0]
    else:
        out = e.node(value)
    assert jcs(out) == jcs(fx["expect"])
