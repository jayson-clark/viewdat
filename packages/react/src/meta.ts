import type { Json } from "@viewdat/protocol";

/** The title a view's `meta` asks for: `meta.head.title`, else `meta.title` (a string; else undefined). For platform packages. */
export function metaTitle(meta: Readonly<Record<string, Json>>): string | undefined {
  const head = meta.head;
  const fromHead = typeof head === "object" && head !== null && !Array.isArray(head) ? head.title : undefined;
  if (typeof fromHead === "string") return fromHead;
  return typeof meta.title === "string" ? meta.title : undefined;
}
