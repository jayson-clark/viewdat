// `@viewdat/react/editor`: what an editor needs on top of the renderer: a store it applies ops to, node decoration,
// event interception, and source mode (section references kept in the document). Apps that only render documents
// never import this.
import { useLayoutEffect, useMemo, useRef, type ReactElement, type ReactNode } from "react";
import type { Action, Document, Json, Node as RNode } from "@viewdat/protocol";
import type { ViewStore } from "@viewdat/client/internal";
import { isSectionRef } from "@viewdat/client/internal";
import { EditorContext, type EditorSeam } from "./context.js";
import { StoreView, useDocumentStore, type LocalThemeProps, type ViewEventHandler } from "./view.js";

/**
 * Source mode (protocol §9): an editor rendering a locally held document may keep section
 * references in it. The store keeps them as indexed leaves; the view draws them with `sectionRefs.render`.
 */
export interface SectionRef {
  section: string;
  params?: Record<string, Json>;
  id?: string;
  fallback?: RNode;
}

/** How `ViewdatEditorView` draws section references (source mode). */
export interface SectionRefsOption {
  /** Renders one section reference in place of a node. */
  render(ref: SectionRef): ReactNode;
}

/** Options for `useEditorStore`. */
export interface UseEditorStoreOptions {
  /** Source mode (protocol §9): accept section references as opaque leaves. */
  sourceMode?: boolean;
}

/** A store for a document the editor holds (no server). Created once from the first document, like `useState`; `apply` ops to change it. */
export function useEditorStore(doc: Document, options: UseEditorStoreOptions = {}): ViewStore {
  return useDocumentStore(doc, options);
}

/** Props of `ViewdatEditorView`. */
export interface ViewdatEditorViewProps extends LocalThemeProps {
  /** A store from `useEditorStore`. */
  store: ViewStore;
  /** Server events go here; without it they fail with a `no_event_handler` diagnostic. */
  onEvent?: ViewEventHandler;
  /**
   * Wraps every rendered node (selection outlines, drop zones); `path` is a JSON Pointer from the
   * document root (`""`, `"/children/0"`, `"/slots/header/1"`, `"/fallback"`). Every node re-renders when its
   * identity changes, so memoize it.
   */
  decorate?: (node: RNode, path: string, element: ReactElement) => ReactNode;
  /** Runs before every component event dispatch; `"handled"` stops it. Read when the event fires. */
  interceptAction?: (action: Action, node: RNode) => "handled" | "continue";
  /** Nodes that are section references render through `render(ref)` (needs `useEditorStore(doc, { sourceMode: true })`). */
  sectionRefs?: SectionRefsOption;
}

/** Renders a store the editor holds, with decoration, event interception and section references. */
export function ViewdatEditorView({ store, onEvent, theme, onThemeIgnored, decorate, interceptAction, sectionRefs }: ViewdatEditorViewProps): ReactNode {
  // Read at event / render time through refs, so inline callbacks don't re-render every node.
  const latest = useRef({ interceptAction, sectionRefs });
  useLayoutEffect(() => {
    latest.current = { interceptAction, sectionRefs };
  });
  const hasIntercept = interceptAction !== undefined;
  const hasRefs = sectionRefs !== undefined;
  const seam = useMemo<EditorSeam>(
    () => ({
      ...(decorate && { decorate }),
      ...(hasIntercept && { interceptAction: (action: Action, node: RNode) => latest.current.interceptAction?.(action, node) ?? "continue" }),
      ...(hasRefs && {
        renderUnknown: (node: RNode) => (isSectionRef(node) ? (latest.current.sectionRefs?.render(node as unknown as SectionRef) ?? null) : undefined),
      }),
    }),
    [decorate, hasIntercept, hasRefs],
  );
  return (
    <EditorContext value={seam}>
      <StoreView store={store} onEvent={onEvent} theme={theme} onThemeIgnored={onThemeIgnored} />
    </EditorContext>
  );
}
