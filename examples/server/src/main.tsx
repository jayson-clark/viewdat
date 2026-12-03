import { app } from "./app.js";

// 127.0.0.1:8787 by default; PORT and HOST override (HOST=0.0.0.0 for a phone on the LAN).
// SIGINT and SIGTERM close the streams, then the server.
await app.serve();
