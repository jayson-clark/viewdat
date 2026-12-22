import { Component, createContext, createElement, Suspense, type ComponentType, type ReactNode } from "react";
import type { Json, Node as RNode } from "@viewdat/protocol";

/**
 * How a view keeps a component that throws (on a prop of the wrong type, say) from taking the page with it. Until one
 * does, only `ViewGuard` is there, one per view, so nodes cost nothing. Once it has caught an error, it renders the view
 * again with a guard around each node, and only the node at fault is replaced by its fallback, as one of an unknown type
 * is.
 */
export const GuardContext = createContext(false);

/** Errors the framework around the app throws to itself (Next's `notFound()` and `redirect()`) carry a `digest`. */
export const isFrameworkError = (e: unknown): boolean => typeof (e as { digest?: unknown } | null)?.digest === "string";

interface ReportErrorsProps {
  impl: (props: object) => ReactNode;
  props: object;
  onError: (error: unknown) => void;
}

/** Server rendering: tells `onError` what a component throws, which React's `renderToString` tells nobody inside a `Suspense`. */
function ReportErrors({ impl, props, onError }: ReportErrorsProps): ReactNode {
  try {
    return impl(props);
  } catch (e) {
    onError(e);
    throw e;
  }
}

/** The element of `impl`, with its errors told to `onError` when it is a function React would call the same way. */
function reportingErrors(impl: ComponentType<any>, props: object, onError: (error: unknown) => void): ReactNode {
  const plain = typeof impl === "function" && !(impl.prototype as { isReactComponent?: unknown } | undefined)?.isReactComponent;
  return plain ? createElement(ReportErrors, { impl: impl as ReportErrorsProps["impl"], props, onError }) : createElement(impl, props);
}

interface Caught {
  error: unknown;
}

export class ViewGuard extends Component<{ children?: ReactNode }, { caught: Caught | null }> {
  override state: { caught: Caught | null } = { caught: null };
  /** The error the view was rendered again for, with its nodes guarded. */
  private handled: Caught | null = null;

  static getDerivedStateFromError(error: unknown) {
    return { caught: { error } };
  }

  override componentDidCatch(): void {
    this.handled = this.state.caught;
  }

  override render(): ReactNode {
    const { caught } = this.state;
    if (!caught) return this.props.children;
    // One that gets here although every node is guarded isn't a component's: it is for the app's own boundary.
    if (isFrameworkError(caught.error) || (this.handled && caught !== this.handled)) throw caught.error;
    return createElement(GuardContext, { value: true }, this.props.children);
  }
}

interface NodeGuardProps {
  /** The component is tried again when either of these is another object. */
  node: RNode;
  resolved: Record<string, Json>;
  fallback: ReactNode;
  onError: (error: unknown) => void;
  children?: ReactNode;
}

interface NodeGuardState {
  caught: Caught | null;
  node: RNode;
  resolved: Record<string, Json>;
}

class NodeGuard extends Component<NodeGuardProps, NodeGuardState> {
  override state: NodeGuardState = { caught: null, node: this.props.node, resolved: this.props.resolved };

  static getDerivedStateFromError(error: unknown) {
    return { caught: { error } };
  }

  static getDerivedStateFromProps({ node, resolved }: NodeGuardProps, s: NodeGuardState): NodeGuardState | null {
    return node === s.node && resolved === s.resolved ? null : { caught: null, node, resolved };
  }

  override componentDidCatch(error: unknown): void {
    this.props.onError(error);
  }

  override render(): ReactNode {
    const { caught } = this.state;
    if (!caught) return this.props.children;
    if (isFrameworkError(caught.error)) throw caught.error;
    return this.props.fallback;
  }
}

interface GuardedOptions {
  key: number | undefined;
  node: RNode;
  /** What renders in place of the component when it throws. */
  fallback: () => ReactNode;
  /** The view has caught an error, so each node is guarded (`GuardContext`). */
  guard: boolean;
  /** Set on a server, which has no error boundaries, but renders the fallback of a `Suspense` whose content throws. */
  onServerError: ((error: unknown) => void) | undefined;
  onError: (error: unknown) => void;
}

/** The element of a node's component, with what keeps an error it throws to that node. */
export function guarded(impl: ComponentType<any>, props: { props: Record<string, Json> }, o: GuardedOptions): ReactNode {
  const { key, node, fallback, onError } = o;
  if (o.onServerError) return createElement(Suspense, { key, fallback: fallback() }, reportingErrors(impl, props, o.onServerError));
  const element = createElement(impl, { key, ...props });
  if (o.guard) return createElement(NodeGuard, { key, node, resolved: props.props, fallback: fallback(), onError }, element);
  return element;
}
