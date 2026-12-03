import { afterEach, describe, expect, it, vi } from "vitest";
import { request } from "node:http";
import { connect as tcp } from "node:net";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type DevtoolsServer, startDevtoolsServer } from "@viewdat/devtools/server";

const uiDir = mkdtempSync(join(tmpdir(), "devtools-ui-"));
writeFileSync(join(uiDir, "index.html"), "<!doctype html><title>ui</title>");

let server: DevtoolsServer | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

/** A socket whose messages are queued so tests can await them in order. */
function connect(url: string, headers?: Record<string, string>) {
  const ws = new WebSocket(url, { headers } as never);
  const queue: any[] = [];
  const waiters: ((m: any) => void)[] = [];
  ws.onmessage = (e) => (waiters.shift() ?? ((m) => queue.push(m)))(JSON.parse(String(e.data)));
  const opened = new Promise<void>((ok, fail) => {
    ws.onopen = () => ok();
    ws.onerror = () => fail(new Error("socket failed"));
  });
  const next = () => (queue.length ? Promise.resolve(queue.shift()) : new Promise<any>((r) => waiters.push(r)));
  return { ws, opened, next };
}

describe("devtools server", () => {
  it("serves the UI over HTTP and 404s elsewhere", async () => {
    server = await startDevtoolsServer({ port: 0, uiDir });
    const res = await fetch(server.url);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(await res.text()).toContain("<title>ui</title>");
    expect((await fetch(`${server.url}/nope.js`)).status).toBe(404);
    expect((await fetch(`${server.url}/..%2f..%2fetc/passwd`)).status).toBe(403);
  });

  it("fans bridge messages out to UI sockets, with replay for late UIs", async () => {
    server = await startDevtoolsServer({ port: 0, uiDir });
    const base = `ws://127.0.0.1:${server.port}`;
    const ui = connect(`${base}/ui`);
    await ui.opened;
    expect(await ui.next()).toEqual({ v: 1, type: "apps", apps: [] });

    const app = connect(`${base}/bridge`);
    await app.opened;
    app.ws.send(JSON.stringify({ v: 1, type: "hello", app: "demo", platform: "web" }));
    expect(await ui.next()).toEqual({ v: 1, type: "apps", apps: [{ id: 1, app: "demo", platform: "web" }] });

    const event = { v: 1, type: "event", t: 5, event: { type: "diagnostic", code: "c", message: "m" } };
    app.ws.send(JSON.stringify({ v: 1, type: "snapshot", t: 4, inspect: { views: [] } }));
    app.ws.send(JSON.stringify(event));
    expect(await ui.next()).toMatchObject({ type: "msg", app: 1, msg: { type: "snapshot" } });
    expect(await ui.next()).toEqual({ v: 1, type: "msg", app: 1, msg: event });

    // a UI that connects later gets the app list, the recent events, then the latest snapshot (it must end on it)
    const late = connect(`${base}/ui`);
    await late.opened;
    expect((await late.next()).apps).toHaveLength(1);
    expect((await late.next()).msg).toEqual(event);
    expect((await late.next()).msg.type).toBe("snapshot");

    // the app leaving updates the list
    app.ws.close();
    expect(await ui.next()).toEqual({ v: 1, type: "apps", apps: [] });
    ui.ws.close();
    late.ws.close();
  });

  it("ignores messages before hello and malformed ones", async () => {
    server = await startDevtoolsServer({ port: 0, uiDir });
    const base = `ws://127.0.0.1:${server.port}`;
    const ui = connect(`${base}/ui`);
    await ui.opened;
    await ui.next();
    const app = connect(`${base}/bridge`);
    await app.opened;
    app.ws.send("not json");
    app.ws.send(JSON.stringify({ v: 1, type: "event", t: 1, event: {} }));
    app.ws.send(JSON.stringify({ v: 1, type: "hello", app: "a", platform: "web" }));
    expect((await ui.next()).type).toBe("apps"); // nothing arrived before the hello
    ui.ws.close();
    app.ws.close();
  });

  it("rejects cross-origin UI sockets and foreign Host headers", async () => {
    server = await startDevtoolsServer({ port: 0, uiDir });
    const evil = connect(`ws://127.0.0.1:${server.port}/ui`, { Origin: "http://evil.example" });
    await expect(evil.opened).rejects.toThrow();
    const same = connect(`ws://127.0.0.1:${server.port}/ui`, { Origin: `http://127.0.0.1:${server.port}` });
    await same.opened;
    same.ws.close();
    const status = await new Promise<number>((ok) =>
      request({ port: server!.port, host: "127.0.0.1", headers: { Host: "evil.example" } }, (res) => (res.resume(), ok(res.statusCode!))).end(),
    );
    expect(status).toBe(403);
  });

  it("rejects other domains in Host when it listens on every address", async () => {
    server = await startDevtoolsServer({ port: 0, uiDir, host: "0.0.0.0" });
    const status = (Host: string) =>
      new Promise<number>((ok) => request({ port: server!.port, host: "127.0.0.1", headers: { Host } }, (res) => (res.resume(), ok(res.statusCode!))).end());
    expect(await status("rebound.example:7357")).toBe(403);
    expect(await status("192.168.1.20:7357")).toBe(200);
    expect(await status("[fe80::1]:7357")).toBe(200);
  });

  /** A raw HTTP request, for paths and headers the fetch API refuses to send. */
  const raw = (port: number, head: string) =>
    new Promise<string>((ok) => {
      const sock = tcp(port, "127.0.0.1", () => sock.write(`${head}\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`));
      let data = "";
      sock.on("data", (d) => (data += d));
      sock.on("close", () => ok(data));
    });

  it("answers 400 to a malformed URL and keeps serving", async () => {
    server = await startDevtoolsServer({ port: 0, uiDir });
    expect(await raw(server.port, "GET /%E0%A4%A HTTP/1.1")).toMatch(/^HTTP\/1\.1 400/);
    expect((await fetch(server.url)).status).toBe(200);
  });

  it("refuses a null or malformed Origin on both sockets and keeps serving", async () => {
    server = await startDevtoolsServer({ port: 0, uiDir });
    const base = `ws://127.0.0.1:${server.port}`;
    for (const path of ["ui", "bridge"]) {
      for (const origin of ["null", "not a url", "http://"]) {
        await expect(connect(`${base}/${path}`, { Origin: origin }).opened).rejects.toThrow();
      }
    }
    await connect(`${base}/bridge`).opened;
    expect((await fetch(server.url)).status).toBe(200);
  });

  it("lets only no-Origin, loopback and listed origins onto /bridge", async () => {
    server = await startDevtoolsServer({ port: 0, uiDir, allowOrigins: ["http://192.168.1.5:5173"] });
    const base = `ws://127.0.0.1:${server.port}/bridge`;
    for (const origin of ["http://localhost:5173", "http://127.0.0.1:3000", "http://[::1]:3000", "http://192.168.1.5:5173"]) {
      const c = connect(base, { Origin: origin });
      await c.opened;
      c.ws.close();
    }
    for (const origin of ["https://evil.example", "http://192.168.1.6:5173", "http://192.168.1.5:9999"]) {
      await expect(connect(base, { Origin: origin }).opened).rejects.toThrow();
    }
    await connect(base).opened; // React Native and Node send none
  });

  it("closes a bridge message over 1 MiB", async () => {
    server = await startDevtoolsServer({ port: 0, uiDir });
    const app = connect(`ws://127.0.0.1:${server.port}/bridge`);
    await app.opened;
    const closed = new Promise<void>((ok) => (app.ws.onclose = () => ok()));
    app.ws.send(JSON.stringify({ v: 1, type: "hello", app: "big", platform: "web", pad: "x".repeat(1024 * 1024) }));
    await closed;
  });

  it("keeps the replay under its byte cap", async () => {
    server = await startDevtoolsServer({ port: 0, uiDir });
    const base = `ws://127.0.0.1:${server.port}`;
    const app = connect(`${base}/bridge`);
    await app.opened;
    app.ws.send(JSON.stringify({ v: 1, type: "hello", app: "a", platform: "web" }));
    const pad = "x".repeat(900_000);
    for (let i = 0; i < 12; i++) app.ws.send(JSON.stringify({ v: 1, type: "event", t: i, event: { type: "diagnostic", code: `c${i}`, message: pad } }));
    app.ws.send(JSON.stringify({ v: 1, type: "snapshot", t: 99, inspect: { views: [] } }));
    await new Promise((r) => setTimeout(r, 300));
    const late = connect(`${base}/ui`);
    await late.opened;
    await late.next(); // apps
    const codes: string[] = [];
    for (let m = await late.next(); m.msg.type !== "snapshot"; m = await late.next()) codes.push(m.msg.event.code);
    expect(codes.length).toBeGreaterThan(0);
    expect(codes.length).toBeLessThanOrEqual(8); // 8 MB of ~0.9 MB events
    expect(codes.at(-1)).toBe("c11");
    app.ws.close();
    late.ws.close();
  });

  it("keeps connections that answer its pings", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      server = await startDevtoolsServer({ port: 0, uiDir });
      const ui = connect(`ws://127.0.0.1:${server.port}/ui`);
      await ui.opened;
      for (let i = 0; i < 3; i++) {
        vi.advanceTimersByTime(30_000);
        await new Promise((r) => setTimeout(r, 50)); // the pong
      }
      expect(ui.ws.readyState).toBe(WebSocket.OPEN);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps at most 16 apps, dropping the oldest", async () => {
    server = await startDevtoolsServer({ port: 0, uiDir });
    const base = `ws://127.0.0.1:${server.port}`;
    const ui = connect(`${base}/ui`);
    await ui.opened;
    await ui.next();
    const apps = [];
    let last: any;
    for (let i = 0; i < 17; i++) {
      const a = connect(`${base}/bridge`);
      await a.opened;
      a.ws.send(JSON.stringify({ v: 1, type: "hello", app: `app${i}`, platform: "web" }));
      last = await ui.next();
      apps.push(a);
    }
    expect(last.apps).toHaveLength(16);
    expect(last.apps[0].app).toBe("app1");
    for (const a of apps) a.ws.close();
    ui.ws.close();
  });

  it("drops a UI socket that stops reading", async () => {
    server = await startDevtoolsServer({ port: 0, uiDir });
    const port = server.port;
    // a raw UI socket that never reads
    const slow = tcp(port, "127.0.0.1");
    await new Promise<void>((ok) => slow.once("connect", ok));
    slow.write(
      `GET /ui HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n\r\n`,
    );
    await new Promise((r) => setTimeout(r, 100));
    slow.pause();
    const app = connect(`ws://127.0.0.1:${port}/bridge`);
    await app.opened;
    app.ws.send(JSON.stringify({ v: 1, type: "hello", app: "a", platform: "web" }));
    const pad = "x".repeat(900_000);
    const total = 80;
    for (let i = 0; i < total; i++) {
      app.ws.send(JSON.stringify({ v: 1, type: "event", t: i, event: { type: "diagnostic", code: `c${i}`, message: pad } }));
      await new Promise((r) => setTimeout(r, 5));
    }
    await new Promise((r) => setTimeout(r, 200));
    let received = 0;
    slow.on("data", (d) => (received += d.length));
    const closed = new Promise<void>((ok) => slow.on("close", () => ok()));
    slow.resume();
    await closed;
    // terminated well before everything was sent (~72 MB)
    expect(received).toBeLessThan(total * 900_000);
    app.ws.close();
  });
});
