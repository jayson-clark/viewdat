import type { CatalogJson } from "@viewdat/catalog/runtime";

/** What `viewdat snapshot` writes for one path and locale (protocol §10.1). */
export interface SnapshotRecord {
  path: string;
  document: Record<string, unknown> | null;
  etag?: string;
  catalog: string;
  locale: string;
  theme?: unknown;
}

export interface SnapshotOptions {
  /** The server, e.g. `https://api.example.com`. */
  baseUrl: string;
  catalog: CatalogJson;
  paths: readonly string[];
  /** One snapshot per path and locale. */
  locales: readonly string[];
  platform: string;
  timezone: string;
  /** Keep documents served `Cache-Control: private` (by default they are refused: they may be personal). */
  allowPrivate: boolean;
  fetch?: typeof fetch;
  /** Warnings that don't stop the run. */
  warn: (message: string) => void;
}

const MEDIA_TYPE = "application/vnd.viewdat+json";

/** Request headers the server varies on that a snapshot fixes, and what to tell the user about each. */
const FIXED: Record<string, string> = {
  "viewdat-platform": "the platform (--platform)",
  "viewdat-timezone": "the time zone (--timezone)",
  "viewdat-app-version": "the app version (none was sent)",
};

/**
 * Loads each path anonymously, as a client of this catalog would, and returns its snapshots. Fails on an error
 * response, a progressive or invalid body, and (unless `allowPrivate`) a document served `private` or `no-store`.
 */
export async function takeSnapshots(o: SnapshotOptions): Promise<SnapshotRecord[]> {
  const doFetch = o.fetch ?? fetch;
  const base = o.baseUrl.replace(/\/+$/, "");
  const catalog = `${o.catalog.name}@${o.catalog.version}`;
  const themes = new Map<string, Promise<unknown>>();
  const theme = (id: string) => {
    let t = themes.get(id);
    if (!t) {
      t = doFetch(`${base}/_viewdat/themes/${encodeURIComponent(id)}`).then(async (r) => {
        if (!r.ok) throw new Error(`theme ${id}: HTTP ${r.status}`);
        return r.json();
      });
      themes.set(id, t);
    }
    return t;
  };
  const out: SnapshotRecord[] = [];
  for (const locale of o.locales) {
    for (const path of o.paths) {
      if (!path.startsWith("/")) throw new Error(`${path}: a path starts with "/"`);
      const res = await doFetch(base + path, {
        headers: {
          Accept: MEDIA_TYPE,
          "Viewdat-Protocol": "1.0",
          "Viewdat-Catalog": catalog,
          "Viewdat-Platform": o.platform,
          "Viewdat-Locale": locale,
          "Viewdat-Timezone": o.timezone,
        },
      });
      const where = `${path} (${locale})`;
      if (res.status !== 200 && res.status !== 204) throw new Error(`${where}: HTTP ${res.status}${await errorCode(res)}`);
      const cache = (res.headers.get("cache-control") ?? "").toLowerCase();
      if (!o.allowPrivate && /\b(private|no-store)\b/.test(cache)) {
        throw new Error(
          `${where} is served "Cache-Control: ${cache}", so it may be personal and can't be bundled. Declare what the view varies by (varies, without "user") so it is served public, or pass --allow-private if it is the same for every signed-out visitor.`,
        );
      }
      const vary = (res.headers.get("vary") ?? "").toLowerCase();
      for (const [header, what] of Object.entries(FIXED)) {
        if (vary.includes(header)) o.warn(`${where} varies by ${what}: the snapshot holds the one this run asked for`);
      }
      const etag = res.headers.get("etag") ?? undefined;
      let document: Record<string, unknown> | null = null;
      if (res.status === 200) {
        const type = res.headers.get("content-type") ?? "";
        if (!type.startsWith(MEDIA_TYPE)) throw new Error(`${where}: expected ${MEDIA_TYPE}, got ${type || "no Content-Type"}`);
        const body: unknown = await res.json();
        if (typeof body !== "object" || body === null || typeof (body as { path?: unknown }).path !== "string") {
          throw new Error(`${where}: the response isn't a document`);
        }
        document = body as Record<string, unknown>;
      }
      const record: SnapshotRecord = { path, document, ...(etag && { etag }), catalog, locale };
      const id = document?.theme;
      if (typeof id === "string") record.theme = await theme(id);
      out.push(record);
    }
  }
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
