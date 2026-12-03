# @viewdat/protocol

TypeScript types and constants for the [Viewdat](https://github.com/jayson-clark/viewdat) wire protocol: documents, nodes, values and state references, ops, actions, batches, event requests, and the streaming messages. It has no runtime dependencies and almost no code.

```ts
import { PROTOCOL_VERSION, type Document, type Op } from "@viewdat/protocol";
```

The normative spec is [spec/protocol.md](https://jayson-clark.github.io/viewdat/spec/protocol) (with [http.md](https://jayson-clark.github.io/viewdat/spec/http) and [streaming.md](https://jayson-clark.github.io/viewdat/spec/streaming)); the JSON Schemas are in [spec/schema](https://github.com/jayson-clark/viewdat/tree/main/spec/schema).

MIT licensed.
