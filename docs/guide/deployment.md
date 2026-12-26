# Deployment

How to run Viewdat in production. The SDK options mentioned here are described in the [server guide](server.md).

## The two tiers

| Tier | Serves | Runs on |
|---|---|---|
| **Request tier** | Views and events | Anything: serverless, edge, containers |
| **Stream tier** | `GET /_viewdat/stream`, for live updates | Long-running processes |

- **No channels, no stream tier.** Without a registered channel, `/_viewdat/stream` is a `404`, and you deploy only the request tier.
- **One process can serve both.** Split them to run the request tier on serverless or to scale it separately, by routing `/_viewdat/stream` to the stream pool.
- **Publishers don't need the stream tier.** With Redis, any process can publish: a request handler, a job, or a webhook, in any of the three SDKs.
- **Share the state you add.** With several instances, a `dedupe` store must live in shared storage.

## HTTP/2 or HTTP/3

Terminate TLS at a proxy that speaks HTTP/2 or HTTP/3 to browsers. Each client keeps one stream connection open, and over HTTP/1.1 a browser allows only about six connections per origin, shared by all tabs. The hop from the proxy to your process can stay HTTP/1.1.

## Redis

**When.** One stream instance needs no Redis: the default `MemoryBackend` is enough. Use Redis to run more than one, to publish from other processes, or to keep the replay buffer across restarts. Never run `MemoryBackend` on several instances: a publish reaches only the clients connected to the instance that published.

**Setup.** Redis 7.0 or later, or Valkey, as a **single primary** (replicas are fine). Redis Cluster is not supported. All instances use the same URL and `prefix`. Give each app and environment its own prefix.

```ts
import { createApp } from "@viewdat/server";
import { RedisBackend } from "@viewdat/server/redis";   // npm install redis

const app = createApp({ catalog, auth, stream: { backend: new RedisBackend({ url: process.env.REDIS_URL, prefix: "shop-prod" }) } });
```

```python
from viewdat.redis import RedisBackend                  # pip install "viewdat[redis]"
app = App(catalog=CATALOG, auth=auth, stream=StreamOptions(backend=RedisBackend(os.environ["REDIS_URL"], prefix="shop-prod")))
```

```rust
let backend = RedisBackend::connect(&std::env::var("REDIS_URL")?, "shop-prod").await?;   // feature `redis`
let app = App::new(catalog()).stream(StreamOptions::new().backend(backend.clone()));
```

**Server settings.**

- **`maxmemory-policy noeviction`.** An evicted key makes every client of that channel refresh. Use a Redis dedicated to Viewdat, not a shared cache.
- **`maxmemory` with headroom.** A full Redis rejects writes, so publishes fail. Alert well before the limit.
- **`min-replicas-to-write 1`** when you run replicas. It limits how many updates a failover can lose.

**Failover.** Point every instance at the address of the current primary, never at a reader endpoint. Publishes fail during a failover (in TypeScript, after at most 5 seconds without a connection), so a handler should log a failed publish rather than fail the event. Instances reconnect by themselves, and clients that missed something refresh. If Redis loses its data, every connected client refreshes, spread over `recoveryWindow` (3 s).

