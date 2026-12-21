"""The example app's views and events: the same UI as examples/server/src/app.tsx."""

from __future__ import annotations

import asyncio
import logging
import os
import re
from dataclasses import dataclass
from functools import lru_cache
from urllib.parse import quote

from babel import Locale, UnknownLocaleError
from babel.numbers import format_currency
from pydantic import BaseModel, Field
from viewdat import (
    App,
    Cors,
    Document,
    Request,
    ViewdatError,
    back,
    defer,
    env,
    feed_window,
    navigate,
    ops,
    refresh,
    section,
    server,
    state,
)

from .components import (
    CATALOG,
    Badge,
    Button,
    Card,
    Checkbox,
    Divider,
    Image,
    List,
    ListItem,
    PagePlaceholder,
    ProductCard,
    Region,
    Screen,
    Skeleton,
    Stack,
    Text,
    TextField,
    toast_show,
)
from .data import (
    FEED_PAGES,
    PRODUCTS,
    PROMOS,
    Cart,
    Post,
    cart_of,
    page,
    post,
    product_image,
    user_data,
)

# The generated module carries the catalog's version tables; a path to catalog.json works too.


# Every handler here only computes, so it is `async def`: a plain `def` runs in a worker thread, which is right
# for blocking code (a synchronous database driver) and costs a small handler up to a fifth more.


@dataclass
class User:
    id: str


async def auth(request: Request) -> User:
    """Demo auth: "Authorization: Bearer <user>", defaulting to one shared demo user."""
    token = re.sub(r"^Bearer\s+", "", request.headers.get("authorization") or "")
    return User(token or "demo")


# Development only: the web client runs on another origin (Vite). The SDK's CORS helper allows
# exactly these origins and nothing else: `Viewdat-Protocol` is the CSRF defense, and it holds only
# while CORS is strict.
DEV_ORIGINS = [
    o.strip()
    for o in os.environ.get(
        "VIEWDAT_DEV_ORIGINS",
        "http://localhost:5173,http://localhost:5174,http://localhost:5175",
    ).split(",")
    if o.strip()
]

app = App(catalog=CATALOG, auth=auth, cors=Cors(origins=DEV_ORIGINS) if DEV_ORIGINS else None)

# The brand theme (protocol 15) every view names. The id is immutable: a changed theme gets a
# new id (`shop@2`).
THEME = "shop@1"

SHOP_THEME = {
    "tokens": {
        "tone": {"primary": {"color": "#7c3aed", "onColor": "#ffffff", "subtle": "#ede9fe"}},
        "radius": {"md": 12, "lg": 20},
    },
    "dark": {"tone": {"primary": {"color": "#a78bfa", "onColor": "#1e1b4b", "subtle": "#4c1d95"}}},
}


@app.themes
async def themes(ctx, id: str):
    """`GET /_viewdat/themes/{id}`: public and cached forever, so it answers from the id alone.
    The clients decide what may be overridden (tone, radius, fonts)."""
    return SHOP_THEME if id == THEME else None


log = logging.getLogger("example")

# A BCP 47 tag's shape (language, optional script, region, variants); anything else is the
# client's mistake, not a reason to fail the request.
_LOCALE = re.compile(
    r"^[A-Za-z]{2,3}(-[A-Za-z]{4})?(-(?:[A-Za-z]{2}|[0-9]{3}))?(-[A-Za-z0-9]{5,8})*$"
)


def _locale(locale: str | None) -> Locale:
    """The client's locale, validated, with en-US as the fallback. The cache is keyed by the
    canonical tag, so arbitrary header values can't grow it."""
    if not locale or len(locale) > 35 or not _LOCALE.match(locale):
        return _parsed("en-US")
    return _parsed(locale.lower())


@lru_cache(maxsize=256)
def _parsed(tag: str) -> Locale:
    try:
        return Locale.parse(tag, sep="-")
    except (ValueError, UnknownLocaleError):
        return Locale("en", "US")


def money(cents: int, locale: str | None) -> str:
    """Locale-aware formatting happens on the server, for the client's locale. Babel takes ~5 µs
    per call, so locales and formatted prices are cached (like the TypeScript example's cached
    Intl.NumberFormat)."""
    return _money(cents, _locale(locale))


