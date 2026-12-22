import type { ThemeFont, ThemeResource } from "@viewdat/catalog/runtime";
import type { ClientRuntime } from "./client.js";
import type { Diagnostic } from "./store.js";
import { isObj } from "./values.js";

/** The result of `Transport.loadTheme`. */
export type ThemeLoadResult =
  | { kind: "theme"; theme: unknown }
  | { kind: "error"; status: number; error?: { code: string; message?: string } }
  | { kind: "network"; message: string }
  | { kind: "invalid"; message: string };

/** Fetches a theme resource (`GET {baseUrl}/_viewdat/themes/{id}`, HTTP §10). */
export interface ThemeLoader {
  loadTheme(id: string, opts: { signal?: AbortSignal }): Promise<ThemeLoadResult>;
}

const FONT_KEY = /^[1-9]00(italic)?$/;
const HTTPS_URL = /^https:\/\/[^\s/?#]\S*$/;

function tokenMap(v: unknown): boolean {
  return v === undefined || (isObj(v) && Object.values(v).every(isObj));
}

/** Whether `v` is a valid theme resource (protocol §15.2): token maps, and fonts with weight keys and absolute `https:` urls. */
export function isThemeResource(v: unknown): v is ThemeResource {
  if (!isObj(v) || !tokenMap(v.tokens) || !tokenMap(v.dark)) return false;
  if (v.fonts === undefined) return true;
  if (!isObj(v.fonts)) return false;
  return Object.values(v.fonts).every((f) => {
    if (!isObj(f) || typeof f.family !== "string" || !isObj(f.files)) return false;
    const files = f.files as Record<string, unknown>;
    const keys = Object.keys(files);
    return keys.length > 0 && keys.every((k) => FONT_KEY.test(k) && typeof files[k] === "string" && HTTPS_URL.test(files[k]));
  });
}

/**
 * The fonts of a theme whose file urls `allows` permits (protocol §15.3). A url it refuses is dropped and
 * reported as `url_blocked`; a font left with no file is dropped too. Returns undefined when no font is left.
 * Pass `client.allowsUrl` and `(d) => client.diagnostic(d)`.
 */
export function checkFontUrls(
  resource: ThemeResource | null | undefined,
  allows: (url: string) => boolean,
  report?: (d: Diagnostic) => void,
): Record<string, ThemeFont> | undefined {
  if (!resource?.fonts) return undefined;
  let out: Record<string, ThemeFont> | undefined;
  for (const [name, font] of Object.entries(resource.fonts)) {
    const files: Record<string, string> = {};
    let any = false;
    for (const [weight, url] of Object.entries(font.files)) {
      if (allows(url)) {
        files[weight] = url;
        any = true;
      } else {
        report?.({
          code: "url_blocked",
          message: `theme font ${JSON.stringify(name)} file ${JSON.stringify(url.slice(0, 200))} blocked by allowUrls`,
          detail: { url, action: "themeFont" },
        });
      }
    }
    if (any) (out ??= {})[name] = { family: font.family, files };
  }
  return out;
}

/** Fetches one theme (persisted copy first, then the network): null when it couldn't be had (`theme_failed` was reported). */
export async function fetchTheme(client: ClientRuntime, id: string): Promise<ThemeResource | null> {
  const persister = await client.persister;
  const saved = persister ? await persister.loadTheme(id) : null;
  if (saved) return saved;
  const fail = (why: string): null => {
    client.diagnostic({ code: "theme_failed", message: `theme ${JSON.stringify(id)}: ${why}`, detail: { id } });
    return null;
  };
  const transport = client.transport;
  if (!transport.loadTheme) return fail("the transport can't load themes");
  let r: ThemeLoadResult;
  try {
    r = await transport.loadTheme(id, {});
  } catch (e) {
    return fail((e as Error)?.message ?? String(e));
  }
  if (r.kind === "network" || r.kind === "invalid") return fail(r.message);
  if (r.kind === "error") return fail(r.error?.code ? `${r.error.code} (HTTP ${r.status})` : `HTTP ${r.status}`);
  if (!isThemeResource(r.theme)) return fail("not a valid theme");
  persister?.saveTheme(id, r.theme);
  return r.theme;
}

/**
 * The client's themes (protocol §15.3): in memory by id for the life of the client, one fetch per id in flight
 * at a time (shared by every view). A failure isn't cached.
 */
export class ThemeCache {
  /** The themes that have arrived. One that came with the page is put here directly. */
  readonly ready = new Map<string, ThemeResource>();
  private readonly inflight = new Map<string, Promise<ThemeResource | null>>();

  constructor(private readonly fetchTheme: (id: string) => Promise<ThemeResource | null>) {}

  /** The theme if it has arrived. */
  get(id: string): ThemeResource | undefined {
    return this.ready.get(id);
  }

  /** The theme, fetching it unless cached; null when it couldn't be had (`theme_failed` was reported). */
  load(id: string): Promise<ThemeResource | null> {
    const hit = this.ready.get(id);
    if (hit) return Promise.resolve(hit);
    let p = this.inflight.get(id);
    if (!p) {
      p = this.fetchTheme(id).then(
        (t) => {
          if (t) this.ready.set(id, t);
          return t;
        },
        () => null,
      );
      this.inflight.set(id, p);
      void p.then(() => this.inflight.delete(id));
    }
    return p;
  }
}
