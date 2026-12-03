"""In-memory "database" for the example. Each user gets their own cart and likes."""

from __future__ import annotations

import math
import threading
from dataclasses import dataclass, field


@dataclass(frozen=True)
class Product:
    sku: str
    name: str
    price: int
    blurb: str
    #: The product picture's color (the example draws a flat swatch instead of shipping photos).
    color: str


PRODUCTS = [
    Product(
        "tee",
        "Viewdat T-shirt",
        2400,
        "Soft cotton, cut from the same pattern on every platform.",
        "2563eb",
    ),
    Product(
        "mug",
        "Server-driven mug",
        1400,
        "Holds 350 ml. The handle is rendered natively.",
        "15803d",
    ),
    Product("cap", "Op batch cap", 1900, "Six panels, applied atomically.", "b45309"),
    Product("socks", "Atomic socks", 900, "Two per pair. Never half-applied.", "dc2626"),
]


def product_image(p: Product) -> dict[str, object]:
    """A media value (the std `Image` and `ProductCard.image` shape): an inline SVG swatch, so
    the example needs no image host."""
    return {
        "src": (
            "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='320' height='200'"
            f"%3E%3Crect width='320' height='200' fill='%23{p.color}'/%3E%3C/svg%3E"
        ),
        "width": 320,
        "height": 200,
        "alt": p.name,
        "placeholder": {"color": f"#{p.color}"},
    }


PROMOS: dict[str, float] = {"SAVE10": 0.1, "HALF": 0.5}


@dataclass
class UserData:
    cart: list[str] = field(default_factory=lambda: ["tee", "mug", "socks"])
    promo: str | None = None
    likes: set[int] = field(default_factory=set)
    accounts: set[str] = field(default_factory=lambda: {"taken@example.com"})


# Shared mutable state. Sync views and sections run in worker threads
# (sync_handlers="thread"), so: every write happens in an async event handler (on the event
# loop) and replaces a value (`u.cart = [...]`, `u.likes = u.likes | {id}`) instead of mutating
# it in place, so a thread reading it always sees a consistent value; creating a user's entry
# takes the lock.
_users: dict[str, UserData] = {}
_users_lock = threading.Lock()


def user_data(id: str) -> UserData:
    u = _users.get(id)
    if u is None:
        with _users_lock:
            u = _users.get(id)
            if u is None:
                u = _users[id] = UserData()
    return u


@dataclass(frozen=True)
class Cart:
    items: list[Product]
    subtotal: int
    discount: int
    total: int
    promo: str | None


def cart_of(id: str) -> Cart:
    u = user_data(id)
    items = [next(p for p in PRODUCTS if p.sku == sku) for sku in u.cart]
    subtotal = sum(p.price for p in items)
    # JavaScript's Math.round (half up), as the TypeScript server does.
    discount = math.floor(subtotal * PROMOS[u.promo] + 0.5) if u.promo else 0
    return Cart(items, subtotal, discount, subtotal - discount, u.promo)


PAGE_SIZE = 20
FEED_PAGES = 50


@dataclass(frozen=True)
class Post:
    id: int
    author: str
    text: str
    likes: int


def post(id: int) -> Post:
    """Deterministic posts, so any page can be re-rendered without remembering anything."""
    authors = ["ada", "grace", "linus", "barbara", "ken"]
    return Post(
        id,
        authors[id % len(authors)],
        f"Post #{id}: server-driven UI is just data.",
        (id * 7) % 23,
    )


def page(n: int) -> list[Post]:
    return [post(n * PAGE_SIZE + i) for i in range(PAGE_SIZE)]
