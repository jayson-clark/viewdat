import type { ReactNode } from "react";
// zod isn't a dependency of @viewdat/react; borrow @viewdat/catalog's copy (same instance the catalog uses).
import { z } from "zod";
import { action, component, defineCatalog, token } from "@viewdat/catalog";
import type { Document, EventRequest, Node as RNode, Op } from "@viewdat/protocol";
import type { EventResult, LoadResult, Transport } from "@viewdat/client";
import { createRegistry, defineActions } from "@viewdat/react";

export const catalog = defineCatalog({
  name: "shop",
  version: 3,
  tokens: {
    tone: ["neutral", "primary", "danger"],
    a11yRole: ["button", "header", "link"],
    breakpoint: ["sm", "md", "lg"],
  },
  components: {
    Stack: component({ since: 1, props: z.object({ gap: z.number().optional() }), children: true }),
    Text: component({ since: 1, props: z.object({ text: z.string(), tone: token("tone").optional() }) }),
    Button: component({
      since: 1,
      props: z.object({ label: z.string(), busy: z.boolean().optional() }),
      events: { press: 1, appear: 1 },
      a11y: true,
    }),
    TextField: component({
      since: 1,
      bindable: ["value"],
      props: z.object({ value: z.string(), label: z.string().optional() }),
      events: { change: 1, submit: 1 },
    }),
    List: component({ since: 1, props: z.object({}), children: true, slots: { header: 1, empty: 1 } }),
  },
  actions: {
    "toast.show": action({ since: 1, params: z.object({ text: z.string() }) }),
  },
});

/** Render counts per node (id, else type). */
export const renders = new Map<string, number>();
export const countRender = (key: string) => renders.set(key, (renders.get(key) ?? 0) + 1);
export const rendersOf = (key: string) => renders.get(key) ?? 0;

export const registry = createRegistry(catalog, {
  Stack: ({ props, children, node }) => {
    countRender(node.id ?? "Stack");
    return (
      <div data-testid={node.id} data-gap={props.gap}>
        {children}
      </div>
    );
  },
  Text: ({ props, node }) => {
    countRender(node.id ?? "Text");
    return <p data-testid={node.id}>{props.text}</p>;
  },
  Button: ({ props, events, node }) => {
    countRender(node.id ?? "Button");
    return (
      <button type="button" data-testid={node.id} disabled={!events.press} onClick={events.press} aria-label={props.a11yLabel} role={props.a11yRole}>
        {props.busy ? "…" : props.label}
      </button>
    );
  },
  TextField: ({ props, bind, events, node }) => {
    countRender(node.id ?? "TextField");
    return (
      <input
        data-testid={node.id}
        aria-label={props.label}
        value={props.value ?? ""}
        readOnly={!bind.value}
        onChange={(e) => {
          bind.value?.(e.target.value);
          events.change?.();
        }}
      />
    );
  },
  List: ({ children, slots, node }): ReactNode => {
    countRender(node.id ?? "List");
    return children.length ? (
      <ul data-testid={node.id}>
        {slots.header}
        {children}
      </ul>
    ) : (
      slots.empty
    );
  },
});

export const toasts: string[] = [];
export const actions = defineActions(catalog, {
  "toast.show": ({ text }) => void toasts.push(text),
});

export const doc = (root: RNode, state?: Document["state"], path = "/test"): Document => ({ viewdat: "1.0", path, root, ...(state ? { state } : {}) });

/** An in-memory transport: documents by path, events answered by `onEvent`. */
export function fakeTransport(
  docs: Record<string, Document | (() => LoadResult | Promise<LoadResult>)>,
  onEvent: (path: string, body: EventRequest) => Op[] | EventResult | Promise<Op[] | EventResult> = () => [],
) {
  const events: { path: string; body: EventRequest }[] = [];
  const transport: Transport = {
    async loadDocument(path) {
      const d = docs[path];
      if (!d) return { kind: "error", status: 404, error: { code: "not_found", message: "no such view" } };
      if (typeof d === "function") return d();
      return { kind: "document", document: structuredClone(d), url: path };
    },
    async sendEvent(path, body) {
      events.push({ path, body });
      const r = await onEvent(path, body);
      return Array.isArray(r) ? { ok: true, ops: r } : r;
    },
  };
  return { transport, events };
}
