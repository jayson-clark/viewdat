// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { hydrateOn } from "@viewdat/react-dom/loader";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("loads once, on the first interaction inside the root", () => {
  const root = document.createElement("div");
  const outside = document.createElement("div");
  document.body.append(root, outside);
  const load = vi.fn();
  hydrateOn("interaction", load, root);
  outside.dispatchEvent(new Event("pointerdown", { bubbles: true }));
  expect(load).not.toHaveBeenCalled();
  root.dispatchEvent(new Event("focusin", { bubbles: true }));
  root.dispatchEvent(new Event("keydown", { bubbles: true }));
  expect(load).toHaveBeenCalledTimes(1);
});

it("loads when idle (a timer where there is no requestIdleCallback), and can be cancelled", () => {
  vi.useFakeTimers();
  vi.stubGlobal("requestIdleCallback", undefined);
  const load = vi.fn();
  hydrateOn("idle", load);
  vi.advanceTimersByTime(250);
  expect(load).toHaveBeenCalledTimes(1);
  const never = vi.fn();
  hydrateOn("idle", never)();
  vi.advanceTimersByTime(250);
  expect(never).not.toHaveBeenCalled();
});

it("loads when the root scrolls into view", () => {
  let fire!: (entries: { isIntersecting: boolean }[]) => void;
  const disconnect = vi.fn();
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(cb: typeof fire) {
        fire = cb;
      }
      observe() {}
      disconnect = disconnect;
    },
  );
  const load = vi.fn();
  hydrateOn("visible", load, document.body);
  fire([{ isIntersecting: false }]);
  expect(load).not.toHaveBeenCalled();
  fire([{ isIntersecting: true }]);
  expect(load).toHaveBeenCalledTimes(1);
  expect(disconnect).toHaveBeenCalled();
});
