import { isSnapshot, type Snapshot } from "@viewdat/client";
import type { Document } from "@viewdat/protocol";
import type { ThemeResource } from "@viewdat/catalog/runtime";
import { documentScript } from "./document-script.js";
import { headTags } from "./head.js";
import { needsClient } from "@viewdat/react/internal";
import { renderDocumentToString, type RenderDocumentOptions } from "./server.js";

/** The app's fixed render setup: `RenderDocumentOptions` without what changes per page. */
export type RenderWorkerOptions = Omit<RenderDocumentOptions, "initialEnv" | "as" | "initialTheme">;

/** One page to render: a snapshot of its view (protocol §10.1), and what varies per request. */
export interface RenderRequest {
  /** The view's document, ETag, and the theme it names. */
  snapshot: Snapshot & { document: Document };
  /** What `$env` reads until the page hydrates (`RenderDocumentOptions.initialEnv`). */
  initialEnv?: RenderDocumentOptions["initialEnv"];
  /** `"route"` (default) or `"region"`. */
  as?: "route" | "region";
}

/** A rendered page, in parts: the app puts them into its own HTML shell. */
export interface RenderedPage {
  /** The view's markup, for the element the client hydrates (`<div id="root">`). */
  body: string;
  /** `<title>` and the head tags of `meta.head`, for `<head>`. */
  head: string;
  /** The `documentScript`, for after `body`: the client hydrates from it with `readDocumentScript()`. */
  script: string;
  /**
   * Whether the page needs the client (`needsClient`). When it doesn't, the page is complete as HTML: serve it
   * without the client's script, or load the script late (`hydrateOn`).
   */
  live: boolean;
}

/** Renders pages for servers in any language (`createRenderWorker`). */
export interface RenderWorker {
  render(request: RenderRequest): RenderedPage;
  /**
   * Answers requests as newline-delimited JSON: each input line is `{ "id", ...RenderRequest }`, and each output line
   * `{ "id", "body", "head", "script" }` or `{ "id", "error": { "message" } }`. Resolves when the input ends.
   */
  serve(input: AsyncIterable<string | Uint8Array>, write: (line: string) => void): Promise<void>;
}

/**
 * A page renderer for the app's registry, for a server that isn't TypeScript: it runs as a long-lived process
 * (`serveRenderWorker`) and the server asks it for HTML over stdin and stdout. Server and client render the same
 * markup when they share the setup, as with `renderDocumentToString`.
 */
export function createRenderWorker(options: RenderWorkerOptions): RenderWorker {
  const render = (req: RenderRequest): RenderedPage => {
    const { snapshot } = req;
    const theme = snapshot.theme as ThemeResource | undefined;
    const opts: RenderDocumentOptions = {
      ...options,
      ...(req.initialEnv && { initialEnv: req.initialEnv }),
      ...(req.as && { as: req.as }),
      ...(theme && { initialTheme: theme }),
    };
    return {
      body: renderDocumentToString(snapshot.document, opts),
      head: headTags(snapshot.document),
      script: documentScript(snapshot.document, {
        ...(snapshot.etag !== undefined && { etag: snapshot.etag }),
        ...(theme && { theme }),
        render: opts,
      }),
      live: needsClient(snapshot.document, options.registry, options.allowUrls ? { allowUrls: options.allowUrls } : {}).needed,
    };
  };
  return {
    render,
    async serve(input, write) {
      const decoder = new TextDecoder();
      let buffered = "";
      const answer = (line: string) => {
        if (!line.trim()) return;
        let id: unknown = null;
        try {
          const req = JSON.parse(line) as { id?: unknown } & RenderRequest;
          id = req.id ?? null;
          if (!isSnapshot(req.snapshot) || req.snapshot.document === null) throw new Error("snapshot: expected a snapshot of a document");
          write(`${JSON.stringify({ id, ...render(req) })}\n`);
        } catch (e) {
          write(`${JSON.stringify({ id, error: { message: (e as Error)?.message ?? String(e) } })}\n`);
        }
      };
      for await (const chunk of input) {
        buffered += typeof chunk === "string" ? chunk : decoder.decode(chunk, { stream: true });
        let nl = buffered.indexOf("\n");
        while (nl >= 0) {
          answer(buffered.slice(0, nl));
          buffered = buffered.slice(nl + 1);
          nl = buffered.indexOf("\n");
        }
      }
      answer(buffered + decoder.decode());
    },
  };
}

type Stdio = { stdin: AsyncIterable<Uint8Array>; stdout: { write(s: string): unknown } };

/**
 * Runs a render worker on this process's stdin and stdout (Node, Bun, Deno's `node:process`): the entry point of the
 * app's worker script (`viewdat render-worker init` writes one). Render diagnostics go to stderr, never stdout.
 */
export function serveRenderWorker(options: RenderWorkerOptions): Promise<void> {
  const proc = (globalThis as { process?: Stdio }).process;
  if (!proc) throw new Error("serveRenderWorker needs a process with stdin and stdout");
  const worker = createRenderWorker({
    ...options,
    onDiagnostic: options.onDiagnostic ?? ((d) => console.error(`viewdat render worker: ${d.code}: ${d.message}`)),
  });
  return worker.serve(proc.stdin, (line) => proc.stdout.write(line));
}
