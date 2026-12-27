/** A host app that shows views of a platform, `acme`, for the remote section tests. */
import { z } from "zod";
import { component, defineCatalog } from "@viewdat/catalog";
import { createApp, type Dimension, type Logger } from "@viewdat/server";
import { quiet } from "./helpers.js";

const label = z.object({ label: z.string().optional() });
export const menuCatalog = defineCatalog({
  name: "acme-menu",
  version: 3,
  components: { MenuList: component({ since: 1, children: true }), MenuItem: component({ since: 2, props: label, events: { press: 2 } }) },
});
export const shop = defineCatalog({
  name: "shop",
  version: 5,
  components: { Page: component({ since: 1, children: true }) },
  include: [{ catalog: menuCatalog, adopted: { 3: 2 } }],
});
export const SECRET = "remote-test-secret-0123456789abcdef0123456789";
export const KEY = { kid: "k1", secret: SECRET };

interface HostOptions {
  mode?: "production" | "development";
  sealKeys?: { kid: string; secret: string }[];
  /** What the `menu` section declares it varies on. */
  varies?: Dimension[];
  logger?: Logger;
  remote?: { baseUrl?: string; headers?: () => Record<string, string> };
}

/** The host, whose platform answers each request with `answer`. Its section `menu` shows the platform's view at `path`. */
export function hostWith(
  answer: (req: Request) => Response | Promise<Response>,
  { mode = "production", sealKeys, varies, logger = quiet, remote }: HostOptions = {},
) {
  const app = createApp({ catalog: shop, mode, logger, ...(sealKeys ? { sealKeys } : {}) });
  /** The URLs the platform was asked for. */
  const calls: string[] = [];
  const acme = app.remote("acme", {
    baseUrl: "https://menu.acme.test",
    part: "acme-menu",
    publishKeys: [KEY],
    fetch: async (input: string | URL | Request, init?: RequestInit) => {
      const req = new Request(input, init);
      calls.push(req.url);
      return answer(req);
    },
    ...remote,
  });
  app.section("menu", { ...(varies ? { varies } : {}), params: z.object({ path: z.string() }), render: (ctx, { path }) => acme.view(ctx, path) });
  return { app, acme, calls };
}

export const H = { "Viewdat-Protocol": "1.0", "Viewdat-Locale": "en", "Viewdat-Catalog": "shop@5" };
export const get = (path: string, headers: Record<string, string> = {}) => new Request(`https://shop.test${path}`, { headers: { ...H, ...headers } });
export const post = (body: object, headers: Record<string, string> = {}) =>
  new Request("https://shop.test/home", { method: "POST", headers: { ...H, "Content-Type": "application/json", ...headers }, body: JSON.stringify(body) });

/** A request to the host's publish endpoint. */
export const publishRequest = (body: string, signature: string) =>
  new Request("https://shop.test/_viewdat/remote/acme/publish", {
    method: "POST",
    headers: { "Content-Type": "application/json", "Viewdat-Signature": signature },
    body,
  });
