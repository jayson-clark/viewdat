"""The interop app, Python. Env: PORT, REDIS_URL, PREFIX, SECRET, CATALOG (the exported catalog JSON)."""

import os

import uvicorn
from pydantic import BaseModel
from viewdat import App, StreamOptions, node, ops, section, server
from viewdat.redis import RedisBackend
from starlette.applications import Starlette
from starlette.responses import JSONResponse
from starlette.routing import Mount, Route

renders = 0
app = App(
    os.environ["CATALOG"],
    mode="production",
    auth=lambda req: req.headers.get("authorization") or "anon",
    seal_keys=[("k1", os.environ["SECRET"])],
    stream=StreamOptions(backend=RedisBackend(os.environ["REDIS_URL"], prefix=os.environ["PREFIX"])),
)


class Buy(BaseModel):
    sku: str
    qty: int


@app.channel("room/:id")
def room(ctx, id):
    return True


@app.section("greeting", varies=["locale"])
def greeting(ctx):
    global renders
    renders += 1
    return node("Text", props={"text": "hello"})


def home(ctx):
    buy = server("item.buy", args={"qty": 2, "sku": "A"}, seal=True)
    return {"root": node("Stack", id="root", children=[node("Button", id="buy", props={"label": "Buy"}, on={"press": buy})])}


def buy(ctx, args: Buy):
    return [ops.set_state({"bought": args.sku})]


# The same sealed button on `/` and on a percent-encoded, non-ASCII route (`/caf%C3%A9`, routed as `/café`).
for path in ("/", "/café"):
    route = app.route(path)
    route.view(home)
    route.event("item.buy", sealed=True)(buy)


async def get_renders(request):
    return JSONResponse({"renders": renders})


async def publish(request):
    q = request.query_params
    batch = [ops.set_state({"n": int(q["n"])}), ops.replace(section("greeting", id="greeting"))]
    return JSONResponse({"seq": await app.publish(q["channel"], batch)})


api = Starlette(
    routes=[Route("/_interop/renders", get_renders), Route("/_interop/publish", publish, methods=["POST"]), Mount("/", app.asgi())],
    lifespan=app.lifespan,
)
uvicorn.run(api, host="127.0.0.1", port=int(os.environ["PORT"]), log_level="warning")
