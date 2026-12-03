import { describe, expect, it, vi } from "vitest";
import { ndjsonLines } from "@viewdat/client/internal";
// Only the platform-free module: React Native itself can't load under Node.
import { xhrTextStream, type XhrLike } from "../src/xhr-stream.js";

/**
 * An XMLHttpRequest double with React Native's event order
 * (Libraries/Network/XMLHttpRequest.js): every readyState change fires
 * `readystatechange` first; reaching DONE then fires exactly one of
 * `abort`/`timeout`/`error`/`load`. A failed request reaches DONE with status
 * 0 and the error message in `responseText`. `abort()` on an active request
 * resets it (status 0) and goes to DONE.
 */
class FakeXhr implements XhrLike {
  static last: FakeXhr;
  readyState = 0;
  status = 0;
  private response = "";
  responseType = "";
  method = "";
  url = "";
  sent: string | null | undefined;
  aborted = false;
  private isSent = false;
  private hasError = false;
  private timedOut = false;
  private wasAborted = false;
  requestHeaders: Record<string, string> = {};
  responseHeaders: Record<string, string> = {};
  events: string[] = [];
  onreadystatechange: (() => void) | null = null;
  onprogress: (() => void) | null = null;
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  ontimeout: (() => void) | null = null;
  onabort: (() => void) | null = null;
  constructor() {
    FakeXhr.last = this;
  }
  get responseText(): string {
    return this.readyState < 3 ? "" : this.response;
  }
  open(method: string, url: string) {
    this.method = method;
    this.url = url;
    this.setReadyState(1);
  }
  setRequestHeader(k: string, v: string) {
    this.requestHeaders[k] = v;
  }
  send(body?: string | null) {
    this.sent = body;
    this.isSent = true;
  }
  abort() {
    this.aborted = true;
    this.wasAborted = true;
    if (!(this.readyState === 0 || (this.readyState === 1 && !this.isSent) || this.readyState === 4)) {
      this.status = 0;
      this.response = "";
      this.setReadyState(4);
    }
  }
  getResponseHeader(name: string) {
    return this.responseHeaders[name.toLowerCase()] ?? null;
  }
  private setReadyState(n: number) {
    this.readyState = n;
    this.events.push(`readystatechange:${n}`);
    this.onreadystatechange?.();
    if (n === 4) {
      const kind = this.wasAborted ? "abort" : this.hasError ? (this.timedOut ? "timeout" : "error") : "load";
      this.events.push(kind);
      this[`on${kind}`]?.();
    }
  }
  // test drivers (RCTNetworking callbacks)
  headers(status: number, headers: Record<string, string>) {
    this.status = status;
    this.responseHeaders = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
    this.setReadyState(2);
  }
  chunk(s: string) {
    this.response += s;
    this.setReadyState(3);
    this.events.push("progress");
    this.onprogress?.();
  }
  done() {
    this.setReadyState(4);
  }
  fail(message = "Could not connect to the server.", timeout = false) {
    this.response = message;
    this.hasError = true;
    this.timedOut = timeout;
    this.setReadyState(4);
  }
}

const tick = () => new Promise((r) => setImmediate(r));
const signal = () => new AbortController().signal;

