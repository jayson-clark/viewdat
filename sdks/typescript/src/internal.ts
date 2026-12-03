/**
 * What the SDK's own modules (the test client, the Node adapter) need from an `App` without it being public API.
 * `App` registers itself here on construction; nothing else reads or writes the registry.
 */
import type { Pipeline } from "./pipeline.js";

export const internals = new WeakMap<object, Pipeline>();
