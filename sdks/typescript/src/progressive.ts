/** Progressive documents (streaming §1): placeholders in the first NDJSON line, one `replace` line per deferred part. */
import type { Document, Node } from "@viewdat/protocol";
import { NDJSON_MEDIA_TYPE, PROTOCOL_VERSION } from "@viewdat/protocol";
import { qValues } from "./accept.js";
import type { ClientInfo } from "./client.js";
import { pickEncoding } from "./compress.js";
import type { Encoder } from "./encode.js";
import { withSink, withSinkOps, type RemoteSink } from "./remote/sink.js";
import { ViewdatError, type Logger } from "./errors.js";
import { expandDeferFallback, expandDocument, inlineEnv, resolveDefer, type ExpandEnv } from "./expand.js";
import { stampNode } from "./section-actions.js";
import type { DeferRef, SourceDocument, SourceNode } from "./types.js";
import { findById, walk } from "./walk.js";
import { StreamWriter } from "./writer.js";

const utf8 = new TextEncoder();

/** What a progressive render needs from the app. */
export interface ProgressiveHost {
  logger: Logger;
  /** Default timeout of a deferred render, in ms. */
  deferTimeout: number;
  /** Whether events and parts are sealed (the app has `sealKeys`): parts then bind to the document's routed path. */
  sealPath: (documentPath: string) => string | null;
  encoder(client: ClientInfo, validate: boolean | undefined, sealPath?: string | null): Encoder;
}

/** Whether an Accept header takes progressive documents (streaming §1.1). */
export function acceptsNdjson(accept: string | null): boolean {
  return !!accept?.includes("ndjson") && (qValues(accept).get(NDJSON_MEDIA_TYPE) ?? 0) > 0;
}

/**
 * Expands a view for a progressive response: defers are collected and started as they're met, the document is
 * encoded with their placeholders, and each part becomes one line as it completes. Without deferred parts the
 * document is returned alone.
 */
export async function renderProgressive(
  host: ProgressiveHost,
  source: SourceDocument,
  env: ExpandEnv,
  client: ClientInfo,
  validate: boolean | undefined,
  sink?: RemoteSink,
): Promise<{ document: Document; parts?: AsyncIterable<string>; cancel: () => void }> {
  interface Task {
    ac: AbortController;
    line?: string | null;
    order?: number;
    onDone?: (line: string | null) => void;
  }
  const tasks = new Map<string, Task>();
  const sealPath = host.sealPath(source.path ?? "/");
  let finished = 0;
  let expanded: (root: SourceDocument["root"]) => void = () => {};
  const root = new Promise<SourceDocument["root"]>((resolve) => (expanded = resolve));
  const cancel = () => tasks.forEach((t) => t.ac.abort());
  const penv: ExpandEnv = {
    ...env,
    defer: {
      timeout: host.deferTimeout,
      collect: (d, sid, depth) => {
        if (tasks.has(d.defer)) throw new ViewdatError("invalid_output", { status: 500, message: `two defers have the id "${d.defer}"` });
        const t: Task = { ac: new AbortController() };
        tasks.set(d.defer, t);
        const partEnv: ExpandEnv = { ...env, defer: { timeout: host.deferTimeout, signal: t.ac.signal } };
        const { ids } = env;
        if (ids) partEnv.ids = ids.forPart(root.then((r) => ids.remoteIdsIn(findById<SourceNode>(r, d.defer))));
        void renderPart(host, d, sid, depth, partEnv, client, validate, t.ac.signal, sealPath, sink).then((line) => {
          t.line = line;
          t.order = finished++;
          t.onDone?.(line);
        });
      },
    },
  };
  let document: Document;
  try {
    const doc = await expandDocument(source, penv);
    expanded(doc.root);
    document = host.encoder(client, validate).document(withSink(doc, sink));
  } catch (e) {
    cancel();
    throw e;
  }
  // Deferred ids in document order; a part whose placeholder didn't make it into the output is cancelled.
  const deferred = document.root === null ? [] : deferredIds(document.root, tasks);
  for (const [id, t] of tasks) if (!deferred.includes(id)) t.ac.abort();
  if (!deferred.length) return { document, cancel };
  const queue = new LineQueue(deferred.length);
  const done = deferred.map((id) => tasks.get(id)!).filter((t) => t.order !== undefined);
  done.sort((a, b) => a.order! - b.order!).forEach((t) => queue.settle(t.line!));
  for (const id of deferred) {
    const t = tasks.get(id)!;
    if (t.order === undefined) t.onDone = (line) => queue.settle(line);
  }
  return { document: { ...document, deferred }, parts: queue, cancel };
}

