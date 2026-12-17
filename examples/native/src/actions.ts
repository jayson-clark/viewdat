import { defineActions } from "@viewdat/react-native";
import { catalog } from "@example/catalog/client";
import { showToast } from "./toast";

/** App actions the server can run (`run` ops, `onError`). Compile-time complete for the catalog. */
export const appActions = defineActions(catalog, {
  "toast.show": ({ text, tone }) => showToast(text, tone),
});
