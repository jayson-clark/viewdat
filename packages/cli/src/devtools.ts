import { UsageError } from "./args.js";
import type { Call } from "./commands.js";

/** `viewdat devtools [--port 7357] [--host 127.0.0.1] [--allow-origin <origin>]...`: serves the devtools UI until interrupted. */
export async function runDevtools({ args, flags, io }: Call): Promise<number> {
  if (args.length) throw new UsageError();
  const port = flags.has("port") ? Number(flags.get("port")) : 7357;
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new UsageError(`--port must be an integer from 0 to 65535 (got "${flags.get("port")}")`);
  let startDevtoolsServer: typeof import("@viewdat/devtools/server").startDevtoolsServer;
  try {
    ({ startDevtoolsServer } = await import("@viewdat/devtools/server"));
  } catch (e) {
    if ((e as { code?: string }).code !== "ERR_MODULE_NOT_FOUND") throw e;
    throw new Error("viewdat devtools needs @viewdat/devtools. Install it next to @viewdat/cli: npm i -D @viewdat/devtools");
  }
  const server = await startDevtoolsServer({ port, host: flags.get("host"), allowOrigins: flags.get("allow-origin")?.split(",") });
  io.out(
    `Viewdat devtools: ${server.url}\nConnect an app with connectDevtools(client) from @viewdat/devtools/bridge (ws://${server.host === "0.0.0.0" ? "<this machine's IP>" : server.host}:${server.port}). Ctrl+C to stop.\n`,
  );
  await new Promise<void>((done) => {
    const stop = () => {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
      done();
    };
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  });
  await server.close();
  return 0;
}
