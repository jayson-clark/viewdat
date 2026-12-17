import { z } from "zod";
import type { ActionDef, Catalog, ComponentDef, SlotSpec } from "./define.js";
import { BREAKPOINTS_MARK, readMark } from "./marks.js";
import { tokenGroupOf } from "./schema-info.js";

/** catalog.json (spec/catalog-format.md). */
export interface CatalogJson {
  name: string;
  version: number;
  minProtocol: string;
  tokens?: Record<string, Record<string, number>>;
  /** The `breakpoint` group's values, narrowest first (catalog-format §2). */
  breakpoints?: string[];
  $defs?: Record<string, { enum: string[] }>;
  components: Record<string, ComponentJson>;
  actions?: Record<string, ActionJson>;
  /** The included catalogs: part name → part version → the version of this catalog that adopted it (catalog-format §4). */
  parts?: Record<string, Record<string, number>>;
}
/** A component in catalog.json (catalog-format §2). */
export interface ComponentJson {
  since: number;
  deprecated?: { since: number; use?: string };
  description?: string;
  props: JsonSchema;
  bindable?: string[];
  events?: Record<string, { since: number; description?: string }>;
  children?: boolean | { types: string[] };
  slots?: Record<string, { since: number; types?: string[]; description?: string }>;
  meta?: Record<string, unknown>;
}
/** An app action in catalog.json (catalog-format §2). */
export interface ActionJson {
  since: number;
  deprecated?: { since: number; use?: string };
  description?: string;
  params?: JsonSchema;
  meta?: Record<string, unknown>;
}
/** A JSON Schema object (draft 2020-12), untyped. */
export type JsonSchema = { [k: string]: unknown };

const SAFE = Number.MAX_SAFE_INTEGER;

/** JSON Schema for one Zod schema: tokens become $refs, `meta({ since })` becomes `x-viewdat-since`. */
export function toJsonSchema(schema: z.ZodType): JsonSchema {
  const out = z.toJSONSchema(schema, {
    io: "input",
    target: "draft-2020-12",
    unrepresentable: "throw",
    override(ctx) {
      const js = ctx.jsonSchema as JsonSchema;
      const zs = ctx.zodSchema as unknown as z.ZodType;
      const plain = (readMark(zs, BREAKPOINTS_MARK) as { plain: z.ZodType } | undefined)?.plain;
      if (plain) {
        const since = js.since;
        for (const k of Object.keys(js)) delete js[k];
        const value = toJsonSchema(plain);
        js["x-viewdat-breakpoints"] = true;
        js.anyOf = [
          value,
          {
            type: "object",
            properties: { base: value },
            required: ["base"],
            propertyNames: { anyOf: [{ const: "base" }, { $ref: "#/$defs/tokens.breakpoint" }] },
            additionalProperties: value,
          },
        ];
        if (since !== undefined) js["x-viewdat-since"] = since;
        return;
      }
      const group = tokenGroupOf(zs);
      if (group && !isWrapper(zs)) {
        const since = js.since;
        for (const k of Object.keys(js)) delete js[k];
        js.$ref = `#/$defs/tokens.${group}`;
        if (since !== undefined) js["x-viewdat-since"] = since;
        return;
      }
      if (js.since !== undefined) {
        js["x-viewdat-since"] = js.since;
        delete js.since;
      }
      if (js.maximum === SAFE) delete js.maximum;
      if (js.minimum === -SAFE) delete js.minimum;
    },
  }) as JsonSchema;
  delete out.$schema;
  return out;
}

function isWrapper(s: z.ZodType): boolean {
  const t = (s as unknown as { _zod: { def: { type: string } } })._zod.def.type;
  return t === "optional" || t === "nullable" || t === "default" || t === "prefault" || t === "readonly";
}

function slotJson(spec: SlotSpec) {
  return typeof spec === "number" ? { since: spec } : { since: spec.since ?? 1, ...(spec.types ? { types: spec.types } : {}) };
}

function componentJson(def: ComponentDef): ComponentJson {
  const out: ComponentJson = { since: def.since, props: {} };
  if (def.deprecated) out.deprecated = def.deprecated;
  if (def.description) out.description = def.description;
  delete (out as Partial<ComponentJson>).props;
  out.props = toJsonSchema(def.props);
  if (def.bindable.length) out.bindable = [...def.bindable];
  if (Object.keys(def.events).length) {
    out.events = Object.fromEntries(Object.entries(def.events).map(([e, since]) => [e, { since: since as number }]));
  }
  out.children = def.children;
  if (Object.keys(def.slots).length) {
    out.slots = Object.fromEntries(Object.entries(def.slots).map(([s, spec]) => [s, slotJson(spec as SlotSpec)]));
  }
  if (def.meta) out.meta = def.meta;
  return out;
}

function actionJson(def: ActionDef): ActionJson {
  const out: ActionJson = { since: def.since };
  if (def.deprecated) out.deprecated = def.deprecated;
  if (def.description) out.description = def.description;
  if (Object.keys(def.params.shape).length) out.params = toJsonSchema(def.params);
  if (def.meta) out.meta = def.meta;
  return out;
}

const sortKeys = <T>(o: Record<string, T>): Record<string, T> =>
  Object.fromEntries(
    Object.keys(o)
      .sort()
      .map((k) => [k, o[k] as T]),
  );

/** Exports a catalog to catalog.json form. Deterministic: keys are sorted. */
export function exportCatalog(catalog: Catalog<any, any, any>): CatalogJson {
  const tokens = catalog.tokens as Record<string, Record<string, number>>;
  const json = { name: catalog.name, version: catalog.version, minProtocol: catalog.minProtocol } as CatalogJson;
  if (Object.keys(tokens).length) {
    json.tokens = sortKeys(tokens);
    if (catalog.breakpoints?.length) json.breakpoints = [...catalog.breakpoints];
    json.$defs = sortKeys(Object.fromEntries(Object.entries(tokens).map(([g, v]) => [`tokens.${g}`, { enum: Object.keys(v) }])));
  }
  json.components = sortKeys(Object.fromEntries(Object.entries(catalog.components as Record<string, ComponentDef>).map(([n, d]) => [n, componentJson(d)])));
  const actions = catalog.actions as Record<string, ActionDef>;
  if (Object.keys(actions).length) {
    json.actions = sortKeys(Object.fromEntries(Object.entries(actions).map(([n, d]) => [n, actionJson(d)])));
  }
  const parts = catalog.parts ?? {};
  if (Object.keys(parts).length) json.parts = sortKeys(Object.fromEntries(Object.entries(parts).map(([n, t]) => [n, { ...t }])));
  return json;
}
