import type { JsonSchema } from "./json.js";

const PREFIX = "#/$defs/tokens.";

/** The JSON Schema of a value from token group `group` (catalog-format §2). */
export const tokenRef = (group: string): JsonSchema => ({ $ref: `${PREFIX}${group}` });

/** The token group a schema made by `tokenRef` names; undefined for any other schema. */
export function tokenRefGroup(schema: JsonSchema | undefined): string | undefined {
  const ref = schema?.$ref;
  return typeof ref === "string" && ref.startsWith(PREFIX) ? ref.slice(PREFIX.length) : undefined;
}

/** The token group of a prop or param, or of its array items. */
export const valueTokenGroup = (schema: JsonSchema | undefined): string | undefined =>
  tokenRefGroup(schema) ?? tokenRefGroup(schema?.items as JsonSchema | undefined);
