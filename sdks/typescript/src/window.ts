import type { Action } from "@viewdat/protocol";
import { ops } from "./ops.js";
import type { Source, SourceOp } from "./types.js";

/** Options for `feedWindow`: the list, the page just loaded, and how to bound and continue it. */
export interface WindowOptions {
  /** The id of the list the pages are appended to. */
  list: string;
  /** The number of the page just loaded. Pages have predictable ids, and `node` and `placeholder(n)` must carry the id of page `n`. */
  page: number;
  /** The loaded page's node. */
  node: Source;
  /** How many real pages stay in the tree: loading page `n` swaps page `n - maxPages` for its placeholder. */
  maxPages: number;
  /** The placeholder for page `n`: same id as the page, with an `appear` handler that loads it back (`feed.page`). */
  placeholder: (page: number) => Source;
  /** The list's next `endReached` action (it loads page `page + 1`). Absent: no more pages, and the handler is removed. */
  next?: Action | undefined;
}

/**
 * The ops that keep an infinite list bounded (docs/guide/interactivity.md, windowing): append the new page, swap the
 * oldest real page for its placeholder (`ifExists`, so a page that is already gone is no error), and point the
 * list's `endReached` at the next page. Page ids are derived from the page number, so the server remembers nothing.
 *
 *     [ops.setState(...), ...feedWindow({ list: "feed", page: n, node: Page(n), maxPages: 5, placeholder: Placeholder, next: more(n + 1) })]
 */
export function feedWindow(o: WindowOptions): SourceOp[] {
  const out: SourceOp[] = [ops.insert(o.list, o.node)];
  const old = o.page - o.maxPages;
  if (old >= 0) out.push(ops.replace(o.placeholder(old), { ifExists: true }));
  out.push(ops.update(o.list, { on: { endReached: o.next ?? null } }));
  return out;
}
