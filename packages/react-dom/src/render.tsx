import type { ReactElement } from "react";
import { renderToReadableStream, renderToString } from "react-dom/server";
import { ViewdatView, type AppActions, type DiagnosticHandler, type NavigationAdapter, type ViewdatProviderProps, type ViewdatRegistry } from "@viewdat/react";
import { CoreProvider, isForeign } from "@viewdat/react/internal";
import type { ThemeResource } from "@viewdat/catalog/runtime";
import type { Document } from "@viewdat/protocol";
import { webPlatform } from "./platform.js";
import { RouteFrame } from "./route-frame.js";

/** Options for `renderDocumentToString`: what the client tree it hydrates under is given. */
export interface RenderDocumentOptions {
  /** The registry the client hydrates with (its catalog is the one the document was rendered against). */
  registry: ViewdatRegistry<any>;
  actions?: AppActions;
  navigation?: NavigationAdapter;
  /** Rendering diagnostics (unknown types, invalid props). Default: development builds log them. */
  onDiagnostic?: DiagnosticHandler;
  /**
   * Wraps the view with whatever your client tree has between `<ViewdatProvider>` and the
   * view (a theme provider, a layout), so the markup and `useId`s match what hydrates.
   */
  wrap?: (view: ReactElement) => ReactElement;
  /**
   * `"route"` (default): the document is a page, rendered in the frame `ViewdatRouteScreen` renders, so it
   * hydrates under one. `"region"`: a `<ViewdatView>` among other content.
   */
  as?: "route" | "region";
  /** What `$env` references read while rendering and hydrating (provider `initialEnv`), e.g. `{ breakpoint: "md", colorScheme: "light" }`. */
  initialEnv?: ViewdatProviderProps["initialEnv"];
  /** The minimum width in px of each breakpoint (provider `breakpoints`): the CSS that hides `visible` on `$env.breakpoint` is generated from it. */
  breakpoints?: ViewdatProviderProps["breakpoints"];
  /** The built-in theme (provider `theme`), for components that call `useTheme()`. */
  theme?: ViewdatProviderProps["theme"];
  /**
   * The server theme the document names (the JSON at `GET /_viewdat/themes/{id}`), applied over `theme` by the same
   * rules as in the client. Hydrate with the same one (`<ViewdatView initialTheme>`).
   */
  initialTheme?: ThemeResource;
  /** The client's `allowUrls`, when it sets one: what markup may link to and load (provider `allowUrls`). */
  allowUrls?: ViewdatProviderProps["allowUrls"];
}

/** Options for `renderDocumentToStream`: `RenderDocumentOptions` plus `renderToReadableStream`'s. */
export interface RenderDocumentStreamOptions extends RenderDocumentOptions {
  /** Aborts the render; unfinished Suspense boundaries are left for the client. */
  signal?: AbortSignal;
  /** Called for errors while rendering (default: logged by React). */
  onError?: (error: unknown) => void;
  /** Wait for all content before resolving (for crawlers and static output). */
  waitForAll?: boolean;
  bootstrapScripts?: string[];
  bootstrapModules?: string[];
  nonce?: string;
}

/**
 * What the browser hydrates. `guarded`: after a component of the first try threw, each node shows its `fallback`, or
 * nothing, when its component throws. The browser finds other markup than it expects there, and renders the page itself.
 */
function tree(doc: Document, o: RenderDocumentOptions, guarded?: (error: unknown) => void): ReactElement {
  const bare = <ViewdatView document={doc} {...(o.initialTheme && { theme: o.initialTheme })} />;
  const view = o.as === "region" ? bare : <RouteFrame path={doc.path}>{bare}</RouteFrame>;
  return (
    <CoreProvider
      platform={webPlatform}
      {...(guarded && { guarded })}
      registry={o.registry}
      {...(o.initialEnv && { initialEnv: o.initialEnv })}
      {...(o.breakpoints && { breakpoints: o.breakpoints })}
      {...(o.theme && { theme: o.theme })}
      {...(o.allowUrls && { allowUrls: o.allowUrls })}
      {...(o.actions && { actions: o.actions })}
      {...(o.navigation && { navigation: o.navigation })}
      {...(o.onDiagnostic && { onDiagnostic: o.onDiagnostic })}
    >
      {o.wrap ? o.wrap(view) : view}
    </CoreProvider>
  );
}

/** The first error for the framework around the app (`isForeign`), also when a node of a platform threw before it. */
function firstForeign(first: unknown) {
  let found: { error: unknown } | undefined;
  const note = (error: unknown): void => {
    if (isForeign(error)) found ??= { error };
  };
  const rethrow = (unused?: ReadableStream): void => {
    if (!found) return;
    void unused?.cancel();
    throw found.error;
  };
  note(first);
  rethrow();
  return { note, rethrow };
}

function report(doc: Document, o: RenderDocumentOptions, error: unknown): void {
  const message = `a component threw, and its node shows its fallback: ${(error as Error)?.message ?? String(error)}`;
  if (o.onDiagnostic) o.onDiagnostic({ code: "render_error", message, detail: error, path: doc.path });
  else console.error(`viewdat: ${doc.path}: ${message}`);
}

/**
 * Renders a Viewdat document to HTML with no client and no network. Hydrate it with `<ViewdatView initialDocument>`.
 * When a component throws, its node shows its `fallback`, or nothing (a `render_error` diagnostic). An error with a
 * `digest` (Next's `redirect()` and `notFound()`) is for the framework, and thrown.
 */
export function renderDocumentToString(document: Document, options: RenderDocumentOptions): string {
  try {
    return renderToString(tree(document, options));
  } catch (e) {
    const foreign = firstForeign(e);
    const html = renderToString(tree(document, options, foreign.note));
    foreign.rethrow();
    report(document, options, e);
    return html;
  }
}

/** `renderDocumentToString` as a web `ReadableStream` of UTF-8 HTML (`react-dom/server`'s `renderToReadableStream`). */
export async function renderDocumentToStream(document: Document, options: RenderDocumentStreamOptions): Promise<ReadableStream<Uint8Array>> {
  const { signal, onError, bootstrapScripts, bootstrapModules, nonce } = options;
  const render = (el: ReactElement) =>
    renderToReadableStream(el, {
      ...(signal && { signal }),
      ...(onError && { onError }),
      ...(bootstrapScripts && { bootstrapScripts }),
      ...(bootstrapModules && { bootstrapModules }),
      ...(nonce && { nonce }),
    });
  const stream = await render(tree(document, options)).catch(async (e: unknown) => {
    if (signal?.aborted) throw e;
    const foreign = firstForeign(e);
    const again = await render(tree(document, options, foreign.note));
    foreign.rethrow(again);
    report(document, options, e);
    return again;
  });
  if (options.waitForAll) await stream.allReady;
  return stream;
}
