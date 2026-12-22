import type { Action, Document, Node, Op } from "@viewdat/protocol";
import type { Logger } from "@viewdat/server";
import { Encoder } from "../src/encode.js";
import type { OpList, Source, SourceDocument, SourceOp } from "../src/types.js";

/** A logger that drops everything. */
export const quiet: Logger = { warn: () => {}, error: () => {} };

/** A logger that keeps what it is given: each message as `"warn: …"` or `"error: …"`, and the errors logged with them. */
export function logs() {
  const lines: string[] = [];
  const errors: unknown[] = [];
  const logger: Logger = {
    warn: (m) => lines.push(`warn: ${m}`),
    error: (m, e) => {
      lines.push(`error: ${m}`);
      errors.push(e);
    },
  };
  return { lines, errors, logger };
}

export const sleep = (ms = 0) => new Promise((r) => setTimeout(r, ms));

/** Waits for a condition (checked every few ms), not for a fixed time. */
export async function until(cond: () => boolean | Promise<boolean>, ms = 5000): Promise<void> {
  for (const end = Date.now() + ms; !(await cond()); await sleep(2)) if (Date.now() > end) throw new Error("timed out waiting for a condition");
}

/**
 * Lets in-process work run to quiescence: several macrotask turns, each draining every microtask
 * (promise chains, stream reads). Event-driven: no wall-clock wait, so it holds under load.
 */
export async function settle(turns = 8): Promise<void> {
  for (let i = 0; i < turns; i++) await new Promise((r) => setImmediate(r));
}

/**
 * Canonical wire form of a source value, with no catalog checks: defaults
 * and empties omitted (protocol §1). `as` says what `value` is.
 */
export function canonicalize(value: SourceDocument, as: "Document"): Document;
export function canonicalize(value: Source, as?: "Node"): Node;
export function canonicalize(value: SourceOp | Action, as: "Op"): Op;
export function canonicalize(value: { ops: OpList }, as: "Batch"): { ops: Op[] };
export function canonicalize(value: Action, as: "Action"): Action;
export function canonicalize(value: unknown, as: "Node" | "Document" | "Op" | "Batch" | "Action" = "Node"): unknown {
  const e = new Encoder({ mode: "development" });
  switch (as) {
    case "Document":
      return e.document(value as SourceDocument);
    case "Op":
      return e.ops([value as SourceOp])[0];
    case "Batch":
      return { ops: e.ops((value as { ops: OpList }).ops) };
    case "Action":
      return e.action(value as Action);
    default:
      return e.node(value as Source);
  }
}
