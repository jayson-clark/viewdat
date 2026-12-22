/** Reading what a request, or another server's answer, sends. */
import { ViewdatError } from "./errors.js";

/** The bytes of `stream`, or null when it holds more than `max` (the rest is cancelled, not read). */
export async function readStream(stream: ReadableStream<Uint8Array> | null, max: number): Promise<Uint8Array | null> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = stream?.getReader();
  for (let r = await reader?.read(); r && !r.done; r = await reader!.read()) {
    total += r.value.byteLength;
    if (total > max) {
      void reader!.cancel().catch(() => {});
      return null;
    }
    chunks.push(r.value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

/** Reads a request body as UTF-8, failing with 413 past `max` bytes. */
export async function readBody(request: Request, max: number): Promise<string> {
  const declared = Number(request.headers.get("content-length"));
  const bytes = declared > max ? null : await readStream(request.body, max);
  if (!bytes) throw new ViewdatError("payload_too_large", { status: 413, message: `event request bodies are limited to ${max} bytes` });
  return new TextDecoder().decode(bytes);
}

/**
 * The JSON body of a request that must come with `Viewdat-Protocol` (which a cross-site form can't send) and a JSON
 * `Content-Type` (http.md §4). `what` names such requests in the errors.
 */
export async function readJson(request: Request, max: number, what: string): Promise<unknown> {
  if (!request.headers.get("viewdat-protocol"))
    throw new ViewdatError("missing_protocol", { status: 400, message: `${what} must send Viewdat-Protocol (CSRF protection)` });
  if (!/^application\/json\b/i.test(request.headers.get("content-type") ?? ""))
    throw new ViewdatError("unsupported_media_type", { status: 415, message: `${what} must be application/json` });
  const text = await readBody(request, max);
  try {
    return JSON.parse(text);
  } catch {
    throw new ViewdatError("invalid_request", { status: 400, message: "the request body is not JSON" });
  }
}