@lru_cache(maxsize=4096)
def _money(cents: int, locale: Locale) -> str:
    return format_currency(cents / 100, "USD", locale=locale)


# ── Home ────────────────────────────────────────────────────────────────────


async def recommend() -> list[str]:
    """Stands in for a slow recommendation service. If the client goes away, the task running
    it is cancelled."""
    await asyncio.sleep(0.6)
    return ["mug", "socks"]


def recommendations(ctx):
    async def render():
        skus = await recommend()
        return Card(
            padding="md",
            children=[
                Stack(
                    gap="xs",
                    children=[
                        Text(text="Recommended for you", text_style="heading", heading=2),
                        [
                            Text(text=f"{p.name} · {money(p.price, ctx.client.locale)}")
                            for p in PRODUCTS
                            if p.sku in skus
                        ],
                    ],
                )
            ],
        )

    return render


@app.route("/").view(varies=["locale", "catalog"])
async def home(ctx):
    locale = ctx.client.locale
    return Document(
        root=Screen(
            id="root",
            title="Viewdat shop",
            children=[
                Stack(
                    gap="md",
                    padding="lg",
                    children=[
                        Text(text="Viewdat example", text_style="display", heading=1),
                        Text(
                            text="Every view here is described by the server and rendered with native components.",
                            tone="muted",
                        ),
                        # From md up the page is two columns; the aside is hidden below md by the
                        # client's own breakpoint ($env).
                        Stack(
                            id="home-layout",
                            direction={"base": "column", "md": "row"},
                            gap="lg",
                            children=[
                                Stack(
                                    id="home-main",
                                    gap="md",
                                    width="fill",
                                    children=[
                                        List(
                                            id="menu",
                                            children=[
                                                ListItem(
                                                    id="go-cart",
                                                    title="Cart",
                                                    subtitle="Ops, concurrency keys, pending state",
                                                    on_press=navigate("/cart"),
                                                ),
                                                ListItem(
                                                    id="go-signup",
                                                    title="Sign up",
                                                    subtitle="Server-side form validation",
                                                    on_press=navigate("/signup"),
                                                ),
                                                ListItem(
                                                    id="go-feed",
                                                    title="Feed",
                                                    subtitle="Infinite scroll with server windowing",
                                                    on_press=navigate("/feed"),
                                                ),
                                            ],
                                        ),
                                        Text(text="Featured", text_style="heading", heading=2),
                                        Stack(
                                            id="featured",
                                            direction="row",
                                            wrap=True,
                                            gap="md",
                                            children=[
                                                ProductCard(
                                                    id=f"featured-{p.sku}",
                                                    name=p.name,
                                                    price=money(p.price, locale),
                                                    image=product_image(p),
                                                    badge="New" if p.sku == "tee" else None,
                                                    elevation="raised",
                                                    a11y_label=f"{p.name}, {money(p.price, locale)}",
                                                    on_press=navigate(f"/product/{p.sku}"),
                                                )
                                                for p in PRODUCTS[:2]
                                            ],
                                        ),
                                        # Progressive document: the menu shows at once,
                                        # recommendations stream in when ready.
                                        defer(
                                            "recs",
                                            Skeleton(lines=2),
                                            recommendations(ctx),
                                            fallback=Text(
                                                text="Recommendations are unavailable right now.",
                                                tone="muted",
                                            ),
                                        ),
                                    ],
                                ),
                                Stack(
                                    id="home-aside",
                                    gap="sm",
                                    width={"base": "fill", "md": {"fixed": 220}},
                                    visible=env("breakpoint", min="md"),
                                    children=[
                                        Card(
                                            padding="md",
                                            children=[
                                                Stack(
                                                    gap="xs",
                                                    children=[
                                                        Text(
                                                            text="Why server-driven?",
                                                            text_style="label",
                                                        ),
                                                        Text(
                                                            text="Copy, layout, and promos change without an app release.",
                                                            tone="muted",
                                                            text_style="caption",
                                                        ),
                                                    ],
                                                )
                                            ],
                                        )
                                    ],
                                ),
                            ],
                        ),
                    ],
                )
            ],
        ),
        theme=THEME,
        meta={
            "title": "Viewdat shop",
            "head": {
                "description": "A server-driven shop: every screen is a document the server describes.",
                "openGraph": {
                    "title": "Viewdat shop",
                    "description": "A server-driven shop.",
                    "type": "website",
                },
            },
        },
    )


