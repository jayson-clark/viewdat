import { isSnapshot as isSnapshotShape, type Snapshot as SnapshotOf } from "@viewdat/protocol";
import type { ThemeResource } from "@viewdat/catalog/runtime";

/** A view's document as it travels or is stored outside a load (protocol §10.1), with its theme resource. */
export type Snapshot = SnapshotOf<ThemeResource>;

/** Whether `value` has a snapshot's shape (protocol §10.1). The document itself is checked when it is installed. */
export const isSnapshot = isSnapshotShape as (value: unknown) => value is Snapshot;

/** Whether a client with this catalog (`name@version`) and locale may use `s` (protocol §10.1). */
export function snapshotFits(s: Snapshot, catalog: string, locale: string | undefined): boolean {
  return (s.catalog === undefined || s.catalog === catalog) && (s.locale === undefined || locale === undefined || s.locale === locale);
}
