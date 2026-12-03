// The catalog all three interop apps share. The driver exports it to JSON for the Python and Rust apps.
import { z } from "zod";
import { component, defineCatalog } from "@viewdat/catalog";

export const catalog = defineCatalog({
  name: "interop",
  version: 1,
  components: {
    Stack: component({ since: 1, children: true }),
    Text: component({ since: 1, props: z.object({ text: z.string() }) }),
    Button: component({ since: 1, props: z.object({ label: z.string() }), events: { press: 1 } }),
  },
});
