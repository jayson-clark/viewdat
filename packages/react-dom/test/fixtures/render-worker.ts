// A render worker over the test registry, run as its own process by render-worker.test.tsx.
import { serveRenderWorker } from "@viewdat/react-dom/server";
import { registry } from "../../../react/test/fixtures.js";

await serveRenderWorker({ registry });
