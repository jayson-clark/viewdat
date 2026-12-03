// Shared helpers: processes, ports, ps, statistics, machine info.
import { execFileSync, spawn } from "node:child_process";
import { cpus, arch, platform, release, totalmem } from "node:os";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const here = dirname(fileURLToPath(import.meta.url));
export const pkgDir = join(here, "..");
export const root = join(pkgDir, "../..");
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const now = () => performance.timeOrigin + performance.now();

/** An unused TCP port on 127.0.0.1, found by binding port 0 (the caller binds it right after). */
export function freePort() {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

export function percentile(sorted, q) {
  if (sorted.length === 0) return Number.NaN;
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))];
}

/** p50/p99/max (and min, mean) of a list of numbers. */
export function summarize(values) {
  const s = Float64Array.from(values).sort();
  const mean = s.length ? s.reduce((a, b) => a + b, 0) / s.length : Number.NaN;
  return { n: s.length, min: s[0], p50: percentile(s, 0.5), p90: percentile(s, 0.9), p99: percentile(s, 0.99), max: s[s.length - 1], mean };
}

const fixed = (x, d = 1) => (Number.isFinite(x) ? x.toFixed(d) : "n/a");
export { fixed };

/** The process listening on a TCP port (the real server, even when started through `uv run`). */
export function pidOnPort(port) {
  try {
    return Number(
      execFileSync("lsof", ["-ti", `tcp:${port}`, "-sTCP:LISTEN"], { encoding: "utf8" })
        .trim()
        .split("\n")[0],
    );
  } catch {
    return 0;
  }
}

export const rssBytes = (pid) => Number(execFileSync("ps", ["-o", "rss=", "-p", String(pid)], { encoding: "utf8" }).trim()) * 1024;

/** User+system CPU seconds of a process, from `ps` (`[[dd-]hh:]mm:ss.cc`). */
export function cpuSeconds(pid) {
  const t = execFileSync("ps", ["-o", "time=", "-p", String(pid)], { encoding: "utf8" }).trim();
  const [d, rest] = t.includes("-") ? t.split("-") : ["0", t];
  const parts = rest.split(":").map(Number);
  while (parts.length < 3) parts.unshift(0);
  return Number(d) * 86400 + parts[0] * 3600 + parts[1] * 60 + parts[2];
}

/** File descriptors currently open in a process (a coarse check that a run didn't leak them). */
export function openFds(pid) {
  try {
    return execFileSync("lsof", ["-p", String(pid)], { encoding: "utf8", maxBuffer: 1 << 28 }).split("\n").length - 1;
  } catch {
    return 0;
  }
}

export function machineInfo() {
  const c = cpus();
  const sh = (cmd, args) => {
    try {
      return execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    } catch {
      return "unavailable";
    }
  };
  return {
    cpu: c[0]?.model ?? "unknown",
    cores: c.length,
    memGB: Math.round(totalmem() / 2 ** 30),
    os: `${platform()} ${release()} (${arch()})`,
    node: process.version,
    python: sh("uv", ["run", "--python", "3.15", "python", "-V"]),
    rustc: sh("rustc", ["--version"]),
    redis:
      sh("redis-cli", ["-u", process.env.VIEWDAT_BENCH_REDIS ?? "redis://127.0.0.1:6390", "INFO", "server"]).match(/redis_version:(\S+)/)?.[1] ?? "unavailable",
    fdLimit: sh("sh", ["-c", "ulimit -n"]),
  };
}

/** Child processes started by the harness; `stopAll` is the single cleanup path. */
const children = new Set();

/**
 * Starts a server process and waits for its "ready" line on stdout. `detached` makes it a process group
 * leader so a `uv run` wrapper dies with its child.
 */
export async function startProcess({ name, cmd, args, cwd, env, ready }) {
  const child = spawn(cmd, args, { cwd, env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "inherit"], detached: true });
  children.add(child);
  child.once("exit", () => children.delete(child));
  let out = "";
  let exited = null;
  child.once("exit", (code) => (exited = code));
  child.stdout.on("data", (d) => (out += d));
  // Ready: the process printed "ready", or (`ready` = a port) that port answers HTTP.
  for (const deadline = Date.now() + 120_000; ; await sleep(100)) {
    if (exited !== null) throw new Error(`${name} exited early (${exited})`);
    if (Date.now() > deadline) throw new Error(`${name} wasn't ready in 120 s`);
    if (
      ready === undefined
        ? /^ready/m.test(out)
        : await fetch(`http://127.0.0.1:${ready}/`, { headers: { "Viewdat-Protocol": "1.0" } }).then(
            (r) => r.status < 500,
            () => false,
          )
    )
      break;
  }
  child.stdout.resume();
  return child;
}

export function stopProcess(child, signal = "SIGTERM") {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve();
    const t = setTimeout(() => {
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {}
    }, 5000);
    child.once("exit", () => {
      clearTimeout(t);
      resolve();
    });
    try {
      process.kill(-child.pid, signal);
    } catch {
      resolve();
    }
  });
}

/** Cleanup that must also run when the harness is interrupted (Ctrl-C, SIGTERM): returns an unregister function. */
const cleanups = new Set();
export function onCleanup(fn) {
  cleanups.add(fn);
  return () => cleanups.delete(fn);
}

export async function stopAll() {
  await Promise.all([...children].map((c) => stopProcess(c)));
  for (const fn of [...cleanups]) await fn().catch(() => {});
}
// A crash must not leave servers behind: on any exit, kill what is still running.
process.on("exit", () => {
  for (const c of children) {
    try {
      process.kill(-c.pid, "SIGKILL");
    } catch {}
  }
});
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    stopAll().finally(() => process.exit(130));
  });
}

/** Waits until few sockets are in TIME_WAIT, so a scenario starts with its ephemeral ports free. */
export async function waitForPorts(max = 500, timeoutMs = 90_000) {
  const count = () => {
    try {
      return execFileSync("sh", ["-c", "netstat -an -p tcp | grep -c TIME_WAIT || true"], { encoding: "utf8" }).trim() | 0;
    } catch {
      return 0;
    }
  };
  for (const deadline = Date.now() + timeoutMs; count() > max && Date.now() < deadline; ) await sleep(1000);
}
