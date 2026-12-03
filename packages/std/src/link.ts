import { useCallback } from "react";
import type { Action } from "@viewdat/protocol";
import { useViewDispatch } from "@viewdat/react";
import type { LinkAction } from "./schema.js";

/** Dispatches a link's action on the view this component is in (a server view or a `document`); false when there is no view to dispatch on. */
export function useLinkDispatch(): (link: LinkAction) => boolean {
  const dispatch = useViewDispatch();
  return useCallback(
    (link) => {
      if (!dispatch) return false;
      dispatch(link as unknown as Action).catch(() => {});
      return true;
    },
    [dispatch],
  );
}
