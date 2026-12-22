import type { Action, Document, Node, Op } from "@viewdat/protocol";
import { Encoder } from "../src/encode.js";
import type { OpList, Source, SourceDocument, SourceOp } from "../src/types.js";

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
