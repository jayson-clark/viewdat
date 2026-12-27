import { expect, it } from "vitest";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { CLIENT_KINDS, SERVER_KINDS, fixtures, run, specDir } from "@viewdat/conformance";

// The runner must be able to fail: corrupt expectations and check they're caught.
it("detects wrong expectations in every client kind", async () => {
  const pick = (kind: any, file: string) => structuredClone(fixtures(kind).find((f) => f.file === file)!);
  const cases = [
    (() => {
      const f = pick("apply", "insert-end.json");
      f.data.expect.document.root.children.pop();
      return f;
    })(),
    (() => {
      const f = pick("apply", "duplicate-id.json");
      f.data.expect.error = "missing_target";
      return f;
    })(),
    (() => {
      const f = pick("refresh", "explicit-keep.json");
      f.data.expect.state.draft = "nope";
      return f;
    })(),
    (() => {
      const f = pick("dispatch", "latest-cancels-without-on-error.json");
      f.data.expect.cancelled = [];
      return f;
    })(),
    (() => {
      const f = pick("dispatch", "debounce-sends-latest.json");
      f.data.expect.requests[0].state.q = "he";
      return f;
    })(),
    (() => {
      const f = pick("dispatch", "sequence-stops-on-cancel.json");
      f.data.expect.log.unshift({ do: "toast.show", text: "first done" });
      return f;
    })(),
    (() => {
      const f = pick("dispatch", "queue-in-order-with-pending.json");
      f.data.steps[3].check.state.busy = false;
      return f;
    })(),
  ];
  for (const f of cases) expect((await run(f)).ok, f.name).toBe(false);
});

it("exports the server-side kinds as data, and leaves running them to the SDKs", async () => {
  for (const kind of SERVER_KINDS) expect(fixtures(kind).length, kind).toBeGreaterThan(0);
  const [stream] = fixtures("stream");
  expect(stream!.data.kind).toBe("stream");
  await expect(run(stream!)).rejects.toThrow(/server SDKs/);
});

it("exposes the shared catalogs that encode and http fixtures name", async () => {
  const { conformanceCatalog, conformanceCatalogs } = await import("@viewdat/conformance");
  expect(conformanceCatalogs()).toContain("fx");
  for (const kind of ["encode", "http"] as const) {
    for (const f of fixtures(kind)) {
      const cat = conformanceCatalog(f.data.catalog);
      expect(cat, f.name).toHaveProperty("components");
    }
  }
  expect(() => conformanceCatalog("../secrets")).toThrow(/invalid catalog name/);
});

it("lists every fixture kind the spec has", () => {
  // `catalog-compat` is run by @viewdat/catalog, not by a client core or a server SDK.
  const listed = [...CLIENT_KINDS, ...SERVER_KINDS, "catalog-compat"];
  expect([...listed].sort()).toEqual(readdirSync(join(specDir(), "conformance/fixtures")).sort());
});
