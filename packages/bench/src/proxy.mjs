// A minimal round-robin TCP proxy for the restart storm: it hands each accepted connection to the next live
// backend and pipes bytes both ways. It knows nothing about HTTP (SSE needs none), skips a backend whose
// connect just failed, and closes a client's socket when its backend's closes, as a real load balancer does.
//
//   LISTEN=9001,9002 BACKENDS=8001,8002,8003 node src/proxy.mjs
import { createConnection, createServer } from "node:net";

const backends = process.env.BACKENDS.split(",").map((p) => ({ port: Number(p), downUntil: 0 }));
let next = 0;

function connectBackend(client, tried = 0) {
  if (tried >= backends.length) return client.destroy();
  const now = Date.now();
  // Prefer a backend not marked down; when all are, try them anyway.
  let b;
  for (let i = 0; i < backends.length; i++) {
    const cand = backends[next++ % backends.length];
    if (cand.downUntil <= now || tried > 0) {
      b = cand;
      break;
    }
  }
  b ??= backends[next++ % backends.length];
  const up = createConnection({ host: "127.0.0.1", port: b.port });
  up.setNoDelay(true);
  up.once("connect", () => {
    up.removeListener("error", onConnectError);
    client.pipe(up);
    up.pipe(client);
    up.on("error", () => client.destroy());
    client.on("error", () => up.destroy());
    up.on("close", () => client.destroy());
    client.on("close", () => up.destroy());
  });
  const onConnectError = () => {
    b.downUntil = Date.now() + 500;
    up.destroy();
    connectBackend(client, tried + 1);
  };
  up.once("error", onConnectError);
}

let ready = 0;
const ports = process.env.LISTEN.split(",").map(Number);
for (const port of ports) {
  const server = createServer({ noDelay: true, pauseOnConnect: true }, (client) => {
    client.on("error", () => {});
    connectBackend(client);
  });
  server.listen(port, "127.0.0.1", 4096, () => {
    if (++ready === ports.length) console.log("ready");
  });
}
process.on("SIGTERM", () => process.exit(0));