# ── Region: a view the clients embed in a screen of their own ─────────────────
# A promo that shows until the user applies a code, then answers 204 (an empty view): the client
# renders nothing.


@app.route("/regions/promo").view(varies=["catalog", "user"])
async def promo_region(ctx):
    if user_data(ctx.user.id).promo:
        return None
    return Document(
        root=Card(
            id="promo",
            padding="md",
            elevation="raised",
            children=[
                Stack(
                    gap="xs",
                    children=[
                        Text(text="Today only", text_style="label", tone="primary"),
                        Text(text="Use code SAVE10 for 10% off your cart."),
                        Button(
                            label="See your cart",
                            variant="outline",
                            on_press=navigate("/cart"),
                        ),
                    ],
                )
            ],
        ),
        theme=THEME,
    )


# ── Product ──────────────────────────────────────────────────────────────────


@app.route("/product/:sku").view(varies=["locale", "catalog"])
async def product_view(ctx, sku: str):
    p = next((x for x in PRODUCTS if x.sku == sku), None)
    if p is None:
        raise ViewdatError("not_found", f"no product {sku}", status=404)
    price = money(p.price, ctx.client.locale)
    return Document(
        root=Screen(
            id="root",
            title=p.name,
            children=[
                Stack(
                    gap="md",
                    padding="lg",
                    children=[
                        Image(id="product-image", media=product_image(p), aspect=1.6, radius="lg"),
                        Text(text=p.name, text_style="title", heading=1),
                        Text(text=price, text_style="heading", tone="primary"),
                        Text(text=p.blurb, tone="muted"),
                        Button(label="Go to cart", on_press=navigate("/cart")),
                    ],
                )
            ],
        ),
        theme=THEME,
        meta={
            "title": p.name,
            "head": {
                "description": p.blurb,
                "openGraph": {
                    "title": p.name,
                    "description": f"{p.blurb} {price}",
                    "type": "product",
                },
            },
        },
    )


# ── Cart: sections own stable ids; events return targeted ops ────────────────


def cart_items(cart: Cart, locale: str | None):
    return List(
        id="cart-items",
        gap="sm",
        slots={"empty": Text(text="Your cart is empty.", tone="muted")},
        children=[
            ListItem(
                id=f"item-{item.sku}",
                title=item.name,
                subtitle=money(item.price, locale),
                children=[
                    Button(
                        label="Remove",
                        tone="danger",
                        variant="outline",
                        busy=state(f"removing-{item.sku}"),
                        a11y_label=f"Remove {item.name}",
                        on_press=server(
                            "cart.remove",
                            args={"sku": item.sku},
                            pending=f"removing-{item.sku}",
                            concurrency="drop",
                            concurrency_key=f"remove-{item.sku}",
                            on_error=toast_show(text="Couldn't remove that item", tone="danger"),
                        ),
                    )
                ],
            )
            for item in cart.items
        ],
    )


def cart_total(cart: Cart, locale: str | None):
    return Card(
        id="cart-total",
        padding="md",
        children=[
            Stack(
                gap="xs",
                children=[
                    Text(text=f"Subtotal {money(cart.subtotal, locale)}"),
                    cart.discount > 0
                    and Text(
                        text=f"Promo {cart.promo}: −{money(cart.discount, locale)}",
                        tone="success",
                    ),
                    Text(text=f"Total {money(cart.total, locale)}", text_style="subheading"),
                ],
            )
        ],
    )


def cart_badge(cart: Cart):
    return Badge(
        id="cart-badge",
        count=len(cart.items),
        tone="primary" if cart.items else "neutral",
    )


# ── Live cart: every tab and device of a user sees cart changes ─────────────
# Events publish section references, not rendered nodes: each subscriber's stream
# connection renders them in that subscriber's locale and catalog version.


def cart_channel(user: str) -> str:
    return f"cart/{user}"


@app.channel("cart/:user")
async def can_watch_cart(ctx, user: str) -> bool:
    return ctx.user.id == user


class CartParams(BaseModel):
    user: str


