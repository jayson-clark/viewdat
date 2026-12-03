// Starting the stream-tier bench servers (servers/ts.mjs, servers/py_server.py, servers/rust).
import { join } from "node:path";
import { freePort, pidOnPort, pkgDir, root, startProcess, stopProcess } from "./lib.mjs";

export const SDKS = {
  ts: { label: "TypeScript (Node, node:http)", short: "TS" },
  py: { label: "Python 3.15 (uvicorn + uvloop + httptools, 1 worker)", short: "Python" },
  rs: { label: "Rust (axum on tokio, one worker per core)", short: "Rust" },
};

export const rustBinary = join(pkgDir, "servers/rust/target/release/viewdat-bench-server");

/** Builds what needs building. Returns an error string when an SDK can't run here. */
export async function prepare(sdk) {
  // Always: cargo rebuilds only when the SDK or the server changed, and a stale binary would measure old code.
  if (sdk === "rs") {
    const { execFileSync } = await import("node:child_process");
    try {
      execFileSync("cargo", ["build", "--release", "--manifest-path", join(pkgDir, "servers/rust/Cargo.toml")], { stdio: "inherit" });
    } catch {
      return "cargo build failed";
    }
  }
  if (sdk === "py") {
    const { execFileSync } = await import("node:child_process");
    try {
      execFileSync("uv", ["--version"], { stdio: "ignore" });
    } catch {
      return "uv not found";
    }
  }
  return null;
}

/** Starts one bench server. `redisUrl` (TS only) shares channels through Redis; `maxReplay` lowers the replay limit. */
export async function startServer(sdk, { redisUrl, prefix, maxReplay, port } = {}) {
  port ??= await freePort();
  const env = { PORT: String(port) };
  let spec;
  if (sdk === "ts") {
    if (redisUrl) Object.assign(env, { REDIS_URL: redisUrl, PREFIX: prefix });
    if (maxReplay) env.MAX_REPLAY = String(maxReplay);
    spec = { cmd: process.execPath, args: ["--import", "tsx", join(pkgDir, "servers/ts.mjs")], cwd: pkgDir };
  } else if (sdk === "py") {
    const proj = join(root, "examples/server-python");
    env.PYTHONPATH = proj;
    env.PYTHONUNBUFFERED = "1";
    spec = {
      cmd: "uv",
      args: ["run", "--python", "3.15", "--project", proj, "--with", "uvloop", "--with", "httptools", "python", join(pkgDir, "servers/py_server.py")],
      cwd: proj,
    };
    // py_server.py prints nothing: it is ready when the port answers.
  } else {
    spec = { cmd: rustBinary, args: [], cwd: pkgDir };
  }
  const child = await startProcess({ name: `${sdk} server`, ...spec, env, ready: sdk === "py" ? port : undefined });
  const pid = sdk === "ts" || sdk === "rs" ? child.pid : pidOnPort(port);
  const base = `http://127.0.0.1:${port}`;
  return {
    sdk,
    port,
    pid,
    child,
    stats: async () => (await fetch(`${base}/__bench/stats`)).json(),
    publish: async (channel, n, count) =>
      (await fetch(`${base}/__bench/publish?channel=${encodeURIComponent(channel)}&n=${n}${count ? `&count=${count}` : ""}`, { method: "POST" })).json(),
    stop: (signal) => stopProcess(child, signal),
  };
}
