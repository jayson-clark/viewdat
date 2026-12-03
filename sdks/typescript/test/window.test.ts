import { describe, expect, it } from "vitest";
import { ops, server, feedWindow } from "@viewdat/server";

const page = (n: number) => ({ type: "Stack", id: `page-${n}` });
const placeholder = (n: number) => ({ type: "Stack", id: `page-${n}`, props: { estimatedHeight: 1600 } });
const more = (n: number) => server("feed.more", { args: { page: n }, concurrency: "drop" });

describe("window", () => {
  it("inserts the page and points endReached at the next one while the window isn't full", () => {
    expect(feedWindow({ list: "feed", page: 2, node: page(2), maxPages: 5, placeholder, next: more(3) })).toEqual([
      ops.insert("feed", page(2)),
      ops.update("feed", { on: { endReached: more(3) } }),
    ]);
  });

  it("swaps page n - size for its placeholder with ifExists, in the order insert, replace, update", () => {
    expect(feedWindow({ list: "feed", page: 7, node: page(7), maxPages: 5, placeholder, next: more(8) })).toEqual([
      ops.insert("feed", page(7)),
      ops.replace(placeholder(2), { ifExists: true }),
      ops.update("feed", { on: { endReached: more(8) } }),
    ]);
    expect(feedWindow({ list: "feed", page: 5, node: page(5), maxPages: 5, placeholder, next: more(6) })[1]).toEqual({
      op: "replace",
      id: "page-0",
      node: placeholder(0),
      ifExists: true,
    });
  });

  it("removes endReached after the last page", () => {
    expect(feedWindow({ list: "feed", page: 1, node: page(1), maxPages: 5, placeholder })[1]).toEqual({ op: "update", id: "feed", on: { endReached: null } });
  });
});
