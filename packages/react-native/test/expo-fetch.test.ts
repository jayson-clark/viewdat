import { beforeEach, describe, expect, it, vi } from "vitest";
import { runtimeOf } from "@viewdat/client/internal";
import { catalog } from "../../react/test/fixtures.js";

vi.mock("react-native", async () => (await import("./react-native.mock.js")).reactNative);

const expo = vi.hoisted(() => ({ fetch: vi.fn() as ReturnType<typeof vi.fn> | undefined }));
vi.mock("../src/expo-fetch.js", async (importOriginal) => {
  const orig = await importOriginal<typeof import("../src/expo-fetch.js")>();
  return { ...orig, expoFetch: () => expo.fetch, expoFetchStream: (f = expo.fetch) => orig.expoFetchStream(f as never) };
});

const { createClient } = await import("@viewdat/react-native");

beforeEach(() => {
  expo.fetch = vi.fn();
});

describe("expo/fetch streaming", () => {
  it("uses expo's fetch for streaming bodies when it is available", async () => {
    const encoder = new TextEncoder();
    expo.fetch!.mockResolvedValue(
      new Response(new ReadableStream({ start: (c) => (c.enqueue(encoder.encode("line 1\nline 2\n")), c.close()) }), {
        status: 200,
        headers: { "content-type": "application/x-ndjson" },
      }),
    );
    const client = createClient({ baseUrl: "https://x", catalog, streaming: { progressive: true } });
    const streamFetch = runtimeOf(client).options.streamFetch!;
    expect(streamFetch).toBeTypeOf("function");
    const res = await streamFetch("https://x/a", { method: "GET", headers: { A: "b" }, signal: new AbortController().signal });
    let text = "";
    for await (const chunk of res.body) text += chunk;
    expect(text).toBe("line 1\nline 2\n");
    expect(expo.fetch).toHaveBeenCalledWith("https://x/a", expect.objectContaining({ method: "GET", headers: { A: "b" } }));
  });

  it("falls back to XMLHttpRequest without it, and an explicit streamFetch wins", () => {
    expo.fetch = undefined;
    const fallback = runtimeOf(createClient({ baseUrl: "https://x", catalog, streaming: { progressive: true } })).options.streamFetch;
    expect(fallback).toBeTypeOf("function");
    expect(String(fallback)).not.toContain("expoFetch");
    expo.fetch = vi.fn();
    const mine = vi.fn();
    expect(runtimeOf(createClient({ baseUrl: "https://x", catalog, streaming: { progressive: true }, streamFetch: mine })).options.streamFetch).toBe(mine);
    expect(expo.fetch).not.toHaveBeenCalled();
  });

  it("leaves non-streaming clients alone", () => {
    expect(runtimeOf(createClient({ baseUrl: "https://x", catalog })).options.streamFetch).toBeUndefined();
  });
});
