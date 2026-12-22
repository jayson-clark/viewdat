/** For authors of channel backends (Postgres, NATS, ...): the contract, and the in-memory backend to configure or wrap. */
export type { ChannelBackend, PublishedBatch } from "./channel-backend.js";
export { MemoryBackend, type MemoryBackendOptions } from "./memory-backend.js";
export type { Logger } from "./errors.js";
