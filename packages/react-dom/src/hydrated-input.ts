import { useLayoutEffect, useState } from "react";

const NONE = Symbol("none");

/**
 * For a bound input in server-rendered HTML: what the user typed (or checked) before the page hydrated is in the DOM
 * but not in the view's state, and React resets a controlled input to its prop while hydrating. Call this in the
 * component with the input's `id`: on the first render it reads the server-rendered element's value with `read`
 * (before React claims it), and if that differs from the `value` the component rendered, writes it through the
 * binding (`write`) on commit, so state and screen agree. No `change` event fires for it. Where there is no server
 * HTML, no element has the id yet, and this does nothing.
 */
export function useHydratedInput<V>(id: string, value: V, write: ((v: V) => void) | undefined, read: (el: Element) => V): void {
  const [typed] = useState<V | typeof NONE>(() => {
    if (typeof document === "undefined") return NONE;
    const el = document.getElementById(id);
    return el ? read(el) : NONE;
  });
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs once, on the first commit.
  useLayoutEffect(() => {
    if (typed !== NONE && typed !== value) write?.(typed);
  }, []);
}
