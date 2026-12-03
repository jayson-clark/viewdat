/**
 * Development-only schema validation (never part of a production bundle).
 * Loaded lazily by `createClient` via dynamic `import()`; see `loadDevValidator` in client.ts.
 * The validators are standalone ajv code generated from `spec/schema/protocol.schema.json`
 * (`pnpm --filter @viewdat/client gen:validators`), so neither ajv nor the schema compiler ships.
 */
import { validateBatch, validateChannelMessage, validateDocument } from "./validators.generated.js";

export type SchemaKind = "document" | "batch" | "channel";

export interface SchemaIssue {
  /** JSON pointer into the validated payload ("" is the root). */
  path: string;
  message: string;
}

type Validator = ((data: unknown) => boolean) & { errors?: { instancePath: string; message?: string; keyword: string; params: unknown }[] | null };

const validators: Record<SchemaKind, Validator> = {
  document: validateDocument,
  batch: validateBatch,
  channel: validateChannelMessage,
};

const MAX_ISSUES = 5;

/** Returns the schema violations of `value` (empty when valid), at most five. */
export function checkSchema(kind: SchemaKind, value: unknown): SchemaIssue[] {
  const v = validators[kind];
  if (v(value)) return [];
  const issues: SchemaIssue[] = [];
  const seen = new Set<string>();
  for (const e of v.errors ?? []) {
    // `oneOf`/`anyOf` wrapper errors add noise next to the branch errors that explain them.
    if (e.keyword === "oneOf" || e.keyword === "anyOf") continue;
    const message =
      e.keyword === "additionalProperties" ? `unknown property "${(e.params as { additionalProperty: string }).additionalProperty}"` : (e.message ?? e.keyword);
    const key = `${e.instancePath} ${message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    issues.push({ path: e.instancePath, message });
    if (issues.length >= MAX_ISSUES) break;
  }
  if (!issues.length) issues.push({ path: "", message: "does not match the protocol schema" });
  return issues;
}
