import { useState } from "react";
import { useLatest } from "./latest.js";

/**
 * For the router-adapter hooks: builds an adapter once (from the first render's options) over the router
 * object of the current render. `build` receives a getter for the latest `source`, which the adapter calls
 * at navigation time, so the adapter is stable while it always uses the live router.
 */
export function useStableAdapter<S, A>(source: S, build: (current: () => S) => A): A {
  const latest = useLatest(source);
  const [adapter] = useState(() => build(() => latest.current));
  return adapter;
}
