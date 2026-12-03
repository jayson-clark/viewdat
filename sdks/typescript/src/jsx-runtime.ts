import type { Child, Source, SourceNode } from "./types.js";
import { flatten } from "./builders.js";

/**
 * Automatic JSX runtime with no React: `/** @jsxImportSource @viewdat/server *\/`
 * (or `"jsxImportSource": "@viewdat/server"` in tsconfig). Components are
 * plain functions (see `components(catalog)`); JSX just calls them.
 */

type AnyComponent = (props: any) => Source | Source[] | null;

export function jsx(type: AnyComponent, props: Record<string, unknown>, _key?: unknown): any {
  if (typeof type !== "function") {
    throw new TypeError(`<${String(type)}>: Viewdat JSX has no intrinsic elements; use components from components(catalog)`);
  }
  return type(props);
}
export const jsxs = jsx;

/** `<>...</>` returns its children as a flat array; parents flatten it in place. */
export function Fragment(props: { children?: Child }): Source[] {
  return flatten(props.children);
}

export declare namespace JSX {
  type Element = SourceNode;
  type ElementType = AnyComponent;
  interface ElementChildrenAttribute {
    children: {};
  }
  // biome-ignore lint/suspicious/noEmptyInterface: TypeScript looks this interface up by name; empty means no intrinsic elements.
  interface IntrinsicElements {}
  interface IntrinsicAttributes {
    key?: string | number;
  }
}
