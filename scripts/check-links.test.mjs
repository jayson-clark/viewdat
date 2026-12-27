import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { anchors, check } from "./check-links.mjs";

describe("check-links", () => {
  it("makes anchors as GitHub and the site do", () => {
    const page = [
      "# 4. Values and `$state` references",
      "## Offline & persistence",
      "## Offline & persistence",
      "### `max_buffered_bytes` and _emphasis_ [linked](x.md) ##",
      "```",
      "# not a heading",
      "```",
      '<a id="by-hand"></a>',
    ].join("\n");
    expect([...anchors(page)]).toEqual([
      "4-values-and-state-references",
      "offline--persistence",
      "offline--persistence-1",
      "max_buffered_bytes-and-emphasis-linked",
      "by-hand",
    ]);
  });

  it("finds a missing file or heading, and nothing in code", () => {
    const root = mkdtempSync(join(tmpdir(), "viewdat-links-"));
    mkdirSync(join(root, "docs/guide"), { recursive: true });
    writeFileSync(join(root, "docs/guide/a.md"), "# Here\n");
    writeFileSync(
      join(root, "README.md"),
      [
        "# Top",
        "[ok](docs/guide/a.md#here) [site](/guide/a#here) [self](#top) [web](https://example.com/#x) `[code](nope.md)`",
        "[heading](docs/guide/a.md#gone) [file](docs/guide/b.md)",
        "[repo](https://github.com/jayson-clark/viewdat/blob/main/docs/guide/c.md)",
        "```md",
        "[fenced](nope.md)",
        "```",
        "[ref]: #nowhere",
      ].join("\n"),
    );
    expect(check(root, ["README.md"])).toEqual([
      "README.md:3: docs/guide/a.md#gone (no such heading)",
      "README.md:3: docs/guide/b.md (no such file)",
      "README.md:4: https://github.com/jayson-clark/viewdat/blob/main/docs/guide/c.md (no such file)",
      "README.md:8: #nowhere (no such heading)",
    ]);
    rmSync(root, { recursive: true });
  });
});
