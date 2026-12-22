/** What an app is made of: its configuration, and what is registered on it. `App` fills it; the pipeline serves from it. */
import type { Catalog, CatalogInfo } from "@viewdat/catalog";
import type { z } from "zod";
import type { AppOptions, ChannelAuthorize, EventHandler, ViewDef } from "./app.js";
import type { Mode } from "./encode.js";
import type { Logger } from "./errors.js";
import type { SectionDef } from "./expand.js";
import type { Remote } from "./remote/remote.js";
import type { Route } from "./routes.js";
import type { Sealer } from "./seal.js";
import type { ThemeResolver } from "./themes.js";
import type { SourceOp } from "./types.js";

export interface EventDef {
  args?: z.ZodType;
  state?: z.ZodType;
  sealed?: boolean;
  handler: EventHandler<any, any, any, any>;
}

/** A registered view: its definition and its events by name. */
export interface ViewEntry {
  def: ViewDef<any, any, any>;
  events: Map<string, EventDef>;
}

/** An app's configuration and what is registered on it. */
export interface Registry {
  readonly opts: AppOptions<any, any>;
  readonly catalog: Catalog<any, any, any>;
  readonly info: CatalogInfo;
  readonly mode: Mode;
  readonly dev: boolean;
  readonly basePath: string;
  readonly maxBodyBytes: number;
  readonly logger: Logger;
  readonly deferTimeout: number;
  readonly sealer: Sealer | undefined;
  readonly views: Route<ViewEntry>[];
  readonly globalEvents: Map<string, EventDef>;
  readonly sections: Map<string, SectionDef>;
  readonly channelRoutes: { pattern: string; re: RegExp; keys: string[]; authorize: ChannelAuthorize<any, any, any> }[];
  themes: ThemeResolver<any> | undefined;
  /** Platforms whose views this app shows as remote sections (sections §8), by namespace. */
  readonly remotes: Map<string, Remote>;
  /** Publishes a source batch (`app.publish`), for batches a platform forwards (sections §8.4). */
  publish: (channel: string, ops: SourceOp[]) => Promise<number>;
}
