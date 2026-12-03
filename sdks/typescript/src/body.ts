import { ViewdatError } from "./errors.js";

/** Reads a request body as UTF-8, failing with 413 past `max` bytes. */
export async function readBody(request: Request, max: number): Promise<string> {
  const tooLarge = () => new ViewdatError("payload_too_large", { status: 413, message: `event request bodies are limited to ${max} bytes` });
  const len = Number(request.headers.get("content-length"));
  if (len > max) throw tooLarge();
  if (!request.body) return "";
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => {});
      throw tooLarge();
    }
    chunks.push(value);
  }
  const all = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.byteLength;
  }
  return new TextDecoder().decode(all);
}