/** One deferred part as an NDJSON line, its fallback's line if it fails, or null: the id stays deferred (streaming §1.3). */
async function renderPart(
  host: ProgressiveHost,
  d: DeferRef,
  sid: string | undefined,
  depth: number,
  env: ExpandEnv,
  client: ClientInfo,
  validate: boolean | undefined,
  signal: AbortSignal,
  sealPath: string | null,
  sink?: RemoteSink,
): Promise<string | null> {
  const line = (node: SourceNode): string | null => {
    const stamped = sid !== undefined ? stampNode(node, sid) : node;
    // A remote section rendered in this part adds its state and channels after it (sections §8.1).
    const ops = host.encoder(client, validate, sealPath).ops(withSinkOps([{ op: "replace", id: d.defer, node: stamped }], sink));
    if (!ops.length)
      throw new ViewdatError("catalog_incompatible", {
        status: 500,
        message: `defer "${d.defer}": the rendered node isn't available at the client's catalog`,
      });
    env.ids?.replaced();
    return JSON.stringify({ ops });
  };
  let error: unknown;
  try {
    const r = await resolveDefer(d, depth, sid, env);
    if ("node" in r) return line(r.node);
    error = r.error;
  } catch (e) {
    error = e;
  }
  env.ids?.dropped();
  if (signal.aborted) return null;
  const msg = (error as Error)?.message ?? String(error);
  if (d.fallback !== undefined) {
    host.logger.error(`${msg}; using its fallback`, (error as ViewdatError)?.cause ?? error);
    try {
      await env.ids?.ready();
      if (signal.aborted) return null;
      const fb = await expandDeferFallback(d, depth, sid, inlineEnv(env));
      if (fb) return line(fb);
    } catch (e) {
      env.ids?.dropped();
      host.logger.error(`defer "${d.defer}": its fallback failed too; the id stays deferred`, e);
      return null;
    }
  }
  host.logger.error(`${msg}; the id stays deferred`, (error as ViewdatError)?.cause ?? error);
  return null;
}

/** The ids of `tasks` that are in the document, in document order. */
function deferredIds(root: Node, tasks: ReadonlyMap<string, unknown>): string[] {
  const out: string[] = [];
  walk<Node>(root, (n) => {
    if (n.id !== undefined && tasks.has(n.id) && !out.includes(n.id)) out.push(n.id);
  });
  return out;
}

/** Lines in the order their parts settle; ends when every deferred part has settled. */
class LineQueue implements AsyncIterable<string> {
  private readonly lines: string[] = [];
  private wake: (() => void) | undefined;
  constructor(private remaining: number) {}

  settle(line: string | null) {
    this.remaining--;
    if (line !== null) this.lines.push(line);
    const w = this.wake;
    this.wake = undefined;
    w?.();
  }

  async *[Symbol.asyncIterator](): AsyncIterator<string> {
    for (;;) {
      if (this.lines.length) {
        yield this.lines.shift()!;
        continue;
      }
      if (this.remaining <= 0) return;
      await new Promise<void>((r) => (this.wake = r));
    }
  }
}

/** A progressive response: the document line, then one line per deferred part as it completes (streaming §1). */
export function progressiveResponse(
  o: { compress: boolean; logger: Logger },
  request: Request,
  document: Document,
  parts: AsyncIterable<string>,
  headers: Record<string, string>,
  cancel: () => void,
): Response {
  const h = new Headers(headers);
  h.set("Content-Type", NDJSON_MEDIA_TYPE);
  h.set("Viewdat-Protocol", PROTOCOL_VERSION);
  // The size isn't known up front, and the first line is rarely under the 1 KiB threshold: compress whenever accepted.
  const encoding = o.compress ? pickEncoding(request.headers.get("accept-encoding"), Number.MAX_SAFE_INTEGER) : undefined;
  if (encoding) h.set("Content-Encoding", encoding);
  const writer = new StreamWriter(encoding, cancel);
  const onAbort = () => cancel();
  request.signal?.addEventListener("abort", onAbort, { once: true });
  void (async () => {
    try {
      writer.write(utf8.encode(JSON.stringify(document) + "\n"));
      for await (const line of parts) {
        if (writer.closed) break;
        writer.write(utf8.encode(line + "\n"));
      }
    } catch (e) {
      o.logger.error("progressive response failed", e);
    } finally {
      request.signal?.removeEventListener("abort", onAbort);
      writer.close();
    }
  })();
  return new Response(writer.stream, { status: 200, headers: h });
}