@app.section("cart.items", varies=["locale", "catalog"])
async def cart_items_section(ctx, params: CartParams):
    return cart_items(cart_of(params.user), ctx.client.locale)


@app.section("cart.total", varies=["locale", "catalog"])
async def cart_total_section(ctx, params: CartParams):
    return cart_total(cart_of(params.user), ctx.client.locale)


@app.section("cart.badge", varies=["catalog"])
async def cart_badge_section(ctx, params: CartParams):
    return cart_badge(cart_of(params.user))


async def publish_cart(user: str) -> None:
    """Tells the user's other tabs and devices that the cart changed. A failed publish is
    logged, not raised: the change itself succeeded, and the other devices catch up on their
    next load."""
    try:
        await app.publish(
            cart_channel(user),
            [
                ops.replace(section("cart.items", {"user": user}, id="cart-items")),
                ops.replace(section("cart.total", {"user": user}, id="cart-total")),
                ops.replace(section("cart.badge", {"user": user}, id="cart-badge")),
            ],
        )
    except Exception:
        log.exception("publishing the cart of %s failed", user)


cart = app.route("/cart")


@cart.view
async def cart_view(ctx):
    cart = cart_of(ctx.user.id)
    locale = ctx.client.locale
    apply_promo = server("cart.applyPromo", send=["promo"], pending="applying", concurrency="drop")
    return Document(
        root=Screen(
            id="root",
            title="Cart",
            children=[
                Stack(
                    gap="md",
                    padding="lg",
                    children=[
                        Stack(
                            direction="row",
                            gap="sm",
                            align="center",
                            children=[
                                Text(
                                    text="Your cart",
                                    text_style="title",
                                    heading=1,
                                ),
                                cart_badge(cart),
                            ],
                        ),
                        cart_items(cart, locale),
                        Divider(),
                        TextField(
                            value=state("promo"),
                            label="Promo code",
                            placeholder="Try SAVE10",
                            error=state("promoError"),
                            on_submit=apply_promo,
                        ),
                        Button(
                            label="Apply promo",
                            busy=state("applying"),
                            on_press=apply_promo,
                        ),
                        cart_total(cart, locale),
                        Button(
                            label="Size guide",
                            variant="outline",
                            on_press=navigate("/size-guide", presentation="sheet"),
                        ),
                        Button(
                            label="Reset demo cart",
                            tone="muted",
                            variant="text",
                            on_press=server("cart.reset"),
                        ),
                    ],
                )
            ],
        ),
        state={"promo": "", "promoError": "", "applying": False},
        channels=[cart_channel(ctx.user.id)],
        theme=THEME,
        meta={
            "title": "Cart",
            "head": {
                "description": "Review your cart and apply a promo code.",
                "robots": "noindex",
            },
        },
    )


class SkuArgs(BaseModel):
    sku: str


@cart.event("cart.remove")
async def remove(ctx, args: SkuArgs):
    u = user_data(ctx.user.id)
    u.cart = [s for s in u.cart if s != args.sku]
    cart = cart_of(ctx.user.id)
    await publish_cart(ctx.user.id)
    locale = ctx.client.locale
    return [
        # The row may already be gone (removed on another device), so don't force a refresh.
        ops.remove(f"item-{args.sku}", if_exists=True, animate=True)
        if cart.items
        else ops.replace(cart_items(cart, locale)),
        ops.replace(cart_total(cart, locale)),
        ops.replace(cart_badge(cart)),
        toast_show(text="Removed"),
    ]


class PromoState(BaseModel):
    promo: str


@cart.event("cart.applyPromo", state=PromoState)
async def apply_promo(ctx):
    code = ctx.state.promo.strip().upper()
    if code not in PROMOS:
        return [
            ops.set_state(
                {"promoError": f'"{code}" isn\'t a valid code' if code else "Enter a code"}
            )
        ]
    user_data(ctx.user.id).promo = code
    await publish_cart(ctx.user.id)
    return [
        ops.set_state({"promo": "", "promoError": ""}),
        ops.replace(cart_total(cart_of(ctx.user.id), ctx.client.locale)),
        toast_show(text="Promo applied", tone="success"),
    ]


