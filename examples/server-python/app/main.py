"""FastAPI app serving the Viewdat example on port 8788 (the TypeScript server uses 8787)."""

from __future__ import annotations

from fastapi import FastAPI

from .ui import app as viewdat_app

# `lifespan` records the event loop and closes stream connections on shutdown: FastAPI's
# lifespan events don't reach the mounted Viewdat app.
api = FastAPI(title="Viewdat example (Python)", lifespan=viewdat_app.lifespan)


@api.get("/healthz")
def healthz() -> dict[str, bool]:
    return {"ok": True}


# Views live at the root, as in the TypeScript example; mount at "/ui" in a real app. CORS is
# the Viewdat app's own (`App(cors=...)` in ui.py).
api.mount("/", viewdat_app.asgi())


def run() -> None:
    # Development server: localhost only (HOST=0.0.0.0 for a phone on the LAN; the explicit port beats PORT).
    print("viewdat example server (python) on http://localhost:8788")
    viewdat_app.serve(port=8788, asgi=api)
