/** For authors of channel backends (Postgres, NATS, ...): the contract, and the in-memory backend to configure or wrap. */
export {
  MemoryBackend,
  type ChannelBackend,
  type MemoryBackendOptions,
  type PublishedBatch,
} from "./memory-backend.js";
export type { Logger } from "./errors.js";
