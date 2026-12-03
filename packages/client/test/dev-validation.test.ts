import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Document } from "@viewdat/protocol";
import { createClient, type Diagnostic, type ViewHost } from "@viewdat/client";
import { checkSchema } from "../src/dev/validator.ts";
import { fixtures } from "../../conformance/src/index.ts";

const catalogJson = {
  name: "shop",
  version: 1,
  minProtocol: "1.0",
  components: { Stack: { since: 1, props: { type: "object" }, children: true }, Text: { since: 1, props: { type: "object" } } },
};

const validDoc = (): Document => ({
  viewdat: "1.0",
  path: "/x",
  root: { type: "Stack", id: "root", children: [{ type: "Text", id: "t", props: { text: "hi" } }] },
});
// `path` must start with "/", and `bogus` is not a document property
const invalidDoc = () => ({ ...validDoc(), path: "nope", bogus: 1 }) as unknown as Document;

const host = (): ViewHost => ({ navigate() {}, back() {}, openUrl() {}, hasAppAction: () => false, runAppAction() {} });
const flush = async () => {
  // The validator module is imported lazily (and transformed on first use in tests): give it room to load.
  for (let i = 0; i < 200; i++) await new Promise((r) => setImmediate(r));
};

function setup(options: { validate?: "dev" | "always" | "never" } = {}) {
  const diags: Diagnostic[] = [];
  const client = createClient({
    baseUrl: "https://api.test",
    catalog: catalogJson,
    platform: "web",
    fetch: (async () => new Response(JSON.stringify(validDoc()), { headers: { "Content-Type": "application/vnd.viewdat+json" } })) as unknown as typeof fetch,
    onDiagnostic: (d) => diags.push(d),
    ...options,
  });
  const view = client.openView("/x", host());
  return { client, view, schema: () => diags.filter((d) => d.code === "schema_violation") };
}

afterEach(() => vi.unstubAllEnvs());

describe("development schema validation", () => {
  it("reports a schema-invalid document with its JSON pointer path", async () => {
    const { view, schema } = setup();
    view.setDocument(invalidDoc());
    await flush(); // the validator loads lazily; payloads seen before it is ready are checked when it resolves
    expect(schema()).toHaveLength(1);
    const d = schema()[0]!;
    expect(d.message).toMatch(/document violates protocol\.schema\.json/);
    expect((d.detail as any).kind).toBe("document");
    const paths = (d.detail as any).issues.map((i: any) => i.path);
    expect(paths).toContain("/path");
    expect(view.getSnapshot().status).toBe("ready"); // advisory: behavior is unchanged
  });

  it("checks synchronously once the validator has loaded", async () => {
    const { view, schema } = setup();
    view.setDocument(validDoc());
    await flush();
    view.setDocument(invalidDoc());
    expect(schema()).toHaveLength(1);
  });

  it("reports a schema-invalid batch, including from sources other than events", async () => {
    const { view, schema } = setup();
    view.setDocument(validDoc());
    await flush();
    await view.applyBatch([{ op: "update", id: "t", props: { text: "yo" }, extra: true } as never], "stream");
    expect(schema()).toHaveLength(1);
    expect((schema()[0]!.detail as any).kind).toBe("batch");
    expect((schema()[0]!.detail as any).issues[0].path).toMatch(/^\/ops\/0/);
  });

  it("is silent for valid documents and batches", async () => {
    const { view, schema } = setup();
    view.setDocument(validDoc());
    await view.applyBatch([{ op: "update", id: "t", props: { text: "yo" } }], "channel");
    await flush();
    expect(schema()).toEqual([]);
  });

  it("does nothing when validation is off", async () => {
    const { view, schema } = setup({ validate: "never" });
    view.setDocument(invalidDoc());
    await view.applyBatch([{ op: "bogus" } as never], "local");
    await flush();
    expect(schema()).toEqual([]);
  });

  it("does nothing in production, where the validator is never loaded", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const { view, schema } = setup({ validate: "always" });
    view.setDocument(invalidDoc());
    await view.applyBatch([{ op: "bogus" } as never], "local");
    await flush();
    expect(schema()).toEqual([]);
  });
});

describe("generated validators", () => {
  it("are up to date with spec/schema/protocol.schema.json", () => {
    const script = new URL("../scripts/gen-validators.mjs", import.meta.url).pathname;
    expect(() => execFileSync(process.execPath, [script, "--check"], { stdio: "pipe" })).not.toThrow();
  });

  it("accept every valid conformance fixture document and batch", () => {
    let n = 0;
    for (const f of fixtures("apply")) {
      if (!f.data.expect?.document || f.data.before?.viewdat === undefined) continue;
      expect(checkSchema("document", f.data.before), `${f.name} before`).toEqual([]);
      expect(checkSchema("batch", { ops: f.data.ops }), `${f.name} ops`).toEqual([]);
      n++;
    }
    expect(n).toBeGreaterThan(20);
  });

  it("agree with the conformance validate fixtures for Document, Batch, and ChannelMessage", () => {
    const kinds = { Document: "document", Batch: "batch", ChannelMessage: "channel" } as const;
    for (const f of fixtures("validate")) {
      const kind = kinds[f.data.def as keyof typeof kinds];
      if (f.data.schema !== "protocol" || !kind) continue;
      expect(checkSchema(kind, f.data.input).length === 0, f.data.description).toBe(f.data.valid);
    }
  });
});
