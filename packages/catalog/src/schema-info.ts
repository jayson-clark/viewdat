import type { z } from "zod";
import { BREAKPOINTS_MARK, TOKEN_MARK, readMark, type TokenMark } from "./marks.js";

// Type-only zod import: this leaf module is shared by define.ts and json.ts (no import cycle).

export function tokenMarkOf(schema: unknown): TokenMark | undefined {
  const m = readMark(schema, TOKEN_MARK) as TokenMark | undefined;
  return m && typeof m.group === "string" ? m : undefined;
}

/** The token group of a schema (looking through optional/nullable/default wrappers), if it is token-typed. */
export function tokenGroupOf(schema: z.ZodType): string | undefined {
  for (const s of layers(schema)) {
    const m = tokenMarkOf(s);
    if (m) return m.group;
  }
  return undefined;
}
/** The plain value's schema of a breakpoint map schema from `breakpointMap()` (looking through wrappers). */
export function breakpointsOf(schema: z.ZodType): z.ZodType | undefined {
  for (const s of layers(schema)) {
    const mark = readMark(s, BREAKPOINTS_MARK) as { plain: z.ZodType } | undefined;
    if (mark) return mark.plain;
  }
  return undefined;
}

export const WRAPPERS = new Set(["optional", "nullable", "default", "prefault", "readonly", "catch", "nonoptional"]);
type AnyDef = { type: string; innerType?: z.ZodType } & Record<string, unknown>;
export const defOf = (s: unknown): AnyDef | undefined => (s as { _zod?: { def?: AnyDef } } | null)?._zod?.def;

/** The schema and each schema inside its optional/nullable/default wrappers, outermost first. */
export function layers(schema: z.ZodType): z.ZodType[] {
  const out: z.ZodType[] = [schema];
  for (let def = defOf(schema); def && WRAPPERS.has(def.type) && def.innerType; def = defOf(def.innerType)) out.push(def.innerType);
  return out;
}
