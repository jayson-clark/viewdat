import type { ReactElement } from "react";
import type { Document } from "@viewdat/protocol";
import { ViewdatView } from "@viewdat/react";
import { CoreProvider } from "@viewdat/react/internal";
import { matrixCases, type MatrixCase, type MatrixOptions } from "@viewdat/react/internal/testing";
import { normalizeTree, type NativeNode, type NativeTree } from "./normalize-tree.js";
import { nativePlatform } from "./platform.js";

export { snapshotName } from "@viewdat/react/internal/testing";
export type { NativeNode, NativeTree };

/** Renders an element and returns its host tree: `{ type, props, children }` nodes and strings, or a list of them, or `null`. */
export type NativeRender = (element: ReactElement) => unknown | Promise<unknown>;

/** Options for `renderMatrixNative`: the registry, the widths, environments and themes to render at, and the render function. */
export interface RenderMatrixNativeOptions extends MatrixOptions {
  /**
   * How to render: with the test library the app already uses (React Native Testing Library, or a mocked
   * `react-native` rendered to the DOM), returning the `{ type, props, children }` tree. There is no default,
   * because React deprecated `react-test-renderer`.
   */
  render: NativeRender;
}

/** One rendering of the matrix. */
export interface NativeMatrixEntry extends MatrixCase {
  /** The rendered host tree (`null`: nothing rendered), with function props dropped and keys sorted, ready to snapshot. */
  tree: NativeTree;
}

/** Without the device's facts: each render has the environment it is given. */
const { readEnv: _read, watchEnv: _watch, ...still } = nativePlatform;

/**
 * Renders `document` with the native provider and `registry` at every combination of width, `env` variant and
 * theme, with no network, and returns each host tree to snapshot (`expect(tree).toMatchSnapshot()`). `$env`
 * references read the environment of the combination, and `render` renders each one.
 * React Native's `useWindowDimensions` and `Dimensions` are not changed: a component that reads them directly
 * sees the test environment's window, so read `$env` or props in components you want to check.
 */
export async function renderMatrixNative(document: Document, options: RenderMatrixNativeOptions): Promise<NativeMatrixEntry[]> {
  const out: NativeMatrixEntry[] = [];
  for (const { entry, provider } of matrixCases(options)) {
    const tree = await options.render(
      <CoreProvider platform={still} {...provider}>
        <ViewdatView document={document} />
      </CoreProvider>,
    );
    out.push({ ...entry, tree: normalizeTree(tree) });
  }
  return out;
}
