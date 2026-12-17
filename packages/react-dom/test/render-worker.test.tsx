// @vitest-environment jsdom
import { act } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { hydrateRoot, type Root } from "react-dom/client";
import { ViewdatProvider, ViewdatView, createClient, readDocumentScript } from "@viewdat/react-dom";
import { createRenderWorker, renderDocumentToString } from "@viewdat/react-dom/server";
import { catalog, doc, fakeTransport, registry } from "../../react/test/fixtures.js";

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

const page = () => ({ ...doc({ type: "Text", id: "t", props: { text: "from the worker" } }, undefined, "/a"), meta: { title: "A page" } });

it("renders a snapshot into body, head, and script that hydrate without a request", async () => {
  const worker = createRenderWorker({ registry });
  const out = worker.render({ snapshot: { path: "/a", document: page(), etag: '"e1"' }, as: "region" });
  expect(out.body).toBe(renderDocumentToString(page(), { registry, as: "region" }));
  expect(out.head).toBe("<title>A page</title>");
  expect(out.script).toContain('id="viewdat-doc"');
  expect(out.live).toBe(false);
  const live = worker.render({ snapshot: { path: "/a", document: { ...page(), channels: ["news"] } } });
  expect(live.live).toBe(true);

  const { transport } = fakeTransport({});
  const load = vi.spyOn(transport, "loadDocument");
  const client = createClient({ baseUrl: "https://x", catalog, platform: "web", transport });
  const el = document.createElement("div");
  el.innerHTML = out.body;
  document.body.append(el);
  document.body.insertAdjacentHTML("beforeend", out.script);
  const saved = readDocumentScript()!;
  expect(saved.etag).toBe('"e1"');
  const recoverable = vi.fn();
  await act(async () => {
    root = hydrateRoot(
      el,
      <ViewdatProvider client={client} registry={registry}>
        <ViewdatView path="/a" initialDocument={saved.document} initialEtag={saved.etag!} />
      </ViewdatProvider>,
      { onRecoverableError: recoverable },
    );
  });
  expect(recoverable).not.toHaveBeenCalled();
  expect(load).not.toHaveBeenCalled();
});

it("serves newline-delimited JSON: one answer per line, errors answered with the id", async () => {
  const worker = createRenderWorker({ registry });
  const req = (id: number) => JSON.stringify({ id, snapshot: { path: "/a", document: page() } });
  async function* input() {
    // Lines split across chunks, as a pipe delivers them.
    const all = `${req(1)}\n${JSON.stringify({ id: 2, snapshot: { path: "/a" } })}\nnot json\n${req(3)}`;
    yield new TextEncoder().encode(all.slice(0, 10));
    yield all.slice(10);
  }
  const lines: string[] = [];
  await worker.serve(input(), (l) => lines.push(l));
  const answers = lines.map((l) => JSON.parse(l));
  expect(lines.every((l) => l.endsWith("\n") && !l.slice(0, -1).includes("\n"))).toBe(true);
  expect(answers.map((a) => a.id)).toEqual([1, 2, null, 3]);
  expect(answers[0].body).toContain("from the worker");
  expect(answers[1].error.message).toContain("snapshot");
  expect(answers[2].error.message).toBeTruthy();
  expect(answers[3].head).toBe("<title>A page</title>");
});

it("runs as a process: a request on stdin, the answer on stdout", async () => {
  const { spawn } = await import("node:child_process");
  const { createRequire } = await import("node:module");
  const { join } = await import("node:path");
  const tsx = createRequire(join(import.meta.dirname, "x.js")).resolve("tsx/cli");
  const tsconfig = join(import.meta.dirname, "../../react/test/tsconfig.json");
  const proc = spawn(process.execPath, [tsx, "--tsconfig", tsconfig, join(import.meta.dirname, "fixtures/render-worker.ts")], {
    stdio: ["pipe", "pipe", "inherit"],
  });
  let out = "";
  const answered = new Promise<string>(
    (resolve) =>
      proc.stdout.on("data", (b: Buffer) => {
        out += b.toString();
        if (out.includes("\n")) resolve(out);
      }) && proc.on("exit", () => resolve(out)),
  );
  proc.stdin.write(`${JSON.stringify({ id: "a", snapshot: { path: "/a", document: page() } })}\n`);
  const answer = JSON.parse(await answered);
  proc.stdin.end();
  await new Promise((r) => proc.on("exit", r));
  expect(answer.id).toBe("a");
  expect(answer.body).toContain("from the worker");
}, 30_000);
