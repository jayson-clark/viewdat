import { useLayoutEffect, useRef, type RefObject } from "react";

/** A ref to the value of the last committed render, for effects and event handlers that shouldn't run again when it changes. */
export function useLatest<T>(value: T): RefObject<T> {
  const ref = useRef(value);
  useLayoutEffect(() => {
    ref.current = value;
  });
  return ref;
}
