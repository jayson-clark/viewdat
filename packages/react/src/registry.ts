import type { ComponentType } from "react";
import type { Catalog } from "@viewdat/catalog";
import { infoOf } from "@viewdat/catalog/internal";
import type { AppActionHandlers, AppActions, RegistryImpls, StaticBehavior, ViewdatRegistry, TypeEntry } from "./types.js";

/**
 * Creates a typed registry: one implementation per catalog component.
 * A missing component or a misused prop is a compile-time error; a missing
 * component in untyped code throws here.
 */
export function createRegistry<const Cat extends Catalog<any, any, any>>(catalog: Cat, impls: RegistryImpls<Cat>): ViewdatRegistry<Cat> {
  const info = infoOf(catalog);
  const entries = new Map<string, TypeEntry>();
  const missing: string[] = [];
  for (const [type, def] of Object.entries(catalog.components as Record<string, any>)) {
    const impl = (impls as Record<string, ComponentType<any> | undefined>)[type];
    if (typeof impl !== "function" && (typeof impl !== "object" || impl === null)) {
      missing.push(type);
      continue;
    }
    const schema = def.props as { safeParse?: (v: unknown) => any } | undefined;
    entries.set(type, {
      impl: impl as ComponentType<any>,
      slots: Object.keys(def.slots ?? {}),
      bindable: info.bindable(type),
      validate: schema?.safeParse ? (v) => schema.safeParse!(v) : null,
      staticBehavior: (impl as { [STATIC]?: StaticBehavior })[STATIC] ?? {},
    });
  }
  if (missing.length) throw new Error(`createRegistry(${catalog.name}): missing implementations for ${missing.join(", ")}`);
  return { catalog, info, get: (type) => entries.get(type) };
}

const STATIC = Symbol.for("viewdat.static");

/**
 * Declares what a component does without a script (`StaticBehavior`), for `needsClient`: which events and props it
 * renders as real links, and whether its markup needs a script at all. Returns the component.
 */
export function staticBehavior<C extends ComponentType<any>>(component: C, behavior: StaticBehavior): C {
  (component as { [STATIC]?: StaticBehavior })[STATIC] = behavior;
  return component;
}

/**
 * Defines the app actions for a catalog. A missing action or mistyped params
 * is a compile-time error. Handlers may be async; they receive the resolved
 * params and an `AppActionContext`.
 */
export function defineActions<const Cat extends Catalog<any, any, any>>(_catalog: Cat, handlers: AppActionHandlers<Cat>): AppActions & AppActionHandlers<Cat> {
  return handlers as AppActions & AppActionHandlers<Cat>;
}