**Memory.** Replay logs take most of it. A channel with listeners keeps its last 1,000 batches, or the last 2 minutes if that is more, until 24 hours after its last publish. Without listeners it keeps 2 minutes. To estimate the worst case, multiply busy channels × 1,000 × the average batch size. Publishing [section references](server.md#live-updates) keeps batches small, and the backend's `replay` option lowers the count. Rendered messages are also cached, for 30 s.

## Proxies and load balancers

Route `/_viewdat/stream` to the stream tier, and everything else to the request tier. If the app is mounted under a path, the prefix comes first (`/ui/_viewdat/stream`). For the stream location:

- **Turn buffering off**, so messages aren't held back.
- **Set idle and read timeouts to 60 s or more.** The server pings idle connections every 20 s (`pingInterval`), and a shorter timeout cuts healthy streams.
- **Sticky sessions aren't needed.** Use round-robin or least-connections.

In TypeScript on Node, also set [`publicUrl`](../../sdks/typescript/README.md#serving) to your public origin, so the `Host` header isn't trusted.

```nginx
upstream viewdat_stream { server 10.0.1.10:8787; server 10.0.1.11:8787; }

server {
  listen 443 ssl;
  http2 on;                                  # nginx 1.25.1 or later

  location /_viewdat/stream {
    proxy_pass http://viewdat_stream;
    proxy_http_version 1.1;
    proxy_set_header Connection "";
    proxy_set_header Host $host;
    proxy_buffering off;
    proxy_read_timeout 75s;                  # above the 20 s ping
    send_timeout 60s;                        # a client that stopped reading
  }

  location / { proxy_pass http://viewdat_request; }   # the request tier
}
```

A client that stops reading is dropped by the SDK once its backlog is too large, but in Python and Rust the socket itself belongs to the HTTP server, which has no write timeout. Let the proxy close such connections (`send_timeout` in nginx) rather than serving streams to the internet directly.

On a managed load balancer, set the idle timeout to at least 60 s and enable HTTP/2 on the listener.

## Themes and CDNs

Cache `/_viewdat/themes/*` at the CDN like static assets, keyed on the path alone. [Themes](server.md#themes) are public, and a theme's content never changes under the same id, so there is nothing to purge.

## Graceful shutdown

Streams never end on their own, so a server that only stops accepting connections waits for them forever. On `SIGTERM` and `SIGINT`, close the streams first. `app.serve()` does this in every SDK, and cuts off responses that are still open 10 seconds later (`shutdownTimeout`, in ms; Python `shutdown_timeout`, in seconds; Rust `App::shutdown_timeout`). With your own server:

1. Call `drainStreams()`. It ends every stream on this instance, and new ones get `503 shutting_down` with `Retry-After: 1`.
2. Stop the HTTP server, which finishes the requests still running.
3. Close the Redis backend.

```ts
const server = createServer(toNodeListener(app, { publicUrl: "https://shop.example" })).listen(8787);

process.once("SIGTERM", () => {
  app.drainStreams();
  server.close(() => void backend.close());
  server.closeIdleConnections();
  setTimeout(() => process.exit(1), 10_000).unref();     // cut off what is still running
});
```

The [Python](../../sdks/python/README.md#fastapi-and-starlette) and [Rust](../../sdks/rust/README.md#serving) READMEs show the same for FastAPI and axum.

Clients reconnect to another instance after a short random delay, and receive what they missed from the replay buffer. One that was away too long refreshes instead.

## Limits

These stream options apply to each instance:

| Option | Default | Past the limit | Sizing |
|---|---|---|---|
| `maxConnections` | 10,000 | `503 overloaded` | Keep the open-file limit (`ulimit -n`) above it |
| `maxConnectionsPerUser` | 10 | `429 too_many_connections` | The tabs and devices one account has open. Anonymous connections aren't counted |
| `maxChannelsPerConnection` | 100 | Extra channels get `too_many_channels` | The channels of all the views open at once |
| `maxConcurrentRenders` | 100 | Later renders wait their turn | How many published batches may render at once, one per subscriber variant. Lower it if they overload your database |
| `maxReplay` | 1,000 batches | The client refreshes | The longest outage to replay through, per channel |
| `maxConnectionAge` | 1 h | The client reconnects, and is authorized again | How soon a revoked session must stop streaming |
| `maxBufferedBytes` | 1 MiB | A client that stopped reading is disconnected | Rarely changed. In a stream that is still opening, updates that wait for its first messages count too |
| `max_pending_deliveries` | 1,000 | `publish` waits | Rust only |

Connections close at a random point in the last tenth of `maxConnectionAge`, so they don't all reconnect together. `0` turns the age limit off.

Plan for losing an instance: the ones that remain must have room for its clients. Rendering published updates is usually the real limit, not the number of connections ([performance](performance.md)).

## Health checks and monitoring

The SDKs don't add a health route. Serve your own, outside the Viewdat mount. Don't probe `/_viewdat/stream`, which authenticates and stays open.

Expose `app.streamMetrics()` to your metrics system from an internal route:

```ts
export default (req: Request) => {
  const { pathname } = new URL(req.url);
  if (pathname === "/healthz") return new Response("ok");
  if (pathname === "/internal/stream-metrics") return Response.json(app.streamMetrics());
  return app.fetch(req);
};
```

What to watch, among [its fields](server.md#metrics):

| Metric | Look into |
|---|---|
| `connections` | Above 80% of `maxConnections` |
| `refused` | A steady rate outside deploys: you are at a limit |
| `reconnects` | A spike without a deploy: a proxy timeout, or a Redis failover |
| `replayMisses` | A growing share: clients are away too long, or Redis lost data |
| `rendersPerPublish.max` | Growth: a section's `varies` is too wide |
| `slowClosed` | A steady rate |

On Redis, watch `used_memory` against `maxmemory`, `evicted_keys` (it must stay 0), and replica lag.

## Kubernetes

```yaml
apiVersion: apps/v1
kind: Deployment
spec:
  strategy:
    rollingUpdate: { maxSurge: 25%, maxUnavailable: 0 }
  template:
    spec:
      terminationGracePeriodSeconds: 45
      containers:
        - name: stream
          env:
            - { name: VIEWDAT_MODE, value: production }
          readinessProbe:
            httpGet: { path: /healthz, port: 8787 }
            periodSeconds: 5
          lifecycle:
            preStop:
              sleep: { seconds: 10 }        # Kubernetes 1.30 or later; else `exec: sleep 10`
```

- **`preStop`** gives the Service time to stop routing to the pod before its streams close. Otherwise some clients reconnect to the same pod and have to try again.
- **`terminationGracePeriodSeconds`** must cover `preStop` plus the 10 s that running requests get.
- **`maxUnavailable: 0`** starts new pods before old ones go. Each pod that stops sends all of its clients to the others at once, so leave them [room](#limits).

## Serverless

Views and events run on serverless and edge platforms. Streams don't, because they stay open for hours. Run the stream tier on containers or VMs next to the functions, and route `/_viewdat/stream` there.

A function that publishes needs a TCP connection to the same Redis. The TypeScript SDK is tested on Node, Bun, and Deno, but not on Cloudflare Workers or Vercel Edge.

## Security

- **Run in production mode.** It is the default. In TypeScript, check that `NODE_ENV=development` isn't set on deployed servers. Each SDK logs its [mode](server.md#development-and-production-mode) at startup.
- **CORS.** Same-origin deployments and native apps need none. For a web app on another origin, use the SDK's [CORS helper](security.md#cors). Don't add a wildcard in the proxy: that turns off the CSRF defense.
- **Seal keys.** [Sealed args](security.md#sealed-args) need the same `sealKeys` on every request-tier instance, from your secret store. To rotate, add the new key **after** the current one and deploy everywhere. Then move it first and deploy again. Seals don't expire, so drop the old key only when no client can still hold a document sealed with it, including documents saved for offline use.
- **Editor endpoints stay off** unless an editor needs them. Anyone `authorizePreview` lets in can render any section with any params. Serve them on an internal host if you can.
- **Devtools are for development.** `viewdat devtools` has no authentication. It listens only on loopback by default.
- **Rate limiting.** The [limits](#limits) bound streams. Put rate limiting in front of views and events, as for any API.
