// A load-generator worker thread: it owns a share of the clients, so one event loop doesn't bound the measurement.
import { parentPort, workerData } from "node:worker_threads";
import { Agent } from "node:http";
import { StreamClient } from "./client.mjs";
import { now } from "./lib.mjs";

let clients = [];
const refreshAgent = new Agent({ keepAlive: true, maxSockets: 64 });

parentPort.on("message", async (m) => {
  if (m.type === "init") {
    clients = m.clients.map((c) => new StreamClient({ ...c, refreshAgent, refreshPort: c.refreshPort }));
    parentPort.postMessage({ type: "ready", worker: workerData.id });
  } else if (m.type === "connect") {
    // `window` connects in flight at once; a failure is recorded, not retried.
    const t0 = now();
    const helloMs = [];
    let failed = 0;
    let retries = 0;
    let next = 0;
    const lane = async () => {
      while (next < clients.length) {
        const c = clients[next++];
        // A local ephemeral-port collision (EADDRNOTAVAIL) is the load generator's limit, not the server's: retry it.
        for (let attempt = 0; ; attempt++) {
          try {
            helloMs.push(await c.connect());
            break;
          } catch {
            if (c.failures.at(-1) === "EADDRNOTAVAIL" && attempt < 20) {
              retries++;
              c.failures.pop();
              c.streak = null;
              await new Promise((r) => setTimeout(r, 50));
            } else {
              failed++;
              break;
            }
          }
        }
      }
    };
    await Promise.all(Array.from({ length: m.window }, lane));
    parentPort.postMessage({ type: "connected", ok: helloMs.length, failed, retries, helloMs, t0, t1: now() });
  } else if (m.type === "enableReconnect") {
    for (const c of clients) c.reconnect = true;
    parentPort.postMessage({ type: "ack" });
  } else if (m.type === "collect") {
    parentPort.postMessage({ type: "results", results: clients.map((c) => c.result()), open: clients.filter((c) => c.connected).length });
  } else if (m.type === "open") {
    parentPort.postMessage({ type: "open", open: clients.filter((c) => c.connected).length });
  } else if (m.type === "close") {
    for (const c of clients) c.close();
    refreshAgent.destroy();
    parentPort.postMessage({ type: "closed" });
  }
});
