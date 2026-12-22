import type { ZodError } from "zod";

export const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export function hasKeys(o: object): boolean {
  for (const _ in o) return true;
  return false;
}

/** What failed a schema, for an error message: `items.0.qty: expected number; (root): ...`. */
export const issuesText = (error: ZodError): string => error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
