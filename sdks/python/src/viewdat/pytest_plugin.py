"""pytest plugin. It is opt-in, so installing viewdat doesn't add fixtures to every pytest run:
enable it with ``pytest -p viewdat.pytest_plugin``, ``addopts = "-p viewdat.pytest_plugin"`` in
your pytest configuration, or ``pytest_plugins = ["viewdat.pytest_plugin"]`` in a top-level
``conftest.py``.

Define a ``viewdat_app`` fixture returning your ``App``; the ``viewdat`` fixture is then a
``viewdat.testing.TestClient`` for it. Its methods are async: mark the test ``@pytest.mark.anyio``
(or use your own async plugin)::

    @pytest.fixture
    def viewdat_app():
        return app

    @pytest.mark.anyio
    async def test_cart(viewdat):
        res = await viewdat.view("/cart", user=User("u1"))
        assert res.find("cart-total")["props"]["text"] == "$24.00"
"""

from __future__ import annotations

from typing import TYPE_CHECKING

import pytest

from .testing import TestClient

if TYPE_CHECKING:
    from ._app import App


@pytest.fixture
def viewdat(viewdat_app: App) -> TestClient:
    """A ``TestClient`` for ``viewdat_app``."""
    return TestClient(viewdat_app)
