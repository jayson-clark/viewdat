import { z } from "zod";
import { component, defineCatalog, token } from "@viewdat/catalog";

export const catalog = defineCatalog({
  name: "shop",
  version: 2,
  tokens: { tone: { neutral: 1, danger: 2 } },
  components: {
    Text: component({ props: z.object({ text: z.string(), tone: token("tone").optional().meta({ since: 2 }) }) }),
  },
});
