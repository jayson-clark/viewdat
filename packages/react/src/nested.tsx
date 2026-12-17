import { createContext, useContext, useEffect, useMemo, useSyncExternalStore, type ReactNode } from "react";
import { isViewPath } from "@viewdat/client/internal";
import { ViewContext, useViewdatContext } from "./context.js";

/** The paths of the views a nested view is inside, outermost first. */
const NestingContext = createContext<readonly string[]>([]);

/** How deep views may nest in one another: a page that nests further is almost certainly a loop through changing paths. */
const MAX_NESTING = 4;

/** Why a nested view at `path` inside `chain` isn't loaded, or null when it may be. */
function refusal(path: string, chain: readonly string[]): string | null {
  if (!isViewPath(path)) return `"${path}" isn't a view path (one starting with a single "/")`;
  if (chain.includes(path)) return `"${path}" is inside itself (${[...chain, path].join(" → ")})`;
  if (chain.length > MAX_NESTING) return `"${path}" is nested deeper than ${MAX_NESTING} views (${chain.join(" → ")})`;
  return null;
}

/**
 * A view loaded by path inside another view's tree, as a catalog component renders it (std's `Region`): an ordinary
 * view of the provider's client, with its own request, caching, events, and channels. Renders nothing where there is
 * no client (server rendering, `<ViewdatView document>` without one), while a server-rendered page hydrates (the
 * server rendered nothing here, so neither does hydration; the view loads right after), for a path that isn't a view
 * path, for a view inside itself, and past `MAX_NESTING` levels (a `nested_view_refused` diagnostic for the last three).
 */
export function NestedView({ path }: { path: string }): ReactNode {
  const { rt, client } = useViewdatContext();
  // The provider hands over `ViewdatView`, so a registry alone (std's) doesn't bring in the view machinery.
  const ViewdatView = rt.View;
  const parent = useContext(ViewContext);
  const outer = useContext(NestingContext);
  const parentPath = parent?.store.getPath();
  const chain = useMemo(() => (parentPath === undefined ? outer : [...outer, parentPath]), [outer, parentPath]);
  const refused = refusal(path, chain);
  useEffect(() => {
    if (refused) rt.diagnostic({ code: "nested_view_refused", message: `nested view: ${refused}` }, parentPath);
  }, [rt, refused, parentPath]);
  const hydrating = useSyncExternalStore(noSubscription, notHydrating, isHydrating);
  if (refused || !client || !ViewdatView || hydrating) return null;
  return (
    <NestingContext value={chain}>
      <ViewdatView path={path} />
    </NestingContext>
  );
}

// True only while hydrating: React reads the server snapshot then, and re-renders with the client one after.
const noSubscription = () => () => {};
const notHydrating = () => false;
const isHydrating = () => true;
