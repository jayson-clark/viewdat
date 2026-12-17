import type { Document } from "@viewdat/protocol";
import type { ThemeResource } from "@viewdat/catalog/runtime";

/**
 * A view's document as it travels or is stored outside a load (protocol §10.1): embedded in a server-rendered page
 * (`documentScript`), persisted by the client, or bundled with an app.
 */
export interface Snapshot {
  /** The view path the document was loaded at. */
  path: string;
  /** The document, or `null` for an empty view (protocol §2.1). */
  document: Document | null;
  /** The `ETag` it was served with; present only while no op has changed the document since. */
  etag?: string;
  /** `name@version` of the catalog it was rendered for. A client ignores a snapshot for another one. */
  catalog?: string;
  /** The locale it was rendered for. A client ignores a snapshot for another one. */
  locale?: string;
  /** The theme resource `document.theme` names, so the view opens with its theme without a fetch. */
  theme?: ThemeResource;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Whether `value` has a snapshot's shape (protocol §10.1). The document itself is checked when it is installed. */
export function isSnapshot(value: unknown): value is Snapshot {
  if (!isObject(value) || typeof value.path !== "string" || !value.path.startsWith("/")) return false;
  const d = value.document;
  if (d !== null && !(isObject(d) && typeof d.viewdat === "string" && typeof d.path === "string")) return false;
  if (value.etag !== undefined && typeof value.etag !== "string") return false;
  if (value.catalog !== undefined && typeof value.catalog !== "string") return false;
  if (value.locale !== undefined && typeof value.locale !== "string") return false;
  return value.theme === undefined || isObject(value.theme);
}

/** Whether a client with this catalog (`name@version`) and locale may use `s` (protocol §10.1). */
export function snapshotFits(s: Snapshot, catalog: string, locale: string | undefined): boolean {
  return (s.catalog === undefined || s.catalog === catalog) && (s.locale === undefined || locale === undefined || s.locale === locale);
}
