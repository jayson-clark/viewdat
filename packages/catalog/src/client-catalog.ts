import type { CatalogJson } from "./json.js";

/**
 * What a client needs of a catalog.json, a fraction of its size (`clientCatalog`, `viewdat export --client`): the prop
 * and param schemas are left out, which only servers and tools read. `client: true` marks it: servers and tools refuse it.
 */
export interface ClientCatalogJson extends Pick<CatalogJson, "name" | "version" | "minProtocol" | "tokens" | "breakpoints" | "parts"> {
  client: boolean;
  components: Record<string, { since: number; bindable?: string[]; children?: boolean; slots?: Record<string, { since: number }> }>;
  actions?: Record<string, { since: number }>;
}

/** The client's part of a catalog.json, for `catalogFromJson` in client code. */
export function clientCatalog(json: CatalogJson): ClientCatalogJson {
  const { name, version, minProtocol, tokens, breakpoints, parts } = json;
  const map = <T, R>(o: Record<string, T>, f: (v: T) => R) => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, f(v)]));
  return {
    name,
    version,
    minProtocol,
    client: true,
    ...(tokens ? { tokens } : {}),
    ...(breakpoints ? { breakpoints } : {}),
    ...(parts ? { parts } : {}),
    components: map(json.components, (c) => ({
      since: c.since,
      ...(c.bindable?.length ? { bindable: c.bindable } : {}),
      ...(c.children ? { children: true } : {}),
      ...(c.slots ? { slots: map(c.slots, (s) => ({ since: s.since })) } : {}),
    })),
    ...(json.actions ? { actions: map(json.actions, (a) => ({ since: a.since })) } : {}),
  };
}