@cart.event("cart.reset")
async def reset(ctx):
    u = user_data(ctx.user.id)
    u.cart = ["tee", "mug", "socks"]
    u.promo = None
    await publish_cart(ctx.user.id)
    return [refresh()]


@app.route("/size-guide").view
async def size_guide(ctx):
    rows = ["S — 34-36", "M — 38-40", "L — 42-44", "XL — 46-48"]
    return Document(
        root=Screen(
            id="root",
            title="Size guide",
            children=[
                Stack(
                    gap="sm",
                    padding="lg",
                    children=[
                        Text(text="Size guide", text_style="title", heading=1),
                        [Text(text=row) for row in rows],
                        Button(label="Done", on_press=back()),
                    ],
                )
            ],
        ),
        theme=THEME,
    )


# ── std Region: a page loads another view of this server in its own request ──

# The count lives in this process, for the demo only.
presses = 0


def presses_row():
    return Stack(
        id="root",
        direction="row",
        gap="md",
        align="center",
        children=[
            Text(id="presses-count", text=f"Pressed {presses} times"),
            Button(id="presses-add", label="Press", on_press=server("presses.add")),
        ],
    )


presses_route = app.route("/regions/presses")


@presses_route.view
async def presses_view(ctx):
    return Document(root=presses_row(), meta={"head": {"robots": "noindex"}})


@presses_route.event("presses.add")
async def add_press(ctx):
    global presses
    presses += 1
    return [ops.replace(presses_row())]


@app.route("/region").view
async def region_page(ctx):
    return Document(
        root=Screen(
            id="root",
            title="Region",
            children=[
                Stack(
                    gap="md",
                    padding="lg",
                    children=[
                        Text(text="Region", text_style="title", heading=1),
                        Text(
                            text="The counter below is another view of this server, loaded in its "
                            "own request. Its button sends its event to that view."
                        ),
                        Region(id="presses", path="/regions/presses", min_height=44),
                    ],
                )
            ],
        ),
        theme=THEME,
    )


# ── Sign-up form: validation rules live only on the server ──────────────────


signup = app.route("/signup")


@signup.view
async def signup_view(ctx):
    return Document(
        root=Screen(
            id="root",
            title="Sign up",
            children=[
                Stack(
                    gap="md",
                    padding="lg",
                    children=[
                        Text(
                            text="Create an account",
                            text_style="title",
                            heading=1,
                        ),
                        TextField(
                            value=state("email"),
                            label="Email",
                            placeholder="you@example.com",
                            error=state("emailError"),
                        ),
                        TextField(
                            value=state("password"),
                            label="Password",
                            secure=True,
                            error=state("passwordError"),
                        ),
                        Button(
                            id="signup",
                            label="Create account",
                            busy=state("submitting"),
                            on_press=server(
                                "auth.signup",
                                send=["email", "password"],
                                pending="submitting",
                                concurrency="drop",
                            ),
                        ),
                    ],
                )
            ],
        ),
        state={
            "email": "",
            "password": "",
            "emailError": "",
            "passwordError": "",
            "submitting": False,
        },
        theme=THEME,
    )


class SignupState(BaseModel):
    email: str
    password: str


EMAIL = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")


@signup.event("auth.signup", state=SignupState)
async def do_signup(ctx):
    state = ctx.state
    u = user_data(ctx.user.id)
    email_error = (
        "Enter a valid email"
        if not EMAIL.match(state.email)
        else "That email is already registered"
        if state.email.lower() in u.accounts
        else ""
    )
    password_error = "Use at least 8 characters" if len(state.password) < 8 else ""
    if email_error or password_error:
        return [ops.set_state({"emailError": email_error, "passwordError": password_error})]
    u.accounts = u.accounts | {state.email.lower()}
    email = quote(state.email, safe="-_.!~*'()")  # encodeURIComponent
    return [navigate(f"/welcome?email={email}", replace=True)]


@app.route("/welcome").view
async def welcome(ctx):
    return Document(
        root=Screen(
            id="root",
            title="Welcome",
            children=[
                Stack(
                    gap="md",
                    padding="lg",
                    children=[
                        Text(text="Welcome!", text_style="display", heading=1),
                        Text(text=f"Signed up as {ctx.query.get('email') or 'you'}."),
                        Button(
                            label="Go shopping",
                            on_press=navigate("/cart", replace=True),
                        ),
                    ],
                )
            ],
        ),
        theme=THEME,
    )


