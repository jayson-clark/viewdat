import { component, defineCatalog } from "@viewdat/catalog";
import { catalog as std } from "./std.catalog.ts";

export const catalog = defineCatalog({
  name: "composed",
  version: 3,
  tokens: { tone: ["neutral", "danger", "brand"] },
  include: [{ catalog: std, adopted: { 2: 3 } }],
  components: { Hero: component({}) },
});
