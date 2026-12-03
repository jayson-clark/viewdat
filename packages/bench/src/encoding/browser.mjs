// Decode timing in headless Chrome over CDP, the way examples/web/scripts/e2e.mjs drives it.
// Returns null (with a reason) when no Chrome is available. CHROME_PATH overrides the macOS default.
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { freePort, pkgDir, sleep } from "../lib.mjs";
import { decodeBench, timeIt } from "./measure.mjs";

const CHROME = process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

export async function browserDecode(encoded, { minMs = 120, reps = 7 } = {}) {
  if (!existsSync(CHROME)) return { skipped: `no Chrome at ${CHROME} (set CHROME_PATH)` };
  const port = await freePort();
  const profile = mkdtempSync(join(tmpdir(), "viewdat-bench-cdp-"));
  const chrome = spawn(
    CHROME,
    [
      "--headless=new",
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${profile}`,
      "--no-first-run",
      "--disable-extensions",
      ...(process.env.CI ? ["--no-sandbox", "--disable-gpu"] : []),
      "about:blank",
    ],
    { stdio: "ignore" },
  );
  try {
    let targets;
    for (let i = 0; i < 100; i++) {
      try {
        targets = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
        if (targets.some((t) => t.type === "page")) break;
      } catch {}
      await sleep(100);
    }
    const page = targets?.find((t) => t.type === "page");
    if (!page) return { skipped: "Chrome didn't open a page target" };
    const ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((r) => ws.addEventListener("open", r));
    let id = 0;
    const pending = new Map();
    ws.addEventListener("message", (e) => {
      const m = JSON.parse(e.data);
      if (m.id && pending.has(m.id)) {
        pending.get(m.id)(m);
        pending.delete(m.id);
      }
    });
    const send = (method, params = {}) =>
      new Promise((resolve) => {
        const i = ++id;
        pending.set(i, resolve);
        ws.send(JSON.stringify({ id: i, method, params }));
      });
    const evaluate = async (expression) => {
      const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
      if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description ?? JSON.stringify(r.result.exceptionDetails));
      return r.result?.result?.value;
    };
    const version = (await send("Browser.getVersion")).result.product;
    for (const f of ["cbor-x/dist/index-no-eval.min.js", "msgpackr/dist/index-no-eval.min.js"])
      await evaluate(readFileSync(join(pkgDir, "node_modules", f), "utf8"));
    const lib = `{ cbor: new CBOR.Decoder({ useRecords: false }), msgpack: new msgpackr.Unpackr({ useRecords: false }) }`;
    const b64 = (u8) => Buffer.from(u8).toString("base64");
    const results = {};
    for (const [name, p] of Object.entries(encoded)) {
      const expr = `(() => {
        const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
        const timeIt = ${timeIt.toString()};
        const decodeBench = ${decodeBench.toString()};
        const p = { text: ${JSON.stringify(p.text)}, json: unb64("${b64(p.json)}"), cbor: unb64("${b64(p.cbor)}"), msgpack: unb64("${b64(p.msgpack)}") };
        return decodeBench(p, ${lib}, ${minMs}, ${reps});
      })()`;
      results[name] = await evaluate(expr);
    }
    ws.close();
    return { browser: version, results };
  } finally {
    chrome.kill("SIGTERM");
    await new Promise((r) => {
      chrome.once("exit", r);
      setTimeout(() => (chrome.kill("SIGKILL"), r()), 3000);
    });
    rmSync(profile, { recursive: true, force: true });
  }
}
