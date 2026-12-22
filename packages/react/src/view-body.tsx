import { useContext, type ReactNode } from "react";
import { PresentedContext, RouteScreenContext, ThemeContext, ViewContext, useViewdatContext, type ViewContextValue } from "./context.js";
import { ViewdatRoot } from "./renderer.js";

/**
 * What every view renders, whether it was loaded or built from a document: server rendering uses the second and the
 * browser hydrates with the first, and `useId` only agrees when both render the same tree.
 */
export function ViewBody({ ctx }: { ctx: ViewContextValue }): ReactNode {
  // The route's own additions (the document title) belong to the route's view, not to a view nested in it.
  const route = useContext(RouteScreenContext);
  const parent = useContext(ViewContext);
  const presented = useContext(PresentedContext);
  const { rt } = useViewdatContext();
  const fonts = useContext(ThemeContext)?.fonts;
  const Inside = !presented && !parent ? route?.Inside : undefined;
  return (
    <ViewContext value={ctx}>
      {fonts && rt.platform?.serverFonts?.(fonts)}
      {Inside && <Inside />}
      {/* Keyed by lineage: a store that replaces another in this view (ViewStore.inherit) keeps the tree mounted. */}
      <ViewdatRoot key={ctx.store.lineage} />
    </ViewContext>
  );
}
