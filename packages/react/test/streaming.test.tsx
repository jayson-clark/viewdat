// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Document } from "@viewdat/protocol";
import { createClient, type StreamLine, type StreamingResponse, type Transport } from "@viewdat/client";
import { createRegistry, ViewdatView, useChannelStatus, useDeferred, useViewStatus } from "@viewdat/react";
import { CoreProvider as ViewdatProvider } from "@viewdat/react/internal";
import { catalog, countRender, renders, rendersOf } from "./fixtures.js";

afterEach(cleanup);
beforeEach(() => renders.clear());

/** Text doubles as the placeholder component: it shows its deferred/failed status. */
const registry = createRegistry(catalog, {
  Stack: ({ children, node }) => (
    <div data-testid={node.id}>
      {children}
      <Status />
    </div>
  ),
  Text: ({ props, node }) => {
    countRender(node.id ?? "Text");
    const p = useDeferred(node);
    if (p.failed)
      return (
        <button type="button" onClick={p.retry}>
          retry {node.id}
        </button>
      );
    return (
      <p data-testid={node.id} data-deferred={String(p.deferred)}>
        {props.text}
      </p>
    );
  },
  Button: ({ props }) => <button type="button">{props.label}</button>,
  TextField: () => <input />,
  List: ({ children }) => <ul>{children}</ul>,
});

/** An async queue the test writes NDJSON lines (or anything else) into. */
function queue<T>() {
  const items: T[] = [];
  let wake: (() => void) | null = null;
  let done = false;
  const poke = () => {
    const w = wake;
    wake = null;
    w?.();
  };
  const iter = (async function* () {
    for (;;) {
      if (items.length) {
        yield items.shift()!;
        continue;
      }
      if (done) return;
      await new Promise<void>((r) => (wake = r));
    }
  })();
  return { iter, push: (v: T) => (items.push(v), poke()), end: () => ((done = true), poke()) };
}

const home = (deferred?: string[]): Document => ({
  viewdat: "1.0",
  path: "/home",
  root: {
    type: "Stack",
    id: "root",
    children: [
      { type: "Text", id: "hdr", props: { text: "Hello" } },
      { type: "Text", id: "recs", props: { text: "…" } },
      { type: "Text", id: "deals", props: { text: "…" } },
    ],
  },
  ...(deferred ? { deferred } : {}),
});

function Status() {
  const s = useViewStatus();
  return <output data-testid="status">{`${s.deferred.join(",")}|${s.incomplete}`}</output>;
}

function ChannelBadge() {
  return <output data-testid="channels">{useChannelStatus().state}</output>;
}

const settle = () =>
  act(async () => {
    for (let i = 0; i < 6; i++) await new Promise((r) => setTimeout(r, 0));
  });

describe("progressive documents in React", () => {
  it("placeholders know they're deferred, show a failure when the stream ends without them, and retry", async () => {
    const lines = queue<StreamLine>();
    let loads = 0;
    const transport: Transport = {
      async loadDocument() {
        loads++;
        if (loads === 1) return { kind: "document", document: home(["recs", "deals"]), url: "/home", rest: lines.iter };
        return { kind: "document", document: home(), url: "/home" };
      },
      async sendEvent() {
        return { ok: true, ops: [] };
      },
    };
    const client = createClient({ baseUrl: "https://x", catalog, platform: "web", transport, onDiagnostic: () => {} });
    render(
      <ViewdatProvider client={client} registry={registry}>
        <ViewdatView path="/home" />
        <ChannelBadge />
      </ViewdatProvider>,
    );
    await settle();
    // Not a channel client.
    expect(screen.getByTestId("channels").textContent).toBe("off");
    expect(screen.getByTestId("recs").dataset.deferred).toBe("true");
    expect(screen.getByTestId("hdr").dataset.deferred).toBe("false");
    const hdrRenders = rendersOf("hdr");

    lines.push({ ok: true, value: { ops: [{ op: "replace", id: "recs", node: { type: "Text", id: "recs", props: { text: "Shoes" } } }] } });
    await settle();
    expect(screen.getByTestId("recs").textContent).toBe("Shoes");
    expect(screen.getByTestId("recs").dataset.deferred).toBe("false");
    // Other nodes don't re-render when another placeholder resolves.
    expect(rendersOf("hdr")).toBe(hdrRenders);

    lines.end();
    await settle();
    fireEvent.click(screen.getByText("retry deals"));
    await settle();
    expect(loads).toBe(2);
    expect(screen.getByTestId("deals").dataset.deferred).toBe("false");
  });

  it("useViewStatus exposes deferred and incomplete", async () => {
    const lines = queue<StreamLine>();
    const transport: Transport = {
      async loadDocument() {
        return { kind: "document", document: home(["deals"]), url: "/home", rest: lines.iter };
      },
      async sendEvent() {
        return { ok: true, ops: [] };
      },
    };
    const client = createClient({ baseUrl: "https://x", catalog, platform: "web", transport, onDiagnostic: () => {} });
    render(
      <ViewdatProvider client={client} registry={registry}>
        <ViewdatView path="/home" />
      </ViewdatProvider>,
    );
    await settle();
    expect(screen.getByTestId("status").textContent).toBe("deals|false");
    lines.end();
    await settle();
    expect(screen.getByTestId("status").textContent).toBe("deals|true");
  });
});

describe("channels in React", () => {
  it("reports the connection status and closes the connection when the provider unmounts", async () => {
    const aborted: AbortSignal[] = [];
    const transport: Transport = {
      async loadDocument() {
        return { kind: "document", document: { ...home(), channels: ["order/1"] }, url: "/home" };
      },
      async sendEvent() {
        return { ok: true, ops: [] };
      },
      async openStream(_path, { signal }): Promise<StreamingResponse> {
        aborted.push(signal);
        const body = (async function* () {
          yield `data: ${JSON.stringify({})}\n\n`;
          await new Promise<void>((_, reject) => signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" }))));
        })();
        return { status: 200, headers: new Headers({ "Content-Type": "text/event-stream" }), url: "", body };
      },
    };
    const client = createClient({ baseUrl: "https://x", catalog, platform: "web", transport, streaming: { channels: true }, onDiagnostic: () => {} });
    await client.channels!.ready;
    const view = render(
      <ViewdatProvider client={client} registry={registry}>
        <ViewdatView path="/home" />
        <ChannelBadge />
      </ViewdatProvider>,
    );
    await settle();
    expect(screen.getByTestId("channels").textContent).toBe("open");
    view.unmount();
    expect(aborted[0]!.aborted).toBe(true);
    expect(client.channels!.getSnapshot().state).toBe("idle");
  });
});
