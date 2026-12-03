import type { Document, Node, Op } from "@viewdat/protocol";

/** A feed view with `rows` rows of 10 nodes each (rows * 10 + 2 nodes). */
export function feedDocument(rows = 200): Document {
  const children: Node[] = [];
  for (let i = 0; i < rows; i++) {
    children.push({
      type: "Row",
      id: `row-${i}`,
      props: { selected: { $state: `sel-${i}` } },
      children: [
        { type: "Avatar", props: { url: `https://img.test/${i}.png` } },
        {
          type: "Stack",
          children: [
            { type: "Text", id: `title-${i}`, props: { text: `Item ${i}`, variant: "title" } },
            { type: "Text", props: { text: "Subtitle text", tone: "neutral" } },
          ],
        },
        { type: "Badge", id: `badge-${i}`, props: { count: i } },
        {
          type: "Button",
          id: `like-${i}`,
          props: { label: "Like", busy: { $state: `liking-${i}` } },
          on: { press: { do: "server", event: "post.like", args: { id: i }, pending: `liking-${i}`, concurrency: "drop", concurrencyKey: `like-${i}` } },
        },
        { type: "Text", props: { text: "Footer" } },
        { type: "Divider" },
        { type: "Spacer" },
      ],
    });
  }
  return {
    viewdat: "1.0",
    path: "/feed",
    root: { type: "Stack", id: "root", children: [{ type: "List", id: "feed", children }] },
    state: { q: "" },
  };
}

/** A mixed batch of `n` ops against feedDocument(): updates, replaces, inserts, removes, moves, setState. */
export function mixedBatch(n: number, rows = 200): Op[] {
  const ops: Op[] = [];
  for (let i = 0; i < n; i++) {
    const r = (i * 7) % rows;
    switch (i % 6) {
      case 0:
        ops.push({ op: "update", id: `badge-${r}`, props: { count: i } });
        break;
      case 1:
        ops.push({ op: "replace", id: `title-${r}`, node: { type: "Text", props: { text: `New ${i}` } } });
        break;
      case 2:
        ops.push({ op: "insert", parent: "feed", nodes: [{ type: "Row", id: `new-${i}`, children: [{ type: "Text", props: { text: "x" } }] }] });
        break;
      case 3:
        ops.push({ op: "setState", values: { [`sel-${r}`]: true } });
        break;
      case 4:
        ops.push({ op: "move", id: `row-${r}`, parent: "feed", at: "start" });
        break;
      case 5:
        ops.push({ op: "update", id: `like-${r}`, props: { label: `Liked ${i}` } });
        break;
    }
  }
  return ops;
}
