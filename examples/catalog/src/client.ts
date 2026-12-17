import { catalogFromJson } from "@viewdat/catalog/runtime";
import type { catalog as shop } from "./catalog";
import json from "../catalog.json";

/**
 * The catalog for client code: catalog.json, typed by the TypeScript catalog, so a client bundle has no zod
 * (client guide: Bundle size). Run `pnpm --filter @example/catalog export` after changing catalog.ts.
 */
export const catalog = catalogFromJson<typeof shop>(json);
