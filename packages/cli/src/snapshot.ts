import type { CatalogJson } from "@viewdat/catalog/runtime";
import { MEDIA_TYPE, PROTOCOL_VERSION, type Document, type Snapshot } from "@viewdat/protocol";

/** What `viewdat snapshot` writes for one path and locale (protocol §10.1): always with its catalog and locale. */
export type SnapshotRecord = Snapshot & { catalog: string; locale: string };

export interface SnapshotOptions {
  /** The server, e.g. `https://api.example.com`. */
  baseUrl: string;
  catalog: CatalogJson;
  paths: readonly string[];
  /** One snapshot per path and locale. */
  locales: readonly string[];
  /** The `Viewdat-Platform` to load as. Default: `"web"`. */
  platform?: string;
  /** The `Viewdat-Timezone` to load in. Default: `"UTC"`. */
  timezone?: string;
  /** Keep documents served `Cache-Control: private` or `no-store` (by default they are refused: they may be personal). */
  allowPrivate?: boolean;
  /** How many loads run at once. Default: 8. */
  concurrency?: number;
  fetch?: typeof fetch;
  /** Warnings that don't stop the run. Default: none are reported. */
  warn?: (message: string) => void;
}

/** Request headers the server varies on that a snapshot fixes, and what to tell the user about each. */
const FIXED: Record<string, string> = {
  "viewdat-platform": "the platform (--platform)",
  "viewdat-timezone": "the time zone (--timezone)",
  "viewdat-app-version": "the app version (none was sent)",
};

/**
 * Loads each path in each locale anonymously, as a client of this catalog would, and returns their snapshots, in the
 * order of `locales` then `paths`. Fails on an error response, a progressive or invalid body, and (unless
 * `allowPrivate`) a document served `private` or `no-store`, or one that varies on everything (`Vary: *`).
 */
export async function takeSnapshots(o: SnapshotOptions): Promise<SnapshotRecord[]> {
  const doFetch = o.fetch ?? fetch;
  const warn = o.warn ?? (() => {});
  const base = o.baseUrl.replace(/\/+$/, "");
  const catalog = `${o.catalog.name}@${o.catalog.version}`;
  for (const path of o.paths) if (!path.startsWith("/")) throw new Error(`${path}: a path starts with "/"`);
  const themes = new Map<string, Promise<Record<string, unknown>>>();
  const theme = (id: string) => {
    let t = themes.get(id);
    if (!t) {
      t = doFetch(`${base}/_viewdat/themes/${encodeURIComponent(id)}`).then(async (r) => {
        if (!r.ok) throw new Error(`theme ${id}: HTTP ${r.status}`);
        return (await r.json()) as Record<string, unknown>;
      });
      themes.set(id, t);
    }
    return t;
  };

  const load = async (locale: string, path: string): Promise<SnapshotRecord> => {
    const res = await doFetch(base + path, {
      headers: {
        Accept: MEDIA_TYPE,
        "Viewdat-Protocol": PROTOCOL_VERSION,
        "Viewdat-Catalog": catalog,
        "Viewdat-Platform": o.platform ?? "web",
        "Viewdat-Locale": locale,
        "Viewdat-Timezone": o.timezone ?? "UTC",
      },
    });
    const where = `${path} (${locale})`;
    if (res.status !== 200 && res.status !== 204) throw new Error(`${where}: HTTP ${res.status}${await errorCode(res)}`);
    const cache = (res.headers.get("cache-control") ?? "").toLowerCase();
    const directives = new Set(cache.split(",").map((d) => d.trim().split("=")[0]));
    const vary = new Set((res.headers.get("vary") ?? "").split(",").map((h) => h.trim().toLowerCase()));
    if (!o.allowPrivate && (directives.has("private") || directives.has("no-store") || vary.has("*"))) {
      await res.body?.cancel();
      throw new Error(
        `${where} is served "Cache-Control: ${cache}"${vary.has("*") ? ' with "Vary: *"' : ""}, so it may be personal and can't be bundled. Declare what the view varies by (varies, without "user") so it is served public, or pass --allow-private if it is the same for every signed-out visitor.`,
      );
    }
    for (const [header, what] of Object.entries(FIXED)) {
      if (vary.has(header)) warn(`${where} varies by ${what}: the snapshot holds the one this run asked for`);
    }
    const etag = res.headers.get("etag") ?? undefined;
    let document: Document | null = null;
    if (res.status === 200) {
      const type = res.headers.get("content-type") ?? "";
      if (!type.startsWith(MEDIA_TYPE)) throw new Error(`${where}: expected ${MEDIA_TYPE}, got ${type || "no Content-Type"}`);
      const body: unknown = await res.json();
      if (typeof body !== "object" || body === null || typeof (body as { path?: unknown }).path !== "string") {
        throw new Error(`${where}: the response isn't a document`);
      }
      document = body as Document;
    }
    const record: SnapshotRecord = { path, document, ...(etag && { etag }), catalog, locale };
    if (typeof document?.theme === "string") record.theme = await theme(document.theme);
    return record;
  };

  const jobs = o.locales.flatMap((locale) => o.paths.map((path) => () => load(locale, path)));
  const out: SnapshotRecord[] = new Array(jobs.length);
  let next = 0;
  const worker = async () => {
    while (next < jobs.length) {
      const i = next++;
      out[i] = await jobs[i]!();
    }
  };
  await Promise.all(Array.from({ length: Math.min(o.concurrency ?? 8, jobs.length) }, worker));
  return out;
}

async function errorCode(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { error?: { code?: string } };
    return body.error?.code ? ` ${body.error.code}` : "";
  } catch {
    return "";
  }
}