# ── Feed: infinite scroll, windowed to 5 live pages, likes bound to state ───────

WINDOW = 5


def like_label(p: Post, liked: bool) -> str:
    return f"♥ {p.likes + (1 if liked else 0)}"


def like_action(p: Post, liked: bool):
    """The like action for a post currently `liked`. Its preview shows the label the tap will
    produce (the opposite), and the response re-arms it for the new value."""
    return server(
        "post.setLike",
        args={"id": p.id},
        send=[f"liked-{p.id}"],
        concurrency="latest",
        concurrency_key=f"like-{p.id}",
        optimistic=[ops.update(f"like-{p.id}", props={"label": like_label(p, not liked)})],
    )


def post_row(p: Post, liked: bool):
    return ListItem(
        id=f"post-{p.id}",
        title=f"@{p.author}",
        subtitle=p.text,
        children=[
            # `checked` is bound to state, so the box flips at once; the optimistic preview
            # updates the count in the same frame.
            Checkbox(
                id=f"like-{p.id}",
                label=like_label(p, liked),
                checked=state(f"liked-{p.id}"),
                a11y_label=f"Like post {p.id}",
                on_change=like_action(p, liked),
            )
        ],
    )


def feed_page(n: int, likes: set[int]):
    return Stack(id=f"page-{n}", gap="sm", children=[post_row(p, p.id in likes) for p in page(n)])


def placeholder(n: int):
    return PagePlaceholder(
        id=f"page-{n}",
        estimated_height=1600,
        on_appear=server("feed.page", args={"page": n}, once=True),
    )


def more(next_page: int):
    return (
        server("feed.more", args={"page": next_page}, concurrency="drop")
        if next_page < FEED_PAGES
        else None
    )


def like_state(pages: list[int], likes: set[int]) -> dict[str, bool]:
    """Like labels read state, so the like buttons for every visible post live in state."""
    return {f"liked-{p.id}": p.id in likes for n in pages for p in page(n)}


feed = app.route("/feed")


@feed.view
async def feed_view(ctx):
    likes = user_data(ctx.user.id).likes
    return Document(
        root=Screen(
            id="root",
            title="Feed",
            children=[
                List(
                    id="feed",
                    gap="md",
                    on_end_reached=more(1),
                    slots={"header": Text(text="Feed", text_style="title", heading=1)},
                    children=[feed_page(0, likes)],
                )
            ],
        ),
        state=like_state([0], likes),
        theme=THEME,
    )


class PageArgs(BaseModel):
    page: int = Field(ge=0)


@feed.event("feed.more")
async def feed_more(ctx, args: PageArgs):
    n = args.page
    likes = user_data(ctx.user.id).likes
    return [
        ops.set_state(like_state([n], likes)),
        # Append page n, keep at most WINDOW real pages (the oldest becomes a placeholder with
        # the same id), and point endReached at the next page.
        *feed_window(
            list_id="feed",
            page=n,
            node=feed_page(n, likes),
            max_pages=WINDOW,
            placeholder=placeholder,
            end_reached=more(n + 1),
        ),
    ]


@feed.event("feed.page")
async def feed_page_event(ctx, args: PageArgs):
    n = args.page
    likes = user_data(ctx.user.id).likes
    return [
        ops.set_state(like_state([n], likes)),
        ops.replace(feed_page(n, likes), if_exists=True),
    ]


class LikeArgs(BaseModel):
    id: int = Field(ge=0)


@feed.event("post.setLike", state=dict[str, bool])
async def set_like(ctx, args: LikeArgs):
    liked = ctx.state.get(f"liked-{args.id}") is True
    u = user_data(ctx.user.id)
    u.likes = u.likes | {args.id} if liked else u.likes - {args.id}
    p = post(args.id)
    # The response confirms the state and the label, and re-arms the preview for the next tap.
    return [
        ops.set_state({f"liked-{args.id}": liked}),
        ops.update(
            f"like-{args.id}",
            props={"label": like_label(p, liked)},
            on={"change": like_action(p, liked)},
        ),
    ]
