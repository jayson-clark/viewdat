import { describe, expect, it } from "vitest";
import { CLIENT_KINDS, fixtures, run } from "@viewdat/conformance";

for (const kind of CLIENT_KINDS) {
  describe(`${kind} fixtures`, () => {
    for (const f of fixtures(kind)) {
      it(f.name, async () => {
        const r = await run(f);
        if (!r.ok) expect({ message: r.message, actual: r.actual }).toEqual({ message: r.message, actual: r.expected });
      });
    }
  });
}
