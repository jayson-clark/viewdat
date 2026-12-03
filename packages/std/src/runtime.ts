import { catalogFromJson } from "@viewdat/catalog/runtime";
import { stdJson } from "./catalog.generated.js";
import type { Std } from "./catalog.js";

/** The std catalog without zod, for client code. */
export const stdRuntime: Std = catalogFromJson<Std>(stdJson);
