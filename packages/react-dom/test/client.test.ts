import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { catalogJsonOf } from "@viewdat/catalog/internal";
import { catalog } from "../../react/test/fixtures.js";

const ZOD = /TypeScript catalog, which brings zod/;
let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.resetModules();
  warn = vi.spyOn(console, "warn").mockImplementation(() => {});
});
afterEach(() => {
  vi.unstubAllGlobals();
  warn.mockRestore();
});

async function create(cat: unknown, times = 1) {
  const { createClient } = await import("../src/client.js");
  for (let i = 0; i < times; i++) createClient({ baseUrl: "https://api.example.com/ui", catalog: cat as typeof catalog });
}
const zodWarnings = () => warn.mock.calls.filter((c: unknown[]) => ZOD.test(String(c[0]))).length;

it("warns once in a development browser build given the TypeScript catalog", async () => {
  vi.stubGlobal("document", {});
  vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 Chrome/140" });
  await create(catalog, 3);
  expect(zodWarnings()).toBe(1);
});

it("says nothing for catalog.json, on the server, or under jsdom", async () => {
  vi.stubGlobal("document", {});
  vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 Chrome/140" });
  await create(catalogJsonOf(catalog));
  expect(zodWarnings()).toBe(0);

  vi.resetModules();
  vi.stubGlobal("document", undefined);
  await create(catalog);
  expect(zodWarnings()).toBe(0);

  vi.resetModules();
  vi.stubGlobal("document", {});
  vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 (linux) AppleWebKit/537.36 jsdom/31.0.1" });
  await create(catalog);
  expect(zodWarnings()).toBe(0);
});
