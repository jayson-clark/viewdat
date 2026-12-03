import { z } from "zod";
import { component, defineCatalog, token } from "@viewdat/catalog";

export const catalog = defineCatalog({
  name: "std",
  version: 2,
  tokens: { tone: ["neutral", "danger"] },
  components: { Text: component({ props: z.object({ tone: token("tone").optional() }) }) },
});
