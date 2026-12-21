import { BUILTIN_ACTIONS, PROTOCOL_MAJOR, PROTOCOL_VERSION, parseVersion } from "@viewdat/protocol";
import type { ActionName, Catalog, CatalogInfo, ComponentName } from "@viewdat/catalog";
import { ViewdatError } from "./errors.js";

/** What the client told us about itself (http.md §2). */
export interface ClientInfo<Cat = Catalog<any, any, any>> {
  /** `Viewdat-Protocol`; `"1.0"` when absent (http.md §2). */
  protocol: string;
  /** From `Viewdat-Catalog: name@N`; the server catalog's own version when absent. */
  catalog: { name: string; version: number };
  platform?: string;
  appVersion?: string;
  /** `Viewdat-Locale`; absent means the server's default locale. */
  locale?: string;
  /** IANA time zone from `Viewdat-Timezone`. */
  timezone?: string;
  /** Whether this client's catalog version has a component or app action (built-in actions: always). */
  supports(name: ComponentName<Cat> | ActionName<Cat> | (string & {})): boolean;
}

const BUILTINS = new Set<string>(BUILTIN_ACTIONS);

/**
 * Parses the client headers. Throws 426 for another protocol major version
 * and 400 for a malformed header or another catalog's name.
 */
export function parseClient(headers: Headers, catalog: Catalog<any, any, any>, info: CatalogInfo): ClientInfo {
  // A request without the header counts as 1.0, whatever the server's own version is (protocol §8).
  const protocol = headers.get("viewdat-protocol")?.trim() || "1.0";
  const pv = parseVersion(protocol);
  if (!pv) throw new ViewdatError("invalid_request", { status: 400, message: `malformed Viewdat-Protocol "${protocol}"` });
  if (pv.major !== PROTOCOL_MAJOR) {
    throw new ViewdatError("protocol_unsupported", { status: 426, message: `this server speaks protocol ${PROTOCOL_VERSION}; the client sent ${protocol}` });
  }

  let version = catalog.version;
  const cat = headers.get("viewdat-catalog")?.trim();
  if (cat) {
    const m = /^([a-z][a-z0-9-]*)@(\d{1,9})$/.exec(cat);
    if (!m) throw new ViewdatError("invalid_request", { status: 400, message: `malformed Viewdat-Catalog "${cat}" (expected name@version)` });
    if (m[1] !== catalog.name) {
      throw new ViewdatError("catalog_mismatch", { status: 400, message: `this server serves catalog "${catalog.name}"; the client sent "${m[1]}"` });
    }
    // Nothing is newer than the server's own version, and each version is a render variant of its own.
    version = Math.min(Number(m[2]), catalog.version);
  }

  const client: ClientInfo = {
    protocol,
    catalog: { name: catalog.name, version },
    supports(name: string) {
      if (BUILTINS.has(name)) return true;
      const since = info.componentSince(name) ?? info.actionSince(name);
      return since !== undefined && since <= version;
    },
  };
  const platform = headers.get("viewdat-platform")?.trim();
  if (platform) client.platform = platform;
  const appVersion = headers.get("viewdat-app-version")?.trim();
  if (appVersion) client.appVersion = appVersion;
  const locale = headers.get("viewdat-locale")?.trim();
  if (locale) client.locale = locale;
  const tz = headers.get("viewdat-timezone")?.trim();
  if (tz) client.timezone = tz;
  return client;
}
