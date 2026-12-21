import { expect, it } from "vitest";
import { clientCatalog, component, defineCatalog, exportCatalog } from "@viewdat/catalog";
import { createApp } from "@viewdat/server";
import { z } from "zod";

it("createApp refuses a client catalog, which can't check or version props", () => {
  const catalog = defineCatalog({ name: "shop", version: 1, components: { Text: component({ since: 1, props: z.object({ text: z.string() }) }) } });
  expect(() => createApp({ catalog: clientCatalog(exportCatalog(catalog)) as never })).toThrow(/client catalog/);
});