describe("xhrTextStream", () => {
  it("resolves on headers and yields only the new part of responseText", async () => {
    const open = xhrTextStream({ XMLHttpRequest: FakeXhr });
    const pending = open("https://x/home", { method: "GET", headers: { Accept: "a" }, signal: signal() });
    const xhr = FakeXhr.last;
    expect(xhr.requestHeaders).toEqual({ Accept: "a" });
    expect(xhr.onprogress).toBeTypeOf("function"); // set before send: RN streams only then
    xhr.headers(200, { "Content-Type": "application/vnd.viewdat+ndjson" });
    const res = await pending;
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("application/vnd.viewdat+ndjson");
    const lines: unknown[] = [];
    const reading = (async () => {
      for await (const l of ndjsonLines(res.body, 1024)) lines.push(l);
    })();
    xhr.chunk('{"a":');
    await tick();
    xhr.chunk('1}\n{"b":2}\n');
    await tick();
    expect(lines).toEqual([
      { ok: true, value: { a: 1 } },
      { ok: true, value: { b: 2 } },
    ]);
    xhr.done();
    await reading;
  });

  it("a whole response delivered at once (no progress events) resolves on load", async () => {
    const open = xhrTextStream({ XMLHttpRequest: FakeXhr });
    const p = open("u", { method: "GET", headers: {}, signal: signal() });
    const xhr = FakeXhr.last;
    xhr.status = 204;
    xhr.done();
    const res = await p;
    expect(res.status).toBe(204);
    const got: string[] = [];
    for await (const c of res.body) got.push(c);
    expect(got).toEqual([]);
  });

  it("a network error before headers rejects (not an HTTP 0 response)", async () => {
    const open = xhrTextStream({ XMLHttpRequest: FakeXhr });
    const p = open("u", { method: "GET", headers: {}, signal: signal() });
    const xhr = FakeXhr.last;
    xhr.fail();
    expect(xhr.events).toEqual(["readystatechange:1", "readystatechange:4", "error"]);
    await expect(p).rejects.toThrow("Network request failed");

    const p2 = open("u", { method: "GET", headers: {}, signal: signal() });
    FakeXhr.last.fail("timed out", true);
    await expect(p2).rejects.toThrow("Network request timed out");
  });

  it("a network error after headers throws from the body, without yielding the error text", async () => {
    const open = xhrTextStream({ XMLHttpRequest: FakeXhr });
    const p = open("u", { method: "GET", headers: {}, signal: signal() });
    const xhr = FakeXhr.last;
    xhr.headers(200, {});
    const res = await p;
    const it = res.body[Symbol.asyncIterator]();
    xhr.chunk("x");
    expect(await it.next()).toEqual({ done: false, value: "x" });
    xhr.fail("The network connection was lost.");
    await expect(it.next()).rejects.toThrow("Network request failed");
  });

  it("aborts the request when the signal aborts or the reader stops early", async () => {
    const open = xhrTextStream({ XMLHttpRequest: FakeXhr });
    const ctl = new AbortController();
    const p = open("u", { method: "GET", headers: {}, signal: ctl.signal });
    const xhr = FakeXhr.last;
    xhr.headers(200, {});
    const res = await p;
    const it = res.body[Symbol.asyncIterator]();
    const next = it.next();
    ctl.abort();
    await expect(next).rejects.toMatchObject({ name: "AbortError" });
    expect(xhr.aborted).toBe(true);

    const p2 = open("u", { method: "GET", headers: {}, signal: signal() });
    const xhr2 = FakeXhr.last;
    xhr2.headers(200, {});
    xhr2.chunk("a");
    for await (const _ of (await p2).body) break;
    expect(xhr2.aborted).toBe(true);
  });

  it("aborting before headers rejects with AbortError, not a status-0 response", async () => {
    const open = xhrTextStream({ XMLHttpRequest: FakeXhr });
    const ctl = new AbortController();
    const p = open("u", { method: "GET", headers: {}, signal: ctl.signal });
    ctl.abort();
    await expect(p).rejects.toMatchObject({ name: "AbortError" });
    expect(FakeXhr.last.events).toContain("abort");
  });

  it("an abort from elsewhere ends the stream with AbortError", async () => {
    const open = xhrTextStream({ XMLHttpRequest: FakeXhr });
    const p = open("u", { method: "GET", headers: {}, signal: signal() });
    const xhr = FakeXhr.last;
    xhr.headers(200, {});
    const res = await p;
    xhr.abort();
    await expect(res.body[Symbol.asyncIterator]().next()).rejects.toMatchObject({ name: "AbortError" });
  });

  it("ends a long-lived stream past maxBufferedBytes (counted in UTF-8 bytes) and reports it", async () => {
    const onBufferLimit = vi.fn();
    const open = xhrTextStream({ XMLHttpRequest: FakeXhr, maxBufferedBytes: 10, onBufferLimit });
    const p = open("u", { method: "GET", headers: {}, signal: signal() });
    const xhr = FakeXhr.last;
    xhr.headers(200, {});
    const res = await p;
    xhr.chunk("ééééé"); // 5 chars, 10 bytes: at the cap
    expect(onBufferLimit).not.toHaveBeenCalled();
    xhr.chunk("€"); // 1 char, 3 bytes: past it
    const got: string[] = [];
    for await (const c of res.body) got.push(c);
    expect(got).toEqual(["ééééé", "€"]);
    expect(xhr.aborted).toBe(true);
    expect(onBufferLimit).toHaveBeenCalledWith({ url: "u", bytes: 13, maxBufferedBytes: 10 });
  });
});
