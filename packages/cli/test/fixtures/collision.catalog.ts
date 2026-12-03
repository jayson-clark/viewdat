import { component, defineCatalog } from "@viewdat/catalog";
import { catalog as std } from "./std.catalog.ts";

export const catalog = defineCatalog({
  name: "collision",
  version: 3,
  tokens: { tone: ["neutral"] },
  include: [{ catalog: std, adopted: { 2: 3 } }],
  components: { Text: component({}) },
});
