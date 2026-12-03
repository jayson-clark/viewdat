import { createClient as createCoreClient, type ClientOptions, type ViewdatClient } from "@viewdat/client";

export type WebClientOptions = ClientOptions;

/** `createClient` with `platform: "web"`. */
export function createClient(options: WebClientOptions): ViewdatClient {
  return createCoreClient({ ...options, platform: options.platform ?? "web" });
}
