import { catalogFromJson } from "@viewdat/catalog/runtime";
import { stdJson } from "./catalog.generated.js";
import type { Std } from "./catalog.js";

/**
 * The std catalog without zod, for client code. Pure, so an app that builds its registry from its own catalog.json
 * (with `stdComponents()`) doesn't bundle std's catalog a second time.
 */
export const stdRuntime: Std = /* @__PURE__ */ catalogFromJson<Std>(stdJson);
