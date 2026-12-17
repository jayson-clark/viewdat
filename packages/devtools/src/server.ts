import { type IncomingMessage, type ServerResponse, createServer } from "node:http";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { isIP } from "node:net";
import { extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocket, WebSocketServer } from "ws";
import { type AppInfo, WIRE_VERSION } from "./protocol.js";

/** Options for `startDevtoolsServer`. */
export interface DevtoolsServerOptions {
  /** Default 7357. 0 picks a free port. */
  port?: number;
  /** Default 127.0.0.1. Use 0.0.0.0 to reach it from a phone or an emulator. */
  host?: string;
  /** The built UI. Default: the package's `dist/ui`. */
  uiDir?: string;
  /**
   * Browser origins, besides loopback ones, allowed to connect an app to `/bridge` (for example the
   * dev server of a page opened on a LAN address: `http://192.168.1.5:5173`). React Native and Node
   * apps send no `Origin` and are always allowed. Anything else is refused.
   */
  allowOrigins?: readonly string[];
}

/** A running devtools server, as `startDevtoolsServer` returns it. */
export interface DevtoolsServer {
  readonly url: string;
  readonly port: number;
  readonly host: string;
  /** Stops the server and drops every app and UI connection. */
  close(): Promise<void>;
}

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
};

/** Messages kept per app so a UI that connects (or reloads) later still has context... */
const REPLAY = 1000;
/** ...and the most characters they may add up to. */
const REPLAY_CHARS = 8_000_000;
/** Largest bridge message accepted. */
const MAX_PAYLOAD = 1024 * 1024;
/** Apps kept at once; a new one beyond this drops the oldest. */
const MAX_APPS = 16;
/** A UI socket with more than this unsent is too slow to keep: it is dropped (the page reconnects). */
const MAX_UI_BUFFER = 16 * 1024 * 1024;

interface App extends AppInfo {
  socket: WebSocket;
  snapshot?: string;
  replay: string[];
  replayChars: number;
}

const isLoopback = (h: string) => h === "localhost" || h === "127.0.0.1" || h === "[::1]" || h.endsWith(".localhost");
const hostnameOf = (hostHeader: string) => hostHeader.replace(/:\d+$/, "").toLowerCase();
/** The parsed `Origin`, or null when it is not a URL (`Origin: null`, garbage). */
const parseOrigin = (origin: string): URL | null => {
  try {
    return new URL(origin);
  } catch {
    return null;
  }
};

/**
 * Serves the UI over HTTP, takes app connections on `/bridge`, and fans their messages out to UI
 * connections on `/ui`. It rejects `Host` headers that name another domain (DNS rebinding) and
 * cross-origin UI sockets, so a web page you visit can't read what your app sends.
 */
