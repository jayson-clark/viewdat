import { renderToString } from "react-dom/server";
import type { Document } from "@viewdat/protocol";
import { ViewdatView } from "@viewdat/react";
import { matrixCases, type MatrixCase, type MatrixOptions } from "@viewdat/react/internal/testing";
import { formatHtml } from "./format-html.js";
import { ViewdatProvider } from "./provider.js";

export { snapshotName, type MatrixOptions as RenderMatrixOptions } from "@viewdat/react/internal/testing";

/** One rendering of the matrix. */
export interface MatrixEntry extends MatrixCase {
  /** The HTML, normalized to snapshot: one tag per line, attributes sorted, comments dropped, and `useId` ids renamed. */
  html: string;
}

/**
 * Renders `document` with the web provider and `registry` at every combination of width, `env` variant and
 * theme, with no network and no DOM (`react-dom/server`, as `renderDocumentToString` does): `$env` references
 * read the environment of the combination, and `visible` on `$env.breakpoint` becomes the CSS that hides it. Each result is normalized HTML to snapshot (`expect(html).toMatchSnapshot()`,
 * `toMatchFileSnapshot`), so a catalog or registry change is checked against fixture documents.
 */
export function renderMatrix(document: Document, options: MatrixOptions): MatrixEntry[] {
  return matrixCases(options).map(({ entry, provider }) => {
    const html = renderToString(
      <ViewdatProvider {...provider}>
        <ViewdatView document={document} />
      </ViewdatProvider>,
    );
    return { ...entry, html: formatHtml(html) };
  });
}
