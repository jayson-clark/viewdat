import { Platform } from "react-native";
import { createClient as createCoreClient, type ClientOptions, type ViewdatClient } from "@viewdat/client";
import { runtimeOf, type ClientRuntime } from "@viewdat/client/internal";
import { expoFetchStream } from "./expo-fetch.js";
import { xhrTextStream } from "./xhr-stream.js";

/** Options for the React Native `createClient`: the client options (`platform` defaults to `Platform.OS`). */
export type NativeClientOptions = ClientOptions;

/**
 * `createClient` with `platform` from `Platform.OS` ("ios", "android", ...) and, when `streaming` is
 * configured, a `streamFetch` for progressive loads and channels: Expo's streaming `fetch`
 * (`expo/fetch`, SDK 52+) when the app has it (true streaming, no size cap), else an XMLHttpRequest
 * reader (React Native's `fetch` doesn't stream bodies), whose stream ends at its buffer cap with a
 * `stream_buffer_limit` diagnostic. Pass your own `streamFetch` to choose.
 */
export function createClient(options: NativeClientOptions): ViewdatClient {
  let client: ClientRuntime | null = null;
  const streamFetch =
    options.streamFetch ??
    (options.streaming
      ? (expoFetchStream() ??
        xhrTextStream({
          onBufferLimit: ({ url, bytes, maxBufferedBytes }) =>
            client?.diagnostic({
              code: "stream_buffer_limit",
              message: `stream ended after ${bytes} bytes (XMLHttpRequest buffer cap ${maxBufferedBytes}); reconnecting`,
              detail: { url, bytes, maxBufferedBytes },
            }),
        }))
      : undefined);
  const created = createCoreClient({ ...options, platform: options.platform ?? Platform.OS, streamFetch });
  client = runtimeOf(created);
  return created;
}