export async function startDevtoolsServer({ port = 7357, host = "127.0.0.1", uiDir, allowOrigins = [] }: DevtoolsServerOptions = {}): Promise<DevtoolsServer> {
  const extraOrigins = new Set(allowOrigins.map((o) => parseOrigin(o)?.origin ?? o));
  // `ui/` sits next to the built server.js; from source (tests) the build is at ../dist/ui.
  const beside = fileURLToPath(new URL("./ui/", import.meta.url));
  const root = resolve(uiDir ?? (existsSync(beside) ? beside : fileURLToPath(new URL("../dist/ui/", import.meta.url))));
  const apps = new Map<number, App>();
  const uis = new Set<WebSocket>();
  let nextId = 1;

  // A page that rebinds its own domain to this machine sends that domain as `Host`. An IP address can't be rebound.
  const allowedHost = (req: IncomingMessage) => {
    const name = hostnameOf(req.headers.host ?? "");
    return isLoopback(name) || name === host.toLowerCase() || isIP(name.replace(/^\[|\]$/g, "")) !== 0;
  };
  const appList = (): string =>
    JSON.stringify({ v: WIRE_VERSION, type: "apps", apps: [...apps.values()].map(({ id, app, platform }) => ({ id, app, platform })) });
  const toUi = (ui: WebSocket, text: string) => {
    if (ui.readyState !== WebSocket.OPEN) return;
    if (ui.bufferedAmount > MAX_UI_BUFFER) ui.terminate();
    else ui.send(text);
  };
  const toUis = (text: string) => {
    for (const ui of uis) toUi(ui, text);
  };
  /** A page may only bridge from this machine, or from an origin the user listed. No `Origin` (React Native, Node) is fine. */
  const bridgeOriginOk = (origin: string | undefined) => {
    if (origin === undefined) return true;
    const url = parseOrigin(origin);
    return url !== null && (isLoopback(url.hostname) || extraOrigins.has(url.origin));
  };
  const tagged = (id: number, raw: string) => `{"v":${WIRE_VERSION},"type":"msg","app":${id},"msg":${raw}}`;

  const http = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    if (!allowedHost(req)) return void res.writeHead(403).end("forbidden host");
    if (req.method !== "GET" && req.method !== "HEAD") return void res.writeHead(405).end();
    let pathname: string;
    try {
      pathname = decodeURIComponent((req.url ?? "/").split("?")[0]!);
    } catch {
      return void res.writeHead(400).end("bad request");
    }
    const file = normalize(join(root, pathname === "/" ? "index.html" : pathname));
    if (file !== root && !file.startsWith(root + sep)) return void res.writeHead(403).end();
    try {
      const body = await readFile(file);
      res.writeHead(200, { "content-type": TYPES[extname(file)] ?? "application/octet-stream", "cache-control": "no-cache" });
      res.end(req.method === "HEAD" ? undefined : body);
    } catch {
      let built = true;
      try {
        await readFile(join(root, "index.html"));
      } catch {
        built = false;
      }
      res.writeHead(built ? 404 : 503, { "content-type": "text/plain; charset=utf-8" });
      res.end(built ? "not found" : "The devtools UI is not built. Run: pnpm --filter @viewdat/devtools build:ui");
    }
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD });

  http.on("upgrade", (req, socket, head) => {
    const path = (req.url ?? "").split("?")[0];
    const origin = req.headers.origin;
    // The UI connects only from this server's own page; apps from the origins `bridgeOriginOk` allows.
    const ok =
      allowedHost(req) &&
      (path === "/bridge" ? bridgeOriginOk(origin) : path === "/ui" && (origin === undefined || parseOrigin(origin)?.host === req.headers.host));
    if (!ok) {
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      return void socket.destroy();
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      alive.add(ws);
      ws.on("pong", () => alive.add(ws));
      if (path === "/bridge") onBridge(ws);
      else onUi(ws);
    });
  });

  function onUi(ws: WebSocket) {
    uis.add(ws);
    ws.on("close", () => uis.delete(ws));
    ws.on("error", () => {});
    ws.send(appList());
    // History first, then the snapshot: the snapshot is the newest state, so the UI must end on it.
    for (const a of apps.values()) {
      for (const raw of a.replay) toUi(ws, tagged(a.id, raw));
      if (a.snapshot) toUi(ws, tagged(a.id, a.snapshot));
    }
  }

  function onBridge(ws: WebSocket) {
    let app: App | undefined;
    ws.on("error", () => {});
    ws.on("message", (data) => {
      const raw = data.toString();
      let m: { v?: unknown; type?: unknown; app?: unknown; platform?: unknown };
      try {
        m = JSON.parse(raw);
      } catch {
        return;
      }
      if (typeof m !== "object" || m === null || m.v !== WIRE_VERSION) return;
      if (m.type === "hello") {
        if (app) return;
        // Apps are dropped when they disconnect, so every one here is live: past the cap, the oldest goes.
        if (apps.size >= MAX_APPS) {
          const oldest = apps.values().next().value!;
          apps.delete(oldest.id);
          oldest.socket.terminate();
        }
        app = {
          id: nextId++,
          app: String(m.app ?? "app").slice(0, 100),
          platform: String(m.platform ?? "").slice(0, 40),
          socket: ws,
          replay: [],
          replayChars: 0,
        };
        apps.set(app.id, app);
        toUis(appList());
        return;
      }
      if (!app) return;
      if (m.type === "snapshot") app.snapshot = raw;
      else if (m.type === "event" || m.type === "truncated") {
        app.replay.push(raw);
        app.replayChars += raw.length;
        while (app.replay.length > REPLAY || app.replayChars > REPLAY_CHARS) app.replayChars -= app.replay.shift()!.length;
      } else return;
      toUis(tagged(app.id, raw));
    });
    ws.on("close", () => {
      if (app && apps.delete(app.id)) toUis(appList());
    });
  }

  // Drop connections that vanished without a close (a phone that left the network).
  const alive = new WeakSet<WebSocket>();
  const heartbeat = setInterval(() => {
    for (const ws of wss.clients) {
      if (!alive.delete(ws)) ws.terminate();
      else ws.ping();
    }
  }, 30_000);
  heartbeat.unref();

  await new Promise<void>((ok, fail) => {
    http.once("error", fail);
    http.listen(port, host, ok);
  });
  const address = http.address();
  const boundPort = typeof address === "object" && address ? address.port : port;
  const shown = host === "0.0.0.0" || host === "::" ? "localhost" : host.includes(":") ? `[${host}]` : host;

  return {
    url: `http://${shown}:${boundPort}`,
    port: boundPort,
    host,
    close: () =>
      new Promise<void>((done) => {
        clearInterval(heartbeat);
        for (const ws of wss.clients) ws.terminate();
        http.close(() => done());
        http.closeAllConnections();
      }),
  };
}
